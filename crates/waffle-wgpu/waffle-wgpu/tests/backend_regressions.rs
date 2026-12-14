//! Regression tests for surface pacing, resource lifetimes, buffer mapping and device polling.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use waffle_gpu_sys::{WireHandle, enums, object_kind, op};
use waffle_wgpu::connection::OwnedGpuHandle;
use waffle_wgpu::{
    GpuConnection, WaffleInstance, WaffleSurface, WaylandRevokeReason, create_instance_with_ports,
};

// Each test file uses part of the shared mock.
#[allow(dead_code)]
mod support;

use support::{
    MockRuntimeGpu, PAYLOAD_SLOTS, fake_wayland_target, find_command_pos, find_release_pos,
    make_mock_wayland, mock_device, payload_pause_pair,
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

fn run_empty_render_pass(encoder: &mut wgpu::CommandEncoder, view: &wgpu::TextureView) {
    drop(encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view,
            depth_slice: None,
            resolve_target: None,
            ops: wgpu::Operations::default(),
        })],
        ..Default::default()
    }));
}

fn present_one(surface: &wgpu::Surface<'_>, device: &wgpu::Device, queue: &wgpu::Queue) {
    let wgpu::CurrentSurfaceTexture::Success(frame) = surface.get_current_texture() else {
        panic!("expected a texture");
    };
    let view = frame.texture.create_view(&Default::default());
    let mut encoder = device.create_command_encoder(&Default::default());
    run_empty_render_pass(&mut encoder, &view);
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

fn assert_closed_and_failed(gpu: &MockRuntimeGpu, outcome: &MapOutcome, msg: &str) {
    assert_eq!(gpu.state.lock().unwrap().closed, 1, "{msg}");
    let results = outcome.lock().unwrap();
    assert_eq!(results.len(), 1);
    assert!(results[0].is_err());
}

#[test]
fn dropping_everything_during_a_pending_map_closes_the_connection() {
    let outcome = MapOutcome::default();
    let gpu = {
        let (gpu, _instance, _adapter, device, _queue) = setup_mock(8);
        let buffer = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
        start_map(&buffer, wgpu::MapMode::Read, &outcome);
        gpu
    };
    assert_closed_and_failed(&gpu, &outcome, "a pending map kept the connection alive");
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

fn setup_mock(
    binding_id: u32,
) -> (
    MockRuntimeGpu,
    wgpu::Instance,
    wgpu::Adapter,
    wgpu::Device,
    wgpu::Queue,
) {
    let gpu = MockRuntimeGpu::new();
    let (_wl, factory) = make_mock_wayland(binding_id, 1, false);
    let instance = create_instance_with_ports(Arc::new(gpu.clone()), factory);
    let (adapter, device, queue) = mock_device(&instance);
    (gpu, instance, adapter, device, queue)
}

fn first_handle_of(body: &[u8]) -> WireHandle {
    let id = u32::from_le_bytes(body[0..4].try_into().unwrap());
    let generation = u32::from_le_bytes(body[4..8].try_into().unwrap());
    WireHandle::new(id, generation)
}

fn created_buffer_handles(commands: &[(u16, Vec<u8>)]) -> Vec<WireHandle> {
    commands
        .iter()
        .filter(|(code, _)| *code == op::DEVICE_CREATE_BUFFER)
        .map(|(_, body)| first_handle_of(body))
        .collect()
}

#[test]
fn dropping_unfinished_passes_reclaims_handles_without_release_or_generation_bump() {
    let (gpu, _instance, _adapter, device, _queue) = setup_mock(15);

    // Begin and drop a compute pass on an unfinished encoder, then verify slot reuse.
    let mut enc = device.create_command_encoder(&Default::default());
    drop(enc.begin_compute_pass(&Default::default()));
    drop(enc);
    // Flush releases; the encoder handle is released, the compute pass handle is reclaimed locally.
    device.poll(wgpu::PollType::Poll).unwrap();
    let (encoder_handle, compute_reused) = {
        let state = gpu.state.lock().unwrap();
        assert!(
            !state
                .released
                .iter()
                .any(|(kind, _)| *kind == object_kind::COMPUTE_PASS_ENCODER),
            "unpublished compute pass emitted OP_RELEASE"
        );
        let enc_h = state
            .released
            .iter()
            .find(|(kind, _)| *kind == object_kind::COMMAND_ENCODER)
            .map(|(_, h)| *h)
            .expect("encoder release");
        // The compute pass took id = enc_h.id + 1 at generation 1 and reclaimed it locally.
        (enc_h, WireHandle::new(enc_h.id + 1, 1))
    };

    // `WaffleCommandEncoder::drop` reclaims the compute-pass slot first (generation 1 unchanged),
    // then `OwnedGpuHandle::drop` releases the encoder slot (generation + 1).
    let b1 = map_buffer(&device, wgpu::BufferUsages::COPY_DST, false);
    let b2 = map_buffer(&device, wgpu::BufferUsages::COPY_DST, false);
    device.poll(wgpu::PollType::Poll).unwrap();
    {
        let state = gpu.state.lock().unwrap();
        let handles = created_buffer_handles(&state.commands);
        assert_eq!(handles[0], compute_reused);
        assert_eq!(
            handles[1],
            WireHandle::new(encoder_handle.id, encoder_handle.generation + 1)
        );
    }
    drop(b1);
    drop(b2);

    // Repeat with a render pass on an unfinished encoder.
    let tex = device.create_texture(&wgpu::TextureDescriptor {
        label: None,
        size: wgpu::Extent3d {
            width: 8,
            height: 8,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
        view_formats: &[],
        texture_binding_view_dimension: None,
    });
    let view = tex.create_view(&Default::default());
    let mut enc2 = device.create_command_encoder(&Default::default());
    run_empty_render_pass(&mut enc2, &view);
    drop(enc2);
    device.poll(wgpu::PollType::Poll).unwrap();
    let render_pass_expected = {
        let state = gpu.state.lock().unwrap();
        assert!(
            !state
                .released
                .iter()
                .any(|(kind, _)| *kind == object_kind::RENDER_PASS_ENCODER),
            "unpublished render pass emitted OP_RELEASE"
        );
        // The render pass took the highest freshly allocated id (or reclaimed slot); verify the
        // next two allocations include its exact unpublished (id, gen) without any gap.
        let enc2_h = state
            .released
            .iter()
            .rev()
            .find(|(kind, _)| *kind == object_kind::COMMAND_ENCODER)
            .map(|(_, h)| *h)
            .expect("second encoder release");
        WireHandle::new(enc2_h.id + 1, 1)
    };
    let b3 = map_buffer(&device, wgpu::BufferUsages::COPY_DST, false);
    let b4 = map_buffer(&device, wgpu::BufferUsages::COPY_DST, false);
    device.poll(wgpu::PollType::Poll).unwrap();
    let state = gpu.state.lock().unwrap();
    let handles = created_buffer_handles(&state.commands);
    assert!(
        handles[2..].contains(&render_pass_expected),
        "expected reclaimed render pass handle {render_pass_expected:?} in {:?}",
        &handles[2..]
    );
    drop((b3, b4));
}

#[test]
fn nested_device_wait_inside_map_callback_sees_batched_work_done() {
    let (_gpu, _instance, _adapter, device, queue) = setup_mock(16);
    let buffer = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let nested_results: Arc<Mutex<Vec<Result<wgpu::PollStatus, wgpu::PollError>>>> = Arc::default();
    let sub_slot: Arc<Mutex<Option<wgpu::SubmissionIndex>>> = Arc::default();

    // Start the map BEFORE submitting so pending_completions holds [MAP_RESULT, QUEUE_WORK_RESULT]
    // in that exact order in one batch.
    let dev_clone = device.clone();
    let results_clone = nested_results.clone();
    let sub_cb = sub_slot.clone();
    buffer.slice(..).map_async(wgpu::MapMode::Read, move |res| {
        assert!(res.is_ok());
        let sub = sub_cb.lock().unwrap().clone().expect("submission index");
        let first = dev_clone.poll(wgpu::PollType::Wait {
            submission_index: Some(sub),
            timeout: Some(Duration::from_millis(50)),
        });
        let second = dev_clone.poll(wgpu::PollType::wait_indefinitely());
        let mut guard = results_clone.lock().unwrap();
        guard.push(first);
        guard.push(second);
    });
    *sub_slot.lock().unwrap() = Some(queue.submit([]).expect("submission index"));
    assert!(
        device
            .poll(wgpu::PollType::wait_indefinitely())
            .unwrap()
            .is_queue_empty()
    );
    let results = nested_results.lock().unwrap();
    assert_eq!(results.len(), 2);
    assert!(matches!(results[0], Ok(wgpu::PollStatus::QueueEmpty)));
    assert!(matches!(results[1], Ok(wgpu::PollStatus::QueueEmpty)));
}

#[test]
fn earlier_map_callback_unmapping_sibling_cancels_batched_map() {
    let (gpu, _instance, _adapter, device, _queue) = setup_mock(17);
    let first = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let second = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let first_outcome = MapOutcome::default();
    let second_outcome = MapOutcome::default();

    let first_out = first_outcome.clone();
    let second_for_cb = second.clone();
    first.slice(..).map_async(wgpu::MapMode::Read, move |res| {
        first_out.lock().unwrap().push(res);
        second_for_cb.unmap();
    });
    start_map(&second, wgpu::MapMode::Read, &second_outcome);

    assert!(
        device
            .poll(wgpu::PollType::wait_indefinitely())
            .unwrap()
            .is_queue_empty()
    );
    assert_eq!(first_outcome.lock().unwrap().len(), 1);
    assert!(first_outcome.lock().unwrap()[0].is_ok());
    let second_res = second_outcome.lock().unwrap();
    assert_eq!(second_res.len(), 1);
    assert!(second_res[0].is_err(), "cancelled sibling map must fail");
    drop(second_res);
    assert!(
        !second
            .as_custom::<waffle_wgpu::resources::WaffleBuffer>()
            .unwrap()
            .is_mapped(),
        "cancelled sibling map must not restore mapped state"
    );
    assert!(
        gpu.state.lock().unwrap().payloads.is_empty(),
        "cancelled sibling map payload must still be consumed"
    );
    // And `second` can be cleanly mapped again now that it is unmapped.
    let retry = MapOutcome::default();
    start_map(&second, wgpu::MapMode::Read, &retry);
    device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    assert_eq!(retry.lock().unwrap().len(), 1);
    assert!(retry.lock().unwrap()[0].is_ok());
}

#[test]
fn map_callback_capturing_cloned_buffer_still_closes_transport_on_drop() {
    let outcome = MapOutcome::default();
    let gpu = {
        let (gpu, _instance, _adapter, device, _queue) = setup_mock(18);
        let buffer = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
        let captured = buffer.clone();
        let outcome_cb = outcome.clone();
        buffer.slice(..).map_async(wgpu::MapMode::Read, move |res| {
            let ok = res.is_ok();
            outcome_cb.lock().unwrap().push(res);
            if ok {
                let _ = captured.slice(..).get_mapped_range();
                captured.unmap();
            }
        });
        gpu
    };
    assert_closed_and_failed(
        &gpu,
        &outcome,
        "captured buffer in pending map callback leaked the connection",
    );
}

#[test]
fn terminal_transport_error_settles_pending_maps_and_loses_timed_out_surface() {
    // (a) EPIPE from completions settles pending map callbacks outside the lock.
    let (gpu, _instance, _adapter, device, _queue) = setup_mock(19);
    let buffer = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let outcome = MapOutcome::default();
    start_map(&buffer, wgpu::MapMode::Read, &outcome);
    gpu.state.lock().unwrap().fail_completions = true;
    assert!(device.poll(wgpu::PollType::wait_indefinitely()).is_err());
    let results = outcome.lock().unwrap();
    assert_eq!(results.len(), 1);
    assert!(
        results[0].is_err(),
        "EPIPE must settle pending map callback"
    );
    drop(results);

    // (b) EPIPE after a credit timeout reports Lost instead of another Timeout.
    let (gpu2, instance2, adapter2, device2, _queue2) = setup_mock(20);
    gpu2.state.lock().unwrap().withhold_first_surface = true;
    let surface = configured_surface(&instance2, &adapter2, &device2);
    assert!(matches!(
        surface.get_current_texture(),
        wgpu::CurrentSurfaceTexture::Timeout
    ));
    gpu2.state.lock().unwrap().fail_completions = true;
    assert!(matches!(
        surface.get_current_texture(),
        wgpu::CurrentSurfaceTexture::Lost
    ));
}

#[test]
fn failed_queue_work_result_and_submit_flush_failure_propagate_errors() {
    // (a) QUEUE_WORK_RESULT with QUEUE_WORK_DONE_STATUS_ERROR must fail waits.
    let (gpu, _instance, _adapter, device, queue) = setup_mock(21);
    gpu.state.lock().unwrap().work_done_status = Some(enums::QUEUE_WORK_DONE_STATUS_ERROR);
    let failed = queue.submit([]).expect("submission index");
    assert!(matches!(
        device.poll(wgpu::PollType::Wait {
            submission_index: Some(failed),
            timeout: Some(Duration::from_millis(50)),
        }),
        Err(wgpu::PollError::CantWait)
    ));
    assert!(matches!(
        device.poll(wgpu::PollType::wait_indefinitely()),
        Err(wgpu::PollError::CantWait)
    ));

    // (b) Transport failure during submit flush returns None instead of an uncompletable index.
    let (gpu2, _instance2, _adapter2, device2, queue2) = setup_mock(22);
    gpu2.state.lock().unwrap().fail_append = true;
    assert!(queue2.submit([]).is_none());
    assert!(device2.poll(wgpu::PollType::wait_indefinitely()).is_err());
}

#[test]
fn async_present_failed_marks_surface_lost_and_retires_on_drop() {
    let (gpu, instance, adapter, device, queue) = setup_mock(23);
    let surface = configured_surface(&instance, &adapter, &device);
    present_one(&surface, &device, &queue);
    assert!(
        !surface
            .as_custom::<WaffleSurface>()
            .unwrap()
            .present_failed()
    );
    let surface_handle = gpu.state.lock().unwrap().acquires[0];

    gpu.inject_present_failed(surface_handle, "async validation failure");
    device.poll(wgpu::PollType::Poll).unwrap();
    assert!(
        surface
            .as_custom::<WaffleSurface>()
            .unwrap()
            .present_failed()
    );
    assert!(matches!(
        surface.get_current_texture(),
        wgpu::CurrentSurfaceTexture::Lost
    ));

    // Dropping retires per-surface state; a fresh surface works cleanly.
    drop(surface);
    let fresh = configured_surface(&instance, &adapter, &device);
    assert!(!fresh.as_custom::<WaffleSurface>().unwrap().present_failed());
    present_one(&fresh, &device, &queue);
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

#[test]
fn dropping_device_with_resource_capturing_handlers_does_not_deadlock() {
    let gpu = {
        let (gpu, _instance, _adapter, device, _queue) = setup_mock(24);
        let lost_buf = map_buffer(&device, wgpu::BufferUsages::COPY_DST, false);
        let replaced_err_buf = map_buffer(&device, wgpu::BufferUsages::COPY_DST, false);
        let final_err_buf = map_buffer(&device, wgpu::BufferUsages::COPY_DST, false);

        device.set_device_lost_callback(move |_, _| lost_buf.destroy());
        device.on_uncaptured_error(Arc::new(move |_| replaced_err_buf.destroy()));
        // Replacing a handler drops the previous capture outside the connection lock.
        device.on_uncaptured_error(Arc::new(move |_| final_err_buf.destroy()));
        gpu
    };
    assert_eq!(gpu.state.lock().unwrap().closed, 1);
}

#[test]
fn auto_flush_failure_during_unmap_does_not_deadlock_on_reentrant_destroy() {
    let (gpu, _instance, _adapter, device, _queue) = setup_mock(25);
    let large = device.create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size: 1024 * 1024,
        usage: wgpu::BufferUsages::MAP_WRITE | wgpu::BufferUsages::COPY_SRC,
        mapped_at_creation: true,
    });
    let mut view = large.slice(..).get_mapped_range_mut().unwrap();
    view.slice(0..4).copy_from_slice(&[1, 2, 3, 4]);
    drop(view);

    let other = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let outcome = MapOutcome::default();
    let outcome_cb = outcome.clone();
    let large_for_cb = large.clone();
    other.slice(..).map_async(wgpu::MapMode::Read, move |res| {
        outcome_cb.lock().unwrap().push(res);
        large_for_cb.destroy();
    });

    // Unmapping `large` exceeds the 1 MiB auto-flush threshold, hits EPIPE, and synchronously
    // settles `other`'s map callback, which re-enters `large.destroy()`.
    gpu.state.lock().unwrap().fail_append = true;
    large.unmap();

    let results = outcome.lock().unwrap();
    assert_eq!(results.len(), 1);
    assert!(results[0].is_err());
}

#[test]
fn terminal_payload_error_fails_connection_and_settles_held_work_done() {
    let (gpu, _instance, _adapter, device, queue) = setup_mock(26);
    gpu.state.lock().unwrap().hold_work_done = true;
    let sub = queue.submit([]).expect("submission index");
    let work_done_called = Arc::new(Mutex::new(0usize));
    let wd_cb = work_done_called.clone();
    queue.on_submitted_work_done(move || *wd_cb.lock().unwrap() += 1);

    let buffer = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let outcome = MapOutcome::default();
    start_map(&buffer, wgpu::MapMode::Read, &outcome);
    gpu.state.lock().unwrap().fail_payload = true;

    assert!(matches!(
        device.poll(wgpu::PollType::Poll),
        Err(wgpu::PollError::CantWait)
    ));
    assert!(matches!(
        device.poll(wgpu::PollType::Wait {
            submission_index: Some(sub),
            timeout: Some(Duration::from_millis(50)),
        }),
        Err(wgpu::PollError::CantWait)
    ));
    let results = outcome.lock().unwrap();
    assert_eq!(results.len(), 1);
    assert!(results[0].is_err());
    assert_eq!(*work_done_called.lock().unwrap(), 1);
}

#[test]
fn retrying_map_from_cancelled_sibling_callback_emits_unmap_before_retry_map() {
    let (gpu, _instance, _adapter, device, _queue) = setup_mock(27);
    let first = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let second = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let second_events = MapOutcome::default();

    let second_for_first = second.clone();
    first.slice(..).map_async(wgpu::MapMode::Read, move |res| {
        assert!(res.is_ok());
        second_for_first.unmap();
    });
    let second_for_retry = second.clone();
    let events_cb = second_events.clone();
    second.slice(..).map_async(wgpu::MapMode::Read, move |res| {
        let err = res.is_err();
        events_cb.lock().unwrap().push(res);
        if err {
            let events_retry = events_cb.clone();
            second_for_retry
                .slice(..)
                .map_async(wgpu::MapMode::Read, move |retry_res| {
                    events_retry.lock().unwrap().push(retry_res);
                });
        }
    });

    // First poll delivers [MAP_RESULT(A), MAP_RESULT(B)], triggers unmap(B) + retry map(B).
    device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    // Second poll completes the retried map(B).
    device.poll(wgpu::PollType::wait_indefinitely()).unwrap();

    let events = second_events.lock().unwrap();
    assert_eq!(events.len(), 2);
    assert!(events[0].is_err(), "cancelled initial map must fail");
    assert!(events[1].is_ok(), "retried map after unmap must succeed");
    assert!(
        second
            .as_custom::<waffle_wgpu::resources::WaffleBuffer>()
            .unwrap()
            .is_mapped()
    );

    let state = gpu.state.lock().unwrap();
    let first_handle = created_buffer_handles(&state.commands)[0];
    let second_handle = created_buffer_handles(&state.commands)[1];
    let map_unmap_ops: Vec<(u16, WireHandle)> = state
        .commands
        .iter()
        .filter_map(|(code, body)| match *code {
            op::BUFFER_MAP_ASYNC => Some((*code, first_handle_of(&body[8..16]))),
            op::BUFFER_UNMAP => Some((*code, first_handle_of(&body[0..8]))),
            _ => None,
        })
        .collect();
    assert_eq!(
        map_unmap_ops,
        vec![
            (op::BUFFER_MAP_ASYNC, first_handle),
            (op::BUFFER_MAP_ASYNC, second_handle),
            (op::BUFFER_UNMAP, second_handle),
            (op::BUFFER_MAP_ASYNC, second_handle),
        ]
    );
}

#[test]
fn present_failed_in_same_batch_as_surface_texture_returns_lost_and_releases_once() {
    let (gpu, instance, adapter, device, queue) = setup_mock(28);
    let surface = configured_surface(&instance, &adapter, &device);
    present_one(&surface, &device, &queue);
    device.poll(wgpu::PollType::Poll).unwrap();
    let count_texture_releases = |gpu: &MockRuntimeGpu| {
        gpu.state
            .lock()
            .unwrap()
            .released
            .iter()
            .filter(|(kind, _)| *kind == object_kind::TEXTURE)
            .count()
    };
    let before = count_texture_releases(&gpu);

    gpu.state
        .lock()
        .unwrap()
        .prepend_present_failed_on_next_acquire = true;
    assert!(matches!(
        surface.get_current_texture(),
        wgpu::CurrentSurfaceTexture::Lost
    ));
    assert!(
        surface
            .as_custom::<WaffleSurface>()
            .unwrap()
            .present_failed()
    );
    device.poll(wgpu::PollType::Poll).unwrap();
    assert_eq!(
        count_texture_releases(&gpu),
        before + 1,
        "reserved texture handle must be released exactly once"
    );
}

fn submit_map_and_work_done(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    buffer: &wgpu::Buffer,
    events: &Arc<Mutex<Vec<&'static str>>>,
) {
    let encoder = device.create_command_encoder(&Default::default());
    let map_events = events.clone();
    encoder.map_buffer_on_submit(buffer, wgpu::MapMode::Read, .., move |res| {
        map_events
            .lock()
            .unwrap()
            .push(if res.is_ok() { "map_ok" } else { "map_error" });
    });
    let wd_events = events.clone();
    encoder.on_submitted_work_done(move || {
        wd_events.lock().unwrap().push("work_done");
    });
    let _sub = queue.submit(Some(encoder.finish()));
}

fn run_map_on_submit_case(
    binding_id: u32,
    hold_work_done: bool,
    fail_payload: bool,
) -> (Result<wgpu::PollStatus, wgpu::PollError>, Vec<&'static str>) {
    let (gpu, _instance, _adapter, device, queue) = setup_mock(binding_id);
    {
        let mut state = gpu.state.lock().unwrap();
        state.hold_work_done = hold_work_done;
        state.fail_payload = fail_payload;
    }
    let buffer = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let events: Arc<Mutex<Vec<&'static str>>> = Arc::default();
    submit_map_and_work_done(&device, &queue, &buffer, &events);
    let status = device.poll(wgpu::PollType::wait_indefinitely());
    let recorded = events.lock().unwrap().clone();
    (status, recorded)
}

#[test]
fn payload_error_preserves_map_before_work_done_order_on_submit() {
    let (ok_status, ok_events) = run_map_on_submit_case(29, false, false);
    assert!(matches!(ok_status, Ok(wgpu::PollStatus::QueueEmpty)));
    assert_eq!(ok_events, vec!["map_ok", "work_done"]);

    let (batched_status, batched_events) = run_map_on_submit_case(30, false, true);
    assert!(matches!(batched_status, Err(wgpu::PollError::CantWait)));
    assert_eq!(batched_events, vec!["map_error", "work_done"]);

    let (held_status, held_events) = run_map_on_submit_case(31, true, true);
    assert!(matches!(held_status, Err(wgpu::PollError::CantWait)));
    assert_eq!(held_events, vec!["map_error", "work_done"]);
}

#[test]
fn detaching_already_delivered_token_drops_on_late_outside_lock() {
    let gpu = MockRuntimeGpu::new();
    let conn = GpuConnection::with_transport(Arc::new(gpu.clone()));
    conn.open().unwrap();
    let token = conn.alloc_token().unwrap();
    let delivered = Arc::new(Mutex::new(false));
    let delivered_cb = delivered.clone();
    conn.register_token_callback(
        token,
        Box::new(move |record| {
            assert!(record.is_some());
            *delivered_cb.lock().unwrap() = true;
        }),
    );
    conn.write_command(op::QUEUE_ON_SUBMITTED_WORK_DONE, |w| {
        w.write_token(token);
        w.write_handle(WireHandle::new(2, 1));
    })
    .unwrap();
    assert!(conn.poll(0).unwrap());
    assert!(*delivered.lock().unwrap());

    let handle_val = conn.alloc_handle().unwrap();
    let handle = OwnedGpuHandle::new(conn.clone(), object_kind::BUFFER, handle_val);
    let detached = conn.detach_token_callback(
        token,
        Box::new(move |_| {
            let _keep = &handle;
        }),
    );
    assert!(detached.is_none());
    conn.flush().unwrap();
    assert!(
        gpu.state
            .lock()
            .unwrap()
            .released
            .contains(&(object_kind::BUFFER, handle_val))
    );
}

#[test]
fn nested_device_wait_inside_first_map_callback_drains_second_ready_map() {
    let (_gpu, _instance, _adapter, device, _queue) = setup_mock(32);
    let first = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let second = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let second_calls = Arc::new(Mutex::new(0u32));
    let nested_result: Arc<Mutex<Option<Result<wgpu::PollStatus, wgpu::PollError>>>> =
        Arc::default();

    let device_nested = device.clone();
    let nested_slot = nested_result.clone();
    first.slice(..).map_async(wgpu::MapMode::Read, move |res| {
        assert!(res.is_ok());
        let status = device_nested.poll(wgpu::PollType::wait_indefinitely());
        *nested_slot.lock().unwrap() = Some(status);
    });
    let second_cb = second_calls.clone();
    second.slice(..).map_async(wgpu::MapMode::Read, move |res| {
        assert!(res.is_ok());
        *second_cb.lock().unwrap() += 1;
    });

    assert!(matches!(
        device.poll(wgpu::PollType::wait_indefinitely()),
        Ok(wgpu::PollStatus::QueueEmpty)
    ));
    assert!(matches!(
        *nested_result.lock().unwrap(),
        Some(Ok(wgpu::PollStatus::QueueEmpty))
    ));
    assert_eq!(*second_calls.lock().unwrap(), 1);
}

#[test]
fn concurrent_failure_during_drain_handoff_never_strands_settled_callbacks() {
    let gpu = MockRuntimeGpu::new();
    let conn = GpuConnection::with_transport(Arc::new(gpu.clone()));
    conn.open().unwrap();

    // Token 1 triggers a user callback; Token 2 stays pending until Thread B fails the connection.
    let token1 = conn.alloc_token().unwrap();
    let token2 = conn.alloc_token().unwrap();
    let (pause, entered_rx, release_tx) = payload_pause_pair();
    let cb2_settled = Arc::new(Mutex::new(0u32));

    conn.register_token_callback(
        token1,
        Box::new(move |rec| {
            let _ = pause.entered.send(());
            let _ = pause.release.recv_timeout(Duration::from_secs(10));
            assert!(rec.is_some());
        }),
    );
    let cb2_clone = cb2_settled.clone();
    conn.register_token_callback(
        token2,
        Box::new(move |rec| {
            assert!(rec.is_none());
            *cb2_clone.lock().unwrap() += 1;
        }),
    );
    conn.write_command(op::QUEUE_ON_SUBMITTED_WORK_DONE, |w| {
        w.write_token(token1);
        w.write_handle(WireHandle::new(2, 1));
    })
    .unwrap();

    let conn_b = conn.clone();
    let gpu_b = gpu.clone();
    let helper = std::thread::spawn(move || {
        entered_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("callback 1 entered");
        gpu_b.state.lock().unwrap().fail_completions = true;
        // Fails connection while Thread A is inside drain_ready_user_callbacks.
        let _ = conn_b.poll(0);
        let _ = release_tx.send(());
    });

    let _ = conn.poll(0);
    helper.join().unwrap();
    assert_eq!(
        *cb2_settled.lock().unwrap(),
        1,
        "settled callback must run exactly once without being stranded"
    );
}

fn assert_payload_order_outcome(
    owner_status: Result<wgpu::PollStatus, wgpu::PollError>,
    events: &[&'static str],
    fail_payload: bool,
) {
    if fail_payload {
        assert!(matches!(owner_status, Err(wgpu::PollError::CantWait)));
        assert_eq!(events, ["map_error", "work_done"]);
    } else {
        assert!(matches!(owner_status, Ok(wgpu::PollStatus::QueueEmpty)));
        assert_eq!(events, ["map_ok", "work_done"]);
    }
}

fn run_while_payload_paused<T, F>(
    gpu: &MockRuntimeGpu,
    device: &wgpu::Device,
    events: &Arc<Mutex<Vec<&'static str>>>,
    fail_payload: bool,
    action: F,
) -> (
    Result<wgpu::PollStatus, wgpu::PollError>,
    Vec<&'static str>,
    T,
)
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    gpu.state.lock().unwrap().fail_payload = fail_payload;
    let (pause, entered_rx, release_tx) = payload_pause_pair();
    *gpu.payload_pause.lock().unwrap() = Some(pause);

    let other_events = events.clone();
    let contender = std::thread::spawn(move || {
        let entered = entered_rx.recv_timeout(Duration::from_secs(10));
        let value = action();
        let observed = other_events.lock().unwrap().clone();
        let _ = release_tx.send(());
        (entered, observed, value)
    });

    let owner_status = device.poll(wgpu::PollType::Poll);
    let (entered, observed, value) = contender.join().unwrap();
    entered.expect("payload read entered");
    (owner_status, observed, value)
}

fn run_concurrent_poll_during_payload_read(fail_payload: bool) {
    let (gpu, _instance, _adapter, device, queue) = setup_mock(33);
    let buffer = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let events: Arc<Mutex<Vec<&'static str>>> = Arc::default();
    submit_map_and_work_done(&device, &queue, &buffer, &events);

    let device_other = device.clone();
    let (owner_status, observed, other_status) =
        run_while_payload_paused(&gpu, &device, &events, fail_payload, move || {
            device_other.poll(wgpu::PollType::Poll)
        });

    assert!(
        matches!(other_status, Ok(wgpu::PollStatus::Poll)),
        "competing poll must defer while owner is draining: {other_status:?}"
    );
    assert!(
        observed.is_empty(),
        "competing poll must not deliver work_done before map completes: {observed:?}"
    );
    assert_payload_order_outcome(owner_status, &events.lock().unwrap(), fail_payload);
}

#[test]
fn concurrent_poll_does_not_overtake_map_payload_read_on_success() {
    run_concurrent_poll_during_payload_read(false);
}

#[test]
fn concurrent_poll_does_not_overtake_map_payload_read_on_failure() {
    run_concurrent_poll_during_payload_read(true);
}

fn run_late_registration_during_payload_read(fail_payload: bool) {
    let (gpu, instance, _adapter, device, _queue) = setup_mock(34);
    let conn = instance
        .as_custom::<WaffleInstance>()
        .unwrap()
        .connection()
        .clone();
    let buffer = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
    let events: Arc<Mutex<Vec<&'static str>>> = Arc::default();

    let map_events = events.clone();
    buffer.slice(..).map_async(wgpu::MapMode::Read, move |res| {
        map_events
            .lock()
            .unwrap()
            .push(if res.is_ok() { "map_ok" } else { "map_error" });
    });

    // Flush a work-done token before its callback is registered so the poll collects both replies,
    // leaving the work-done reply in `ready_replies` when the second thread registers its callback.
    let wd_token = conn.alloc_token().unwrap();
    conn.write_command(op::QUEUE_ON_SUBMITTED_WORK_DONE, |w| {
        w.write_token(wd_token);
        w.write_handle(WireHandle::new(2, 1));
    })
    .unwrap();
    conn.flush().unwrap();

    let conn_other = conn.clone();
    let wd_events = events.clone();
    let (owner_status, observed, ()) =
        run_while_payload_paused(&gpu, &device, &events, fail_payload, move || {
            conn_other.register_token_callback(
                wd_token,
                Box::new(move |_| {
                    wd_events.lock().unwrap().push("work_done");
                }),
            );
        });

    assert!(
        observed.is_empty(),
        "late registration must defer to active drain instead of overtaking map: {observed:?}"
    );
    assert_payload_order_outcome(owner_status, &events.lock().unwrap(), fail_payload);
}

#[test]
fn late_registration_does_not_overtake_map_payload_read_on_success() {
    run_late_registration_during_payload_read(false);
}

#[test]
fn late_registration_does_not_overtake_map_payload_read_on_failure() {
    run_late_registration_during_payload_read(true);
}

#[test]
fn late_registration_on_closed_connection_respects_active_drain() {
    let (gpu, instance, _adapter, device, queue) = setup_mock(35);
    let conn = instance
        .as_custom::<WaffleInstance>()
        .unwrap()
        .connection()
        .clone();
    let events: Arc<Mutex<Vec<&'static str>>> = Arc::default();
    let (pause, entered_rx, release_tx) = payload_pause_pair();

    let token1 = conn.alloc_token().unwrap();
    let cb1_events = events.clone();
    conn.register_token_callback(
        token1,
        Box::new(move |_| {
            let _ = pause.entered.send(());
            let _ = pause.release.recv_timeout(Duration::from_secs(10));
            cb1_events.lock().unwrap().push("first");
        }),
    );
    conn.write_command(op::QUEUE_ON_SUBMITTED_WORK_DONE, |w| {
        w.write_token(token1);
        w.write_handle(WireHandle::new(2, 1));
    })
    .unwrap();

    let late_token = conn.alloc_token().unwrap();
    let conn_b = conn.clone();
    let gpu_b = gpu.clone();
    let events_b = events.clone();
    let contender = std::thread::spawn(move || {
        let entered = entered_rx.recv_timeout(Duration::from_secs(10));
        gpu_b.state.lock().unwrap().fail_completions = true;
        let _ = conn_b.poll(0);

        let q_events = events_b.clone();
        queue.on_submitted_work_done(move || {
            q_events.lock().unwrap().push("late_queue");
        });
        let reg_events = events_b.clone();
        conn_b.register_token_callback(
            late_token,
            Box::new(move |_| {
                reg_events.lock().unwrap().push("late_token");
            }),
        );
        let observed = events_b.lock().unwrap().clone();
        let _ = release_tx.send(());
        (entered, observed)
    });

    let _ = device.poll(wgpu::PollType::Poll);
    let (entered, observed) = contender.join().unwrap();

    entered.expect("first callback entered");
    assert!(
        observed.is_empty(),
        "closed-connection registrations must defer to active drain: {observed:?}"
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec!["first", "late_queue", "late_token"]
    );
}

#[test]
fn failed_work_done_flush_settles_map_before_work_done_in_order() {
    for round in 0..50 {
        let (gpu, _instance, _adapter, device, queue) = setup_mock(100 + round);
        gpu.state.lock().unwrap().fail_append_after_submit = true;
        let buffer = map_buffer(&device, wgpu::BufferUsages::MAP_READ, false);
        let events: Arc<Mutex<Vec<&'static str>>> = Arc::default();
        submit_map_and_work_done(&device, &queue, &buffer, &events);

        assert_eq!(*events.lock().unwrap(), vec!["map_error", "work_done"]);
        let _ = device.poll(wgpu::PollType::Poll);
        assert_eq!(*events.lock().unwrap(), vec!["map_error", "work_done"]);
    }
}
