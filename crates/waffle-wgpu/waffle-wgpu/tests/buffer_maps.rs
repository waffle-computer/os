//! Maps that are larger or more numerous than the runtime's payload arena takes at once.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use waffle_gpu_sys::op;
use waffle_wgpu::connection::{MAP_PART_BYTES, MAX_WRITE_MAP_BYTES};
use waffle_wgpu::create_instance_with_ports;

// Each test file uses part of the shared mock.
#[allow(dead_code)]
mod support;

use support::{MockRuntimeGpu, PAYLOAD_SLOTS, make_mock_wayland, mock_device, payload_pause_pair};

/// A read in two parts that used to fit in one reply.
const TWO_PARTS_BYTES: u64 = 768 * 1024;
/// An RGBA picture of 1280 by 720 pixels.
const PICTURE_BYTES: u64 = 1280 * 720 * 4;

type Events = Arc<Mutex<Vec<&'static str>>>;

struct Rig {
    gpu: MockRuntimeGpu,
    instance: wgpu::Instance,
    device: wgpu::Device,
    queue: wgpu::Queue,
}

fn rig(binding_id: u32) -> Rig {
    let gpu = MockRuntimeGpu::new();
    let (_wl, factory) = make_mock_wayland(binding_id, 1, false);
    let instance = create_instance_with_ports(Arc::new(gpu.clone()), factory);
    let (_adapter, device, queue) = mock_device(&instance);
    Rig {
        gpu,
        instance,
        device,
        queue,
    }
}

impl Rig {
    fn buffer(&self, size: u64, usage: wgpu::BufferUsages) -> wgpu::Buffer {
        self.device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size,
            usage,
            mapped_at_creation: false,
        })
    }

    fn wait(&self) -> wgpu::PollStatus {
        let forever = wgpu::PollType::wait_indefinitely();
        self.device.poll(forever).expect("the connection is open")
    }

    fn wait_for(&self, submission: &wgpu::SubmissionIndex) -> wgpu::PollStatus {
        let wait = wgpu::PollType::Wait {
            submission_index: Some(submission.clone()),
            timeout: Some(Duration::from_secs(60)),
        };
        self.device.poll(wait).expect("the submission finishes")
    }

    /// Creates a buffer to read that contains `contents`.
    fn filled_buffer(&self, contents: &[u8]) -> wgpu::Buffer {
        let buffer = self.buffer(contents.len() as u64, wgpu::BufferUsages::MAP_READ);
        self.device.poll(wgpu::PollType::Poll).unwrap();
        let mut state = self.gpu.state.lock().unwrap();
        let created = state
            .commands
            .iter()
            .rfind(|(code, _)| *code == op::DEVICE_CREATE_BUFFER);
        let handle = created.unwrap().1[..8].try_into().unwrap();
        state.contents.insert(handle, contents.to_vec());
        drop(state);
        buffer
    }

    /// Submits commands that write to `buffer`.
    fn submit_write(&self, buffer: &wgpu::Buffer) -> wgpu::SubmissionIndex {
        let mut encoder = self.device.create_command_encoder(&Default::default());
        encoder.clear_buffer(buffer, 0, None);
        let commands = encoder.finish();
        self.queue.submit([commands]).expect("submission index")
    }

    fn on_work_done(&self, events: &Events, name: &'static str) {
        let events = events.clone();
        self.queue
            .on_submitted_work_done(move || events.lock().unwrap().push(name));
    }

    /// Offset and length of every map command so far.
    fn map_commands(&self) -> Vec<(u64, u64)> {
        let word =
            |body: &[u8], at: usize| u64::from_le_bytes(body[at..at + 8].try_into().unwrap());
        let state = self.gpu.state.lock().unwrap();
        let maps = state
            .commands
            .iter()
            .filter(|(code, _)| *code == op::BUFFER_MAP_ASYNC);
        maps.map(|(_, body)| (word(body, 24), word(body, 32)))
            .collect()
    }

    /// A forced wait leaves the instance idle, and `expected` has run by then.
    fn assert_all_work_ends(&self, events: &Events, expected: &[&str]) {
        assert!(self.instance.poll_all(true));
        assert_eq!(*events.lock().unwrap(), expected);
    }

    fn assert_arena_empty(&self) {
        assert!(self.gpu.state.lock().unwrap().payloads.is_empty());
    }
}

fn map(buffer: &wgpu::Buffer, mode: wgpu::MapMode, events: &Events, names: [&'static str; 2]) {
    let events = events.clone();
    buffer.slice(..).map_async(mode, move |result| {
        let [mapped, failed] = names;
        let name = if result.is_ok() { mapped } else { failed };
        events.lock().unwrap().push(name);
    });
}

fn read(buffer: &wgpu::Buffer, events: &Events) {
    map(buffer, wgpu::MapMode::Read, events, ["mapped", "failed"]);
}

/// The second read doesn't fit in the arena beside the first. The reply to the first makes room.
fn two_reads_in_turn(rig: &Rig, events: &Events) -> [wgpu::Buffer; 2] {
    let buffers = [(); 2].map(|()| rig.buffer(400 * 1024, wgpu::BufferUsages::MAP_READ));
    for buffer in &buffers {
        read(buffer, events);
    }
    buffers
}

fn numbered_words(bytes: u64) -> Vec<u8> {
    (0..bytes as u32 / 4).flat_map(u32::to_le_bytes).collect()
}

#[test]
fn a_picture_is_read_in_parts_and_arrives_whole() {
    let rig = rig(40);
    let picture = numbered_words(PICTURE_BYTES);
    let buffer = rig.filled_buffer(&picture);
    let events = Events::default();
    read(&buffer, &events);
    assert!(rig.wait().is_queue_empty());
    assert_eq!(*events.lock().unwrap(), ["mapped"]);
    let view = buffer.slice(..).get_mapped_range().unwrap();
    assert!(view[..] == picture[..], "the parts were put together wrong");
    drop(view);
    buffer.unmap();
    rig.device.poll(wgpu::PollType::Poll).unwrap();

    let parts = rig.map_commands();
    let ends = parts.iter().map(|(offset, length)| offset + length);
    let starts = parts.iter().skip(1).map(|(offset, _)| *offset);
    assert!(ends.zip(starts.chain([PICTURE_BYTES])).all(|(a, b)| a == b));
    assert!(parts.iter().all(|(_, length)| *length <= MAP_PART_BYTES));
    let state = rig.gpu.state.lock().unwrap();
    assert!(state.mapped.is_empty(), "the buffer is still mapped");
}

#[test]
fn many_maps_at_once_take_turns_in_the_arena() {
    let rig = rig(41);
    let events = Events::default();
    let large = (0..4).map(|_| rig.buffer(PICTURE_BYTES, wgpu::BufferUsages::MAP_READ));
    let small = (0..PAYLOAD_SLOTS * 2).map(|_| rig.buffer(48, wgpu::BufferUsages::MAP_READ));
    let buffers: Vec<_> = large.chain(small).collect();
    for buffer in &buffers {
        read(buffer, &events);
    }
    assert!(rig.wait().is_queue_empty());
    assert_eq!(*events.lock().unwrap(), vec!["mapped"; buffers.len()]);
    rig.assert_arena_empty();
}

#[test]
fn small_maps_are_asked_for_together() {
    let rig = rig(42);
    let events = Events::default();
    let buffers: Vec<_> = (0..8)
        .map(|_| rig.buffer(4096, wgpu::BufferUsages::MAP_READ))
        .collect();
    for buffer in &buffers {
        read(buffer, &events);
    }
    rig.device.poll(wgpu::PollType::Poll).unwrap();
    assert_eq!(*events.lock().unwrap(), ["mapped"; 8]);
}

#[test]
fn canceling_a_map_between_its_parts_frees_the_buffer_and_the_room() {
    let rig = rig(43);
    let events = Events::default();
    let first = rig.buffer(PICTURE_BYTES, wgpu::BufferUsages::MAP_READ);
    let second = rig.buffer(PICTURE_BYTES, wgpu::BufferUsages::MAP_READ);
    let waiting = rig.buffer(PICTURE_BYTES, wgpu::BufferUsages::MAP_READ);
    map(&first, wgpu::MapMode::Read, &events, ["first", "no first"]);
    map(
        &second,
        wgpu::MapMode::Read,
        &events,
        ["second", "no second"],
    );
    map(
        &waiting,
        wgpu::MapMode::Read,
        &events,
        ["third", "no third"],
    );
    // Two parts for `first` at most, and none for the others.
    rig.device.poll(wgpu::PollType::Poll).unwrap();
    rig.device.poll(wgpu::PollType::Poll).unwrap();
    assert!(events.lock().unwrap().is_empty());
    first.unmap();
    drop(waiting);
    assert_eq!(*events.lock().unwrap(), ["no first", "no third"]);
    // The mock refuses a second map of a buffer that is still mapped.
    map(&first, wgpu::MapMode::Read, &events, ["again", "no again"]);
    assert!(rig.wait().is_queue_empty());
    let mut ended = events.lock().unwrap().split_off(2);
    ended.sort_unstable();
    assert_eq!(ended, ["again", "second"]);
    rig.assert_arena_empty();
}

#[test]
fn work_done_callbacks_and_waits_for_the_newest_submission_come_after_earlier_maps() {
    let rig = rig(44);
    let events = Events::default();
    let buffer = rig.buffer(PICTURE_BYTES, wgpu::BufferUsages::MAP_READ);
    let newest = rig.queue.submit([]).expect("submission index");
    read(&buffer, &events);
    rig.on_work_done(&events, "work done");
    rig.wait_for(&newest);
    rig.device.poll(wgpu::PollType::Poll).unwrap();
    assert_eq!(*events.lock().unwrap(), ["mapped", "work done"]);
}

#[test]
fn a_write_map_beyond_the_arena_fails_alone() {
    let rig = rig(45);
    let events = Events::default();
    let usage = wgpu::BufferUsages::MAP_WRITE | wgpu::BufferUsages::COPY_SRC;
    let too_large = rig.buffer(MAX_WRITE_MAP_BYTES + 8, usage);
    map(
        &too_large,
        wgpu::MapMode::Write,
        &events,
        ["mapped", "failed"],
    );
    let largest = rig.buffer(MAX_WRITE_MAP_BYTES, usage);
    map(
        &largest,
        wgpu::MapMode::Write,
        &events,
        ["mapped", "failed"],
    );
    assert!(rig.wait().is_queue_empty());
    assert_eq!(*events.lock().unwrap(), ["failed", "mapped"]);
}

#[test]
fn a_lost_connection_fails_the_maps_that_wait() {
    let rig = rig(46);
    let events = Events::default();
    let buffers: Vec<_> = (0..3)
        .map(|_| rig.buffer(PICTURE_BYTES, wgpu::BufferUsages::MAP_READ))
        .collect();
    for buffer in &buffers {
        read(buffer, &events);
    }
    rig.on_work_done(&events, "work done");
    rig.gpu.state.lock().unwrap().fail_completions = true;
    let wait = rig.device.poll(wgpu::PollType::wait_indefinitely());
    assert!(wait.is_err());
    let expected = ["failed", "failed", "failed", "work done"];
    assert_eq!(*events.lock().unwrap(), expected);
}

#[test]
fn a_forced_instance_poll_finishes_a_read_in_parts() {
    let rig = rig(47);
    let events = Events::default();
    let buffer = rig.buffer(TWO_PARTS_BYTES, wgpu::BufferUsages::MAP_READ);
    read(&buffer, &events);
    rig.assert_all_work_ends(&events, &["mapped"]);
}

/// Two buffers to read, `first` in two parts and `second` in many. `earlier` writes to `first`.
struct TwoReads {
    rig: Rig,
    events: Events,
    first: wgpu::Buffer,
    second: wgpu::Buffer,
    earlier: wgpu::SubmissionIndex,
}

impl TwoReads {
    fn new(binding_id: u32) -> Self {
        let rig = rig(binding_id);
        let usage = wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST;
        let first = rig.buffer(TWO_PARTS_BYTES, usage);
        let second = rig.buffer(PICTURE_BYTES, usage);
        let earlier = rig.submit_write(&first);
        Self {
            rig,
            events: Events::default(),
            first,
            second,
            earlier,
        }
    }

    fn read_first(&self) {
        let names = ["first", "no first"];
        map(&self.first, wgpu::MapMode::Read, &self.events, names);
    }

    fn read_second(&self) {
        let names = ["second", "no second"];
        map(&self.second, wgpu::MapMode::Read, &self.events, names);
    }

    fn assert_events(&self, expected: &[&str]) {
        assert_eq!(*self.events.lock().unwrap(), expected);
    }
}

#[test]
fn a_wait_for_a_submission_finishes_its_own_maps_only() {
    let reads = TwoReads::new(48);
    let rig = &reads.rig;
    reads.read_first();
    rig.on_work_done(&reads.events, "first done");
    let later = rig.submit_write(&reads.second);
    reads.read_second();
    rig.on_work_done(&reads.events, "second done");
    assert!(!rig.wait_for(&reads.earlier).is_queue_empty());
    reads.assert_events(&["first", "first done"]);
    assert!(rig.wait_for(&later).is_queue_empty());
    reads.assert_events(&["first", "first done", "second", "second done"]);
}

#[test]
fn a_map_belongs_to_the_last_submission_that_used_its_buffer() {
    let reads = TwoReads::new(49);
    reads.rig.submit_write(&reads.second);
    reads.read_first();
    reads.read_second();
    assert!(!reads.rig.wait_for(&reads.earlier).is_queue_empty());
    reads.assert_events(&["first"]);
}

#[test]
fn held_work_done_callbacks_run_before_later_ones() {
    let rig = rig(50);
    let events = Events::default();
    let buffer = rig.buffer(TWO_PARTS_BYTES, wgpu::BufferUsages::MAP_READ);
    read(&buffer, &events);
    rig.on_work_done(&events, "earlier");
    rig.device.poll(wgpu::PollType::Poll).unwrap();
    assert!(events.lock().unwrap().is_empty());
    // The reply to the second part and this one arrive together.
    rig.on_work_done(&events, "later");
    rig.device.poll(wgpu::PollType::Poll).unwrap();
    assert_eq!(*events.lock().unwrap(), ["mapped", "earlier", "later"]);
}

#[test]
fn work_done_callbacks_keep_their_order_when_a_callback_cancels_a_map() {
    let rig = rig(60);
    let events = Events::default();
    let first = rig.buffer(TWO_PARTS_BYTES, wgpu::BufferUsages::MAP_READ);
    let second = rig.buffer(48, wgpu::BufferUsages::MAP_READ);
    let (canceled, done) = (second.clone(), events.clone());
    first
        .slice(..)
        .map_async(wgpu::MapMode::Read, move |result| {
            result.unwrap();
            done.lock().unwrap().push("first");
            canceled.unmap();
        });
    rig.on_work_done(&events, "one");
    let names = ["second", "no second"];
    map(&second, wgpu::MapMode::Read, &events, names);
    rig.on_work_done(&events, "two");
    // Both work-done replies arrive while the first read waits for its second part.
    rig.device.poll(wgpu::PollType::Poll).unwrap();
    assert!(events.lock().unwrap().is_empty());
    rig.wait();
    let expected = ["first", "no second", "one", "two"];
    assert_eq!(*events.lock().unwrap(), expected);
}

#[test]
fn a_forced_wait_finishes_maps_after_a_failed_submission() {
    let rig = rig(61);
    let events = Events::default();
    let failed = waffle_gpu_sys::enums::QUEUE_WORK_DONE_STATUS_ERROR;
    rig.gpu.state.lock().unwrap().work_done_status = Some(failed);
    rig.queue.submit([]);
    let buffer = rig.buffer(TWO_PARTS_BYTES, wgpu::BufferUsages::MAP_READ);
    for _ in 0..2 {
        read(&buffer, &events);
        assert!(rig.instance.poll_all(true));
        assert_eq!(events.lock().unwrap().split_off(0), ["mapped"]);
        buffer.unmap();
    }
    let status = rig.device.poll(wgpu::PollType::Poll).unwrap();
    assert!(status.is_queue_empty());
}

#[test]
fn a_queue_is_not_empty_while_the_callback_of_a_failed_call_waits() {
    let rig = rig(62);
    let events = Events::default();
    let buffer = rig.buffer(48, wgpu::BufferUsages::MAP_READ);
    let too_large = rig.buffer(MAX_WRITE_MAP_BYTES + 8, wgpu::BufferUsages::MAP_WRITE);
    let start = || {
        let (too_large, events) = (too_large.clone(), events.clone());
        buffer
            .slice(..)
            .map_async(wgpu::MapMode::Read, move |result| {
                result.unwrap();
                let names = ["mapped", "failed"];
                map(&too_large, wgpu::MapMode::Write, &events, names);
            });
    };
    let polls: [fn(&Rig) -> bool; 3] = [
        |rig| rig.wait().is_queue_empty(),
        |rig| {
            let status = rig.device.poll(wgpu::PollType::Poll).unwrap();
            status.is_queue_empty()
        },
        |rig| rig.instance.poll_all(true),
    ];
    for poll in polls {
        start();
        assert!(!poll(&rig));
        assert!(events.lock().unwrap().is_empty());
        assert!(poll(&rig));
        assert_eq!(events.lock().unwrap().split_off(0), ["failed"]);
        buffer.unmap();
        too_large.unmap();
    }
}

#[test]
fn a_failed_map_comes_before_the_work_done_callback_of_the_same_nested_submission() {
    let rig = rig(63);
    let events = Events::default();
    let first = rig.buffer(48, wgpu::BufferUsages::MAP_READ);
    let too_large = rig.buffer(MAX_WRITE_MAP_BYTES + 8, wgpu::BufferUsages::MAP_WRITE);
    let encoder = rig.device.create_command_encoder(&Default::default());
    let (failed, done) = (events.clone(), events.clone());
    encoder.map_buffer_on_submit(&too_large, wgpu::MapMode::Write, .., move |result| {
        assert!(result.is_err());
        failed.lock().unwrap().push("map error");
    });
    encoder.on_submitted_work_done(move || done.lock().unwrap().push("work done"));
    let (queue, commands) = (rig.queue.clone(), encoder.finish());
    first.slice(..).map_async(wgpu::MapMode::Read, move |_| {
        queue.submit([commands]);
    });
    for _ in 0..4 {
        rig.device.poll(wgpu::PollType::Poll).unwrap();
    }
    assert_eq!(*events.lock().unwrap(), ["map error", "work done"]);
}

#[test]
fn an_idle_device_is_empty_while_a_callback_of_another_one_waits() {
    let rig = rig(64);
    let (_adapter, idle, _queue) = mock_device(&rig.instance);
    let events = Events::default();
    let first = rig.buffer(48, wgpu::BufferUsages::MAP_READ);
    let too_large = rig.buffer(MAX_WRITE_MAP_BYTES + 8, wgpu::BufferUsages::MAP_WRITE);
    let failed = events.clone();
    first.slice(..).map_async(wgpu::MapMode::Read, move |_| {
        let names = ["mapped", "failed"];
        map(&too_large, wgpu::MapMode::Write, &failed, names);
        failed.lock().unwrap().push("first");
    });
    // This poll runs the first callback, and the next one the callback of the map that failed.
    let status = idle.poll(wgpu::PollType::Poll).unwrap();
    assert_eq!(*events.lock().unwrap(), ["first"]);
    assert!(status.is_queue_empty());
    assert!(rig.instance.poll_all(false));
    assert_eq!(*events.lock().unwrap(), ["first", "failed"]);
}

/// The last handle that can poll goes away inside a callback, so the failed map never reports. The
/// work-done callback behind it must not keep itself and the connection alive.
#[test]
fn a_work_done_callback_behind_a_map_that_never_reports_is_dropped_with_the_connection() {
    let rig = rig(65);
    let too_large = [(); 2].map(|()| {
        let size = MAX_WRITE_MAP_BYTES + 8;
        rig.buffer(size, wgpu::BufferUsages::MAP_WRITE)
    });
    let [outer, inner] = too_large;
    let held = Arc::new(());
    let kept = Arc::downgrade(&held);
    // This map fails at once, so its callback runs inside `map_async`.
    outer.slice(..).map_async(wgpu::MapMode::Write, move |_| {
        let names = ["mapped", "failed"];
        map(&inner, wgpu::MapMode::Write, &Events::default(), names);
        rig.queue
            .on_submitted_work_done(move || drop((inner, held)));
        drop(rig);
    });
    drop(outer);
    assert!(kept.upgrade().is_none());
}

/// Programs for Waffle end at a panic. Here the caller goes on after it.
#[test]
fn a_work_done_callback_is_kept_when_an_earlier_callback_panics_during_its_registration() {
    let rig = rig(66);
    let events = Events::default();
    let [first, second] = [(); 2].map(|()| rig.buffer(48, wgpu::BufferUsages::MAP_READ));
    first.slice(..).map_async(wgpu::MapMode::Read, move |_| {
        // The connection is lost, so this fails at the next drain.
        let second = second.slice(..);
        second.map_async(wgpu::MapMode::Read, |_| panic!("the second map failed"));
    });
    rig.gpu.state.lock().unwrap().fail_completions = true;
    rig.instance.poll_all(false);
    let register = || rig.on_work_done(&events, "first");
    let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(register));
    assert!(caught.is_err());
    rig.on_work_done(&events, "second");
    rig.assert_all_work_ends(&events, &["first", "second"]);
}

#[test]
fn a_map_canceled_while_it_waits_for_room_leaves_nothing_behind() {
    let rig = rig(67);
    let events = Events::default();
    let [_first, second] = two_reads_in_turn(&rig, &events);
    second.unmap();
    assert_eq!(*events.lock().unwrap(), ["failed"]);
    rig.assert_all_work_ends(&events, &["failed", "mapped"]);
}

#[test]
fn a_part_that_fails_ends_the_read_and_the_buffer_can_be_mapped_again() {
    let rig = rig(51);
    let events = Events::default();
    let picture = numbered_words(PICTURE_BYTES);
    let buffer = rig.filled_buffer(&picture);
    rig.gpu.state.lock().unwrap().fail_map_at = Some(MAP_PART_BYTES as usize);
    read(&buffer, &events);
    assert!(rig.wait().is_queue_empty());
    assert_eq!(*events.lock().unwrap(), ["failed"]);
    assert_eq!(rig.map_commands().len(), 2);
    buffer.unmap();
    read(&buffer, &events);
    assert!(rig.wait().is_queue_empty());
    assert_eq!(*events.lock().unwrap(), ["failed", "mapped"]);
    assert!(buffer.slice(..).get_mapped_range().unwrap()[..] == picture[..]);
}

#[test]
fn reads_at_an_offset_keep_their_bytes_apart() {
    const OFFSET: u64 = 264;
    let rig = rig(52);
    let events = Events::default();
    let contents: Vec<Vec<u8>> = [TWO_PARTS_BYTES, 4096, PICTURE_BYTES, 4096, TWO_PARTS_BYTES]
        .into_iter()
        .zip(1u8..)
        .map(|(bytes, seed)| {
            let words = numbered_words(OFFSET + bytes);
            words.into_iter().map(|byte| byte ^ seed).collect()
        })
        .collect();
    let buffers: Vec<_> = contents.iter().map(|it| rig.filled_buffer(it)).collect();
    for buffer in &buffers {
        let events = events.clone();
        buffer
            .slice(OFFSET..)
            .map_async(wgpu::MapMode::Read, move |result| {
                result.unwrap();
                events.lock().unwrap().push("mapped");
            });
    }
    assert!(rig.wait().is_queue_empty());
    assert_eq!(*events.lock().unwrap(), vec!["mapped"; buffers.len()]);
    for (buffer, contents) in buffers.iter().zip(&contents) {
        let view = buffer.slice(OFFSET..).get_mapped_range().unwrap();
        assert!(view[..] == contents[OFFSET as usize..]);
    }
}

#[test]
fn a_read_that_does_not_fit_in_memory_fails_before_it_is_sent() {
    let rig = rig(53);
    let events = Events::default();
    let buffer = rig.buffer(1 << 63, wgpu::BufferUsages::MAP_READ);
    let (instance, done) = (rig.instance.clone(), events.clone());
    buffer
        .slice(..)
        .map_async(wgpu::MapMode::Read, move |result| {
            // A wait inside the callback must not wait for this map.
            assert!(instance.poll_all(true));
            done.lock()
                .unwrap()
                .push(if result.is_ok() { "mapped" } else { "failed" });
        });
    assert!(rig.wait().is_queue_empty());
    assert_eq!(*events.lock().unwrap(), ["failed"]);
    assert!(rig.map_commands().is_empty());
}

fn read_empty_ranges_between_others(empty_results_take_slots: bool) {
    let rig = rig(54);
    rig.gpu.state.lock().unwrap().empty_results_take_slots = empty_results_take_slots;
    let events = Events::default();
    let before = rig.filled_buffer(&[17; 64]);
    let empty = rig.buffer(64, wgpu::BufferUsages::MAP_READ);
    let after = rig.filled_buffer(&[23; 64]);
    for _ in 0..PAYLOAD_SLOTS * 2 {
        read(&before, &events);
        let done = events.clone();
        empty
            .slice(..0)
            .map_async(wgpu::MapMode::Read, move |result| {
                result.unwrap();
                done.lock().unwrap().push("empty");
            });
        read(&after, &events);
        assert!(rig.wait().is_queue_empty());
        assert_eq!(
            events.lock().unwrap().split_off(0),
            ["mapped", "empty", "mapped"]
        );
        assert!(before.slice(..).get_mapped_range().unwrap()[..] == [17; 64]);
        assert!(after.slice(..).get_mapped_range().unwrap()[..] == [23; 64]);
        for buffer in [&before, &empty, &after] {
            buffer.unmap();
        }
    }
    rig.assert_arena_empty();
}

#[test]
fn empty_maps_without_a_payload_leave_other_reads_alone() {
    read_empty_ranges_between_others(false);
}

#[test]
fn empty_maps_with_a_payload_give_their_slot_back() {
    read_empty_ranges_between_others(true);
}

#[test]
fn a_waiting_thread_lets_another_one_ask_for_the_next_map() {
    let rig = rig(55);
    let events = Events::default();
    let _buffers = two_reads_in_turn(&rig, &events);
    let (pause, entered, release) = payload_pause_pair();
    *rig.gpu.payload_pause.lock().unwrap() = Some(pause);
    let device = rig.device.clone();
    let waiting = std::thread::spawn(move || {
        entered.recv_timeout(Duration::from_secs(10)).unwrap();
        device.poll(wgpu::PollType::wait_indefinitely())
    });
    let releasing = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        release.send(()).unwrap();
    });
    rig.device.poll(wgpu::PollType::Poll).unwrap();
    releasing.join().unwrap();
    assert!(waiting.join().unwrap().unwrap().is_queue_empty());
    assert_eq!(*events.lock().unwrap(), ["mapped"; 2]);
}

/// Reads a buffer again from every map callback, like a program that reads back each frame. It
/// stops at `ROUND_LIMIT`, so a wait that follows the new maps ends too.
#[derive(Clone)]
struct Readback {
    queue: Option<wgpu::Queue>,
    buffer: wgpu::Buffer,
    rounds: Arc<AtomicUsize>,
}

const ROUND_LIMIT: usize = 200;

impl Readback {
    fn start(rig: &Rig, submits: bool) -> Self {
        let readback = Self {
            queue: submits.then(|| rig.queue.clone()),
            buffer: rig.buffer(48, wgpu::BufferUsages::MAP_READ),
            rounds: Arc::default(),
        };
        readback.read();
        readback
    }

    fn read(&self) {
        let readback = self.clone();
        self.buffer
            .slice(..)
            .map_async(wgpu::MapMode::Read, move |_| {
                if readback.rounds.fetch_add(1, Ordering::Relaxed) + 1 == ROUND_LIMIT {
                    return;
                }
                readback.buffer.unmap();
                if let Some(queue) = &readback.queue {
                    queue.submit([]);
                }
                readback.read();
            });
    }

    fn take_rounds(&self) -> usize {
        self.rounds.swap(0, Ordering::Relaxed)
    }
}

/// Rounds of a readback during one forced or indefinite wait of each kind.
fn rounds_of_each_wait(submits: bool) -> [usize; 3] {
    let waits: [fn(&Rig); 3] = [
        |rig| {
            rig.instance.poll_all(true);
        },
        |rig| {
            rig.wait();
        },
        |rig| {
            rig.wait_for(&rig.queue.submit([]).unwrap());
        },
    ];
    waits.map(|wait| {
        let rig = rig(56);
        let readback = Readback::start(&rig, submits);
        wait(&rig);
        readback.take_rounds()
    })
}

#[test]
fn waits_leave_out_what_a_callback_submits_and_maps() {
    assert_eq!(rounds_of_each_wait(true), [1; 3]);
}

#[test]
fn waits_leave_out_a_map_that_a_callback_starts() {
    assert_eq!(rounds_of_each_wait(false), [1; 3]);
}

#[test]
fn a_lost_connection_ends_a_wait_although_every_callback_maps_again() {
    let rig = rig(57);
    let readback = Readback::start(&rig, true);
    rig.gpu.state.lock().unwrap().fail_completions = true;
    // The callback of the map that failed inside the first callback runs at the next poll.
    assert!(!rig.instance.poll_all(true));
    assert_eq!(readback.take_rounds(), 1);
    assert!(
        rig.device
            .poll(wgpu::PollType::wait_indefinitely())
            .is_err()
    );
    assert_eq!(readback.take_rounds(), 1);
}

#[test]
fn a_forced_wait_runs_the_work_done_callbacks_that_exist() {
    let rig = rig(58);
    let events = Events::default();
    rig.queue.submit([]);
    rig.on_work_done(&events, "first");
    rig.on_work_done(&events, "second");
    rig.assert_all_work_ends(&events, &["first", "second"]);
}

#[test]
fn a_work_done_callback_can_wait_for_its_own_submission() {
    let rig = rig(59);
    let events = Events::default();
    drop(two_reads_in_turn(&rig, &events));
    assert_eq!(*events.lock().unwrap(), ["failed"; 2]);
    let submission = rig.queue.submit([]).unwrap();
    let (device, done) = (rig.device.clone(), events.clone());
    rig.queue.on_submitted_work_done(move || {
        let waited = device.poll(wgpu::PollType::Wait {
            submission_index: Some(submission),
            timeout: Some(Duration::from_secs(1)),
        });
        let name = if waited.is_ok() { "waited" } else { "timeout" };
        done.lock().unwrap().push(name);
    });
    rig.wait();
    assert_eq!(*events.lock().unwrap(), ["failed", "failed", "waited"]);
}
