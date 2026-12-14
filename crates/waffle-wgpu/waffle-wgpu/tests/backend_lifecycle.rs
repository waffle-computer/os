use core::ptr::NonNull;
use std::sync::{Arc, Mutex};

use raw_window_handle::{RawWindowHandle, WaylandWindowHandle};
use waffle_gpu_sys::{object_kind, op};
use waffle_wgpu::{WaffleInstance, WaylandRevokeReason, block_on, create_instance_with_ports};

// Each test file uses part of the shared mock.
#[allow(dead_code)]
mod support;

use support::{
    MockRuntimeGpu, MockWaylandFactory, fake_wayland_target, find_release_pos, make_mock_wayland,
};

#[test]
fn full_triangle_frame_credit_ticket_redeem_and_handle_release() {
    let gpu = MockRuntimeGpu::new();
    {
        let mut s = gpu.state.lock().unwrap();
        s.fail_first_acquire_with_timeout = true;
        s.inject_enobufs_once = true;
    }
    let (wl_surface, wl_factory) = make_mock_wayland(77, 3, false);

    {
        let instance = create_instance_with_ports(Arc::new(gpu.clone()), wl_factory.clone());
        let surface = unsafe { instance.create_surface_unsafe(fake_wayland_target()) }
            .expect("surface bound over Wayland");
        assert_eq!(*wl_factory.bind_count.lock().unwrap(), 1);

        let adapter = block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            compatible_surface: Some(&surface),
            ..Default::default()
        }))
        .expect("adapter");
        assert_eq!(adapter.get_info().name, "Waffle Mock GPU");
        assert!(adapter.features().contains(wgpu::Features::TIMESTAMP_QUERY));

        let (device, queue) = block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("triangle-dev"),
            ..Default::default()
        }))
        .expect("device");

        let config = surface
            .get_default_config(&adapter, 320, 240)
            .expect("default config");
        surface.configure(&device, &config);

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("tri"),
            source: wgpu::ShaderSource::Wgsl(
                "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> { return vec4<f32>(0.0, 0.0, 0.0, 1.0); } \
                 @fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0, 0.2, 0.1, 1.0); }"
                    .into(),
            ),
        });
        let targets = [Some(wgpu::ColorTargetState::from(config.format))];
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("tri-pipe"),
            layout: None,
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[],
            },
            primitive: wgpu::PrimitiveState {
                front_face: wgpu::FrontFace::Ccw,
                cull_mode: None,
                ..Default::default()
            },
            depth_stencil: None,
            multisample: wgpu::MultisampleState {
                count: 1,
                mask: !0,
                alpha_to_coverage_enabled: false,
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &targets,
            }),
            multiview_mask: None,
            cache: None,
        });

        // The first acquire times out; its frame credit lets the next one succeed.
        assert!(matches!(
            surface.get_current_texture(),
            wgpu::CurrentSurfaceTexture::Timeout
        ));
        let frame = match surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(tex) => tex,
            other => panic!("expected Success after frame credit, got {other:?}"),
        };
        let view = frame.texture.create_view(&Default::default());
        let mut encoder = device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("main-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLUE),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&pipeline);
            pass.draw(0..3, 0..1);
        }
        queue.submit(Some(encoder.finish()));
        queue.present(frame);

        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let err = block_on(scope.pop());
        assert!(matches!(err, Some(wgpu::Error::Validation { .. })));
    }

    let redeemed = wl_surface.redeemed.lock().unwrap().clone();
    assert_eq!(redeemed, vec![(1, 320, 240)]);
    assert!(wl_surface.abandoned.lock().unwrap().is_empty());

    let state = gpu.state.lock().unwrap();
    if let Ok(dump_path) = std::env::var("WAFFLE_DUMP_WIRE") {
        std::fs::write(&dump_path, &state.raw_stream).expect("write wire dump");
    }
    assert_eq!(state.opened, 1);
    assert_eq!(state.closed, 1);
    let released_textures: Vec<_> = state
        .released
        .iter()
        .filter(|(k, _)| *k == object_kind::TEXTURE)
        .collect();
    assert_eq!(released_textures.len(), 2);

    let encode_idx = state
        .commands
        .iter()
        .position(|(code, _)| *code == op::ENCODE)
        .expect("expected OP_ENCODE record");
    let submit_idx = state
        .commands
        .iter()
        .position(|(code, _)| *code == op::QUEUE_SUBMIT)
        .expect("expected OP_QUEUE_SUBMIT record");
    assert!(encode_idx < find_release_pos(&state.commands, object_kind::RENDER_PASS_ENCODER));
    assert!(submit_idx < find_release_pos(&state.commands, object_kind::COMMAND_BUFFER));
}

#[test]
fn redeem_failure_abandons_ticket_and_every_revocation_loses_the_surface() {
    let gpu = MockRuntimeGpu::new();
    let (wl_surface, wl_factory) = make_mock_wayland(9, 1, true);

    let instance = create_instance_with_ports(Arc::new(gpu), wl_factory);
    let surface = unsafe { instance.create_surface_unsafe(fake_wayland_target()) }.unwrap();
    let adapter = block_on(instance.request_adapter(&Default::default())).unwrap();
    let (device, queue) = block_on(adapter.request_device(&Default::default())).unwrap();
    let cfg = surface.get_default_config(&adapter, 64, 64).unwrap();
    surface.configure(&device, &cfg);

    let frame = match surface.get_current_texture() {
        wgpu::CurrentSurfaceTexture::Success(tex) => tex,
        other => panic!("expected Success, got {other:?}"),
    };
    queue.present(frame);
    assert_eq!(*wl_surface.abandoned.lock().unwrap(), vec![1]);

    *wl_surface.revoked.lock().unwrap() = Some(WaylandRevokeReason::Resized);
    let resized = surface.get_current_texture();
    assert!(matches!(resized, wgpu::CurrentSurfaceTexture::Lost));

    *wl_surface.revoked.lock().unwrap() = Some(WaylandRevokeReason::GrantRevoked);
    let lost = surface.get_current_texture();
    assert!(matches!(lost, wgpu::CurrentSurfaceTexture::Lost));
    assert_eq!(
        WaylandRevokeReason::from_wire(0),
        WaylandRevokeReason::SurfaceLost
    );
    assert_eq!(
        WaylandRevokeReason::from_wire(1),
        WaylandRevokeReason::GrantRevoked
    );
    assert_eq!(
        WaylandRevokeReason::from_wire(2),
        WaylandRevokeReason::Resized
    );
    assert_eq!(
        WaylandRevokeReason::from_wire(99),
        WaylandRevokeReason::SurfaceLost
    );
}

#[test]
fn rejects_non_wayland_surface_target() {
    let gpu = MockRuntimeGpu::new();
    let (_wl_surface, wl_factory) = make_mock_wayland(1, 1, false);
    let inst = WaffleInstance::with_ports(Arc::new(gpu), wl_factory);
    let res = unsafe {
        inst.create_surface_checked(wgpu::SurfaceTargetUnsafe::RawHandle {
            raw_display_handle: None,
            raw_window_handle: RawWindowHandle::Wayland(WaylandWindowHandle::new(
                NonNull::dangling(),
            )),
        })
    };
    assert!(res.is_err());
}

#[test]
fn opens_the_gpu_connection_before_binding_a_wayland_surface() {
    // The compositor binds only for a process whose runtime_gpu connection is open.
    let gpu = MockRuntimeGpu::new();
    let (wl_surface, _) = make_mock_wayland(4, 1, false);
    let factory = Arc::new(MockWaylandFactory {
        bound_surface: wl_surface,
        bind_count: Mutex::new(0),
        gpu: Some(gpu.state.clone()),
        opened_at_bind: Mutex::new(Vec::new()),
    });
    let instance = create_instance_with_ports(Arc::new(gpu), factory.clone());
    let surface = unsafe { instance.create_surface_unsafe(fake_wayland_target()) };
    assert!(surface.is_ok());
    assert_eq!(*factory.opened_at_bind.lock().unwrap(), vec![1]);
}
