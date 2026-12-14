//! Regression tests for surface pacing, resource lifetimes, buffer mapping and device polling.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use waffle_gpu_sys::{object_kind, op};
use waffle_wgpu::{WaffleSurface, WaylandRevokeReason, create_instance_with_ports};

// Each test file uses part of the shared mock.
#[allow(dead_code)]
mod support;

use support::{
    MockRuntimeGpu, PAYLOAD_SLOTS, fake_wayland_target, find_command_pos, find_release_pos,
    make_mock_wayland, mock_device,
};

type MapOutcome = Arc<Mutex<Vec<Result<(), wgpu::BufferAsyncError>>>>;

fn configured_surface(
    instance: &wgpu::Instance,
    adapter: &wgpu::Adapter,
    device: &wgpu::Device,
) -> wgpu::Surface<'static> {
    let surface = unsafe { instance.create_surface_unsafe(fake_wayland_target()) }.unwrap();
    let config = surface.get_default_config(adapter, 32, 32).unwrap();
    surface.configure(device, &config);
    surface
}

fn present_one(surface: &wgpu::Surface<'_>, device: &wgpu::Device, queue: &wgpu::Queue) {
    let wgpu::CurrentSurfaceTexture::Success(frame) = surface.get_current_texture() else {
        panic!("expected a texture");
    };
    let view = frame.texture.create_view(&Default::default());
    let mut encoder = device.create_command_encoder(&Default::default());
    drop(encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: &view,
            depth_slice: None,
            resolve_target: None,
            ops: wgpu::Operations::default(),
        })],
        ..Default::default()
    }));
    queue.submit(Some(encoder.finish()));
    queue.present(frame);
}

fn map_buffer(
    device: &wgpu::Device,
    usage: wgpu::BufferUsages,
    mapped_at_creation: bool,
) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size: 48,
        usage,
        mapped_at_creation,
    })
}

fn start_map(buffer: &wgpu::Buffer, mode: wgpu::MapMode, outcome: &MapOutcome) {
    let outcome = outcome.clone();
    buffer.slice(..).map_async(mode, move |result| {
        outcome.lock().unwrap().push(result);
    });
}

#[test]
fn a_surface_without_frame_credit_times_out_without_blocking_its_sibling() {
    let gpu = MockRuntimeGpu::new();
    gpu.state.lock().unwrap().withhold_first_surface = true;
    let (wl_surface, factory) = make_mock_wayland(5, 1, false);
    let instance = create_instance_with_ports(Arc::new(gpu.clone()), factory);
    let (adapter, device, queue) = mock_device(&instance);
    let hidden = configured_surface(&instance, &adapter, &device);
    let visible = configured_surface(&instance, &adapter, &device);

    // The mock panics on an indefinite wait, so each call here returns on its own.
    assert!(matches!(
        hidden.get_current_texture(),
        wgpu::CurrentSurfaceTexture::Timeout
    ));
    let hidden_handle = gpu.state.lock().unwrap().acquires[0];
    for _ in 0..3 {
        present_one(&visible, &device, &queue);
        assert!(matches!(
            hidden.get_current_texture(),
            wgpu::CurrentSurfaceTexture::Timeout
        ));
    }
    let hidden_acquires = |gpu: &MockRuntimeGpu| {
        let state = gpu.state.lock().unwrap();
        state
            .acquires
            .iter()
            .filter(|&&surface| surface == hidden_handle)
            .count()
    };
    // Without credit, the hidden surface does not ask the runtime again.
    assert_eq!(hidden_acquires(&gpu), 1);
    assert_eq!(wl_surface.redeemed.lock().unwrap().len(), 3);

    gpu.grant_credit(hidden_handle);
    present_one(&hidden, &device, &queue);
    assert_eq!(hidden_acquires(&gpu), 2);
    assert_eq!(wl_surface.redeemed.lock().unwrap().len(), 4);
}

#[test]
fn revocation_between_acquire_and_present_abandons_the_ticket_and_loses_the_surface() {
    let gpu = MockRuntimeGpu::new();
    let (wl_surface, factory) = make_mock_wayland(6, 1, false);
    let instance = create_instance_with_ports(Arc::new(gpu.clone()), factory);
    let (adapter, device, queue) = mock_device(&instance);
    let surface = configured_surface(&instance, &adapter, &device);

    let wgpu::CurrentSurfaceTexture::Success(frame) = surface.get_current_texture() else {
        panic!("expected a texture");
    };
    *wl_surface.revoked.lock().unwrap() = Some(WaylandRevokeReason::Resized);
    queue.present(frame);
    assert!(
        surface
            .as_custom::<WaffleSurface>()
            .unwrap()
            .present_failed()
    );
    assert!(wl_surface.redeemed.lock().unwrap().is_empty());
    assert_eq!(*wl_surface.abandoned.lock().unwrap(), vec![1]);
    assert!(matches!(
        surface.get_current_texture(),
        wgpu::CurrentSurfaceTexture::Lost
    ));

    // A failed runtime present reports the same way immediately and on the next acquire.
    *wl_surface.revoked.lock().unwrap() = None;
    gpu.state.lock().unwrap().fail_present = true;
    let fresh = configured_surface(&instance, &adapter, &device);
    let wgpu::CurrentSurfaceTexture::Success(frame) = fresh.get_current_texture() else {
        panic!("expected a texture");
    };
    queue.present(frame);
    assert!(fresh.as_custom::<WaffleSurface>().unwrap().present_failed());
    assert!(wl_surface.redeemed.lock().unwrap().is_empty());
    assert!(matches!(
        fresh.get_current_texture(),
        wgpu::CurrentSurfaceTexture::Lost
    ));
}

#[test]
fn recorded_commands_keep_resources_alive_until_their_encode_record() {
    let gpu = MockRuntimeGpu::new();
    let (_wl, factory) = make_mock_wayland(7, 1, false);
    let instance = create_instance_with_ports(Arc::new(gpu.clone()), factory);
    let (_adapter, device, queue) = mock_device(&instance);

    let buffer = map_buffer(&device, wgpu::BufferUsages::COPY_DST, false);
    let mut encoder = device.create_command_encoder(&Default::default());
    encoder.clear_buffer(&buffer, 0, None);
    drop(buffer);
    assert!(
        find_command_pos(&gpu.state.lock().unwrap().commands, op::RELEASE).is_none(),
        "the recording still holds the buffer"
    );
    queue.submit(Some(encoder.finish()));
    {
        let state = gpu.state.lock().unwrap();
        let encode = find_command_pos(&state.commands, op::ENCODE).expect("encode record");
        assert!(encode < find_release_pos(&state.commands, object_kind::BUFFER));
    }

    // An encoder dropped before finishing lets its resources go without encoding anything.
    let early = map_buffer(&device, wgpu::BufferUsages::COPY_DST, false);
    let mut abandoned = device.create_command_encoder(&Default::default());
    abandoned.clear_buffer(&early, 0, None);
    drop(early);
    drop(abandoned);

    // RenderBundleEncoder retains referenced resources through RENDER_BUNDLE emission too.
    let vertex = map_buffer(&device, wgpu::BufferUsages::VERTEX, false);
    let mut bundle_encoder =
        device.create_render_bundle_encoder(&wgpu::RenderBundleEncoderDescriptor {
            label: None,
            color_formats: &[Some(wgpu::TextureFormat::Bgra8Unorm)],
            depth_stencil: None,
            sample_count: 1,
            multiview: None,
        });
    bundle_encoder.set_vertex_buffer(0, vertex.slice(..));
    drop(vertex);
    let _bundle = bundle_encoder.finish(&wgpu::RenderBundleDescriptor { label: None });
    device.poll(wgpu::PollType::Poll).unwrap();

    let state = gpu.state.lock().unwrap();
    let encodes = state
        .commands
        .iter()
        .filter(|(code, _)| *code == op::ENCODE);
    assert_eq!(encodes.count(), 1);
    let bundle_pos =
        find_command_pos(&state.commands, op::RENDER_BUNDLE).expect("render bundle record");
    let buffer_release_positions: Vec<usize> = state
        .commands
        .iter()
        .enumerate()
        .filter_map(|(idx, (code, body))| {
            (*code == op::RELEASE
                && u32::from_le_bytes(body[0..4].try_into().unwrap()) == object_kind::BUFFER)
                .then_some(idx)
        })
        .collect();
    assert_eq!(buffer_release_positions.len(), 3);
    assert!(
        bundle_pos < buffer_release_positions[2],
        "vertex buffer released before render bundle emission"
    );
}

#[test]
fn dropping_everything_during_a_pending_map_closes_the_connection() {
    let gpu = MockRuntimeGpu::new();
    let (_wl, factory) = make_mock_wayland(8, 1, false);
    let outcome = MapOutcome::default();
    {
        let instance = create_instance_with_ports(Arc::new(gpu.clone()), factory);
        let (_adapter, device, _queue) = mock_device(&instance);
        let buffer = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
        start_map(&buffer, wgpu::MapMode::Read, &outcome);
    }
    let state = gpu.state.lock().unwrap();
    assert_eq!(state.closed, 1, "a pending map kept the connection alive");
    let results = outcome.lock().unwrap();
    assert_eq!(results.len(), 1);
    assert!(results[0].is_err());
}

fn writable_buffer_setup(
    binding_id: u32,
    mapped_at_creation: bool,
) -> (MockRuntimeGpu, wgpu::Device, wgpu::Buffer) {
    let gpu = MockRuntimeGpu::new();
    let (_wl, factory) = make_mock_wayland(binding_id, 1, false);
    let instance = create_instance_with_ports(Arc::new(gpu.clone()), factory);
    let (_adapter, device, _queue) = mock_device(&instance);
    let buffer = map_buffer(
        &device,
        wgpu::BufferUsages::MAP_WRITE | wgpu::BufferUsages::COPY_SRC,
        mapped_at_creation,
    );
    (gpu, device, buffer)
}

#[test]
fn repeated_write_maps_return_every_payload_slot() {
    let (gpu, device, buffer) = writable_buffer_setup(9, false);
    let outcome = MapOutcome::default();
    let rounds = PAYLOAD_SLOTS + 8;
    for round in 0..rounds {
        start_map(&buffer, wgpu::MapMode::Write, &outcome);
        device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
        // Overwrite only the first half of the slice; the trailing bytes must retain the
        // runtime's published payload (0xAB), proving the write map consumed it.
        let mut view = buffer.slice(0..8).get_mapped_range_mut().unwrap();
        view.slice(0..4).copy_from_slice(&[round as u8; 4]);
        drop(view);
        buffer.unmap();
    }
    device.poll(wgpu::PollType::Poll).unwrap();
    let results = outcome.lock().unwrap();
    assert_eq!(results.len(), rounds);
    assert!(results.iter().all(Result::is_ok));
    let state = gpu.state.lock().unwrap();
    assert!(state.payloads.is_empty(), "map payloads were never read");
    assert_eq!(state.unmap_writes.len(), rounds);
    assert_eq!(
        state.unmap_writes[0],
        vec![(0, vec![0, 0, 0, 0, 0xAB, 0xAB, 0xAB, 0xAB])]
    );
}

#[test]
fn mapped_writes_reach_the_stream_sorted_merged_and_final() {
    let (gpu, device, buffer) = writable_buffer_setup(10, true);
    let write = |range: std::ops::Range<u64>, value: u8| {
        let mut view = buffer.slice(range.clone()).get_mapped_range_mut().unwrap();
        view.copy_from_slice(&vec![value; (range.end - range.start) as usize]);
        view
    };
    // Disjoint views dropped out of order, then an overlapping revisit, an untouched view that
    // must not mark untouched bytes dirty, and a separate range.
    let high = write(16..32, 2);
    let low = write(0..16, 1);
    drop(high);
    drop(low);
    drop(write(8..24, 3));
    let untouched = buffer.slice(32..40).get_mapped_range_mut().unwrap();
    drop(untouched);
    drop(write(40..48, 4));
    buffer.unmap();
    device.poll(wgpu::PollType::Poll).unwrap();

    let state = gpu.state.lock().unwrap();
    let expected_low = [vec![1; 8], vec![3; 16], vec![2; 8]].concat();
    assert_eq!(
        state.unmap_writes,
        vec![vec![(0, expected_low), (40, vec![4; 8])]]
    );
    // The write-back record unmaps the buffer by itself.
    assert!(find_command_pos(&state.commands, op::BUFFER_UNMAP).is_none());
}

#[test]
fn waiting_on_an_idle_device_returns_at_once() {
    let gpu = MockRuntimeGpu::new();
    let (_wl, factory) = make_mock_wayland(11, 1, false);
    let instance = create_instance_with_ports(Arc::new(gpu), factory);
    let (_adapter, device, _queue) = mock_device(&instance);
    let status = device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    assert!(status.is_queue_empty());
}

#[test]
fn waits_follow_their_submission_index_through_unrelated_completions() {
    let gpu = MockRuntimeGpu::new();
    gpu.state.lock().unwrap().hold_work_done = true;
    let (_wl, factory) = make_mock_wayland(12, 1, false);
    let instance = create_instance_with_ports(Arc::new(gpu.clone()), factory);
    let (_adapter, device, queue) = mock_device(&instance);
    let first = queue.submit([]).expect("first submission index");
    let second = queue.submit([]).expect("second submission index");
    assert_ne!(format!("{first:?}"), format!("{second:?}"));

    // An unrelated frame credit arrives first and must not end either wait.
    gpu.grant_credit(waffle_gpu_sys::WireHandle::new(99, 1));
    let short = Some(Duration::from_millis(20));
    let wait = |index: &wgpu::SubmissionIndex| {
        device.poll(wgpu::PollType::Wait {
            submission_index: Some(index.clone()),
            timeout: short,
        })
    };
    assert!(matches!(wait(&first), Err(wgpu::PollError::Timeout)));
    gpu.release_work_done();
    assert!(matches!(wait(&first), Ok(wgpu::PollStatus::WaitSucceeded)));
    assert!(matches!(wait(&second), Err(wgpu::PollError::Timeout)));
    gpu.release_work_done();
    assert!(matches!(wait(&second), Ok(wgpu::PollStatus::QueueEmpty)));
}

#[test]
fn cancelling_a_pending_map_does_not_block_subsequent_waits() {
    let gpu = MockRuntimeGpu::new();
    let (_wl, factory) = make_mock_wayland(14, 1, false);
    let instance = create_instance_with_ports(Arc::new(gpu), factory);
    let (_adapter, device, _queue) = mock_device(&instance);
    let outcome = MapOutcome::default();
    let buffer = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    start_map(&buffer, wgpu::MapMode::Read, &outcome);
    drop(buffer);
    let results = outcome.lock().unwrap();
    assert_eq!(results.len(), 1);
    assert!(results[0].is_err());
    drop(results);
    assert!(
        device
            .poll(wgpu::PollType::wait_indefinitely())
            .unwrap()
            .is_queue_empty()
    );
    assert!(instance.poll_all(true));
}

#[test]
fn a_failed_transport_fails_the_wait() {
    let gpu = MockRuntimeGpu::new();
    gpu.state.lock().unwrap().hold_work_done = true;
    let (_wl, factory) = make_mock_wayland(13, 1, false);
    let instance = create_instance_with_ports(Arc::new(gpu.clone()), factory);
    let (_adapter, device, queue) = mock_device(&instance);
    queue.submit([]);
    gpu.state.lock().unwrap().fail_completions = true;
    assert!(device.poll(wgpu::PollType::wait_indefinitely()).is_err());
}
