//! Maps that are larger or more numerous than the runtime's payload arena takes at once.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use waffle_gpu_sys::op;
use waffle_wgpu::connection::{MAP_PART_BYTES, MAX_WRITE_MAP_BYTES};
use waffle_wgpu::create_instance_with_ports;

// Each test file uses part of the shared mock.
#[allow(dead_code)]
mod support;

use support::{MockRuntimeGpu, PAYLOAD_SLOTS, make_mock_wayland, mock_device};

/// An RGBA picture of 1280 by 720 pixels.
const PICTURE_BYTES: u64 = 1280 * 720 * 4;

type Events = Arc<Mutex<Vec<&'static str>>>;

struct Rig {
    gpu: MockRuntimeGpu,
    _instance: wgpu::Instance,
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
        _instance: instance,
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
    rig.gpu.state.lock().unwrap().contents = picture.clone();
    let buffer = rig.buffer(PICTURE_BYTES, wgpu::BufferUsages::MAP_READ);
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
    // One part each for `first` and `second` at most, and none for `waiting`.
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
    let done = events.clone();
    rig.queue
        .on_submitted_work_done(move || done.lock().unwrap().push("work done"));
    rig.device
        .poll(wgpu::PollType::Wait {
            submission_index: Some(newest),
            timeout: Some(Duration::from_secs(60)),
        })
        .unwrap();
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
    let done = events.clone();
    rig.queue
        .on_submitted_work_done(move || done.lock().unwrap().push("work done"));
    rig.gpu.state.lock().unwrap().fail_completions = true;
    let wait = rig.device.poll(wgpu::PollType::wait_indefinitely());
    assert!(wait.is_err());
    let expected = ["failed", "failed", "failed", "work done"];
    assert_eq!(*events.lock().unwrap(), expected);
}
