//! Maps that are larger or more numerous than the runtime's payload arena takes at once.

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
    assert!(rig.instance.poll_all(true));
    assert_eq!(*events.lock().unwrap(), ["mapped"]);
}

#[test]
fn a_wait_for_a_submission_finishes_its_own_maps_only() {
    let rig = rig(48);
    let events = Events::default();
    let usage = wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST;
    let first = rig.buffer(TWO_PARTS_BYTES, usage);
    let second = rig.buffer(PICTURE_BYTES, usage);
    let earlier = rig.submit_write(&first);
    map(&first, wgpu::MapMode::Read, &events, ["first", "no first"]);
    rig.on_work_done(&events, "first done");
    let later = rig.submit_write(&second);
    let names = ["second", "no second"];
    map(&second, wgpu::MapMode::Read, &events, names);
    rig.on_work_done(&events, "second done");
    assert!(!rig.wait_for(&earlier).is_queue_empty());
    assert_eq!(*events.lock().unwrap(), ["first", "first done"]);
    assert!(rig.wait_for(&later).is_queue_empty());
    let expected = ["first", "first done", "second", "second done"];
    assert_eq!(*events.lock().unwrap(), expected);
}

#[test]
fn a_map_belongs_to_the_last_submission_that_used_its_buffer() {
    let rig = rig(49);
    let events = Events::default();
    let usage = wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST;
    let first = rig.buffer(TWO_PARTS_BYTES, usage);
    let second = rig.buffer(PICTURE_BYTES, usage);
    let earlier = rig.submit_write(&first);
    rig.submit_write(&second);
    map(&first, wgpu::MapMode::Read, &events, ["first", "no first"]);
    let names = ["second", "no second"];
    map(&second, wgpu::MapMode::Read, &events, names);
    assert!(!rig.wait_for(&earlier).is_queue_empty());
    assert_eq!(*events.lock().unwrap(), ["first"]);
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
    // The second read doesn't fit in the arena beside the first.
    let buffers = [(); 2].map(|()| rig.buffer(400 * 1024, wgpu::BufferUsages::MAP_READ));
    for buffer in &buffers {
        read(buffer, &events);
    }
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
