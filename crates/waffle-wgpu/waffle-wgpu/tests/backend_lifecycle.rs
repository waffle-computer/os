use core::ffi::c_void;
use core::ptr::NonNull;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use raw_window_handle::{
    RawDisplayHandle, RawWindowHandle, WaylandDisplayHandle, WaylandWindowHandle,
};
use waffle_gpu_sys::{
    COMPLETION_HEADER_SIZE, RuntimeGpuTransport, TransportError, WireHandle, WireReader,
    WireWriter, enums, errno, object_kind, op, reply,
};
use waffle_wgpu::{
    WaffleInstance, WaylandBindingInfo, WaylandBridgeError, WaylandBridgeFactory,
    WaylandSurfaceBridge, block_on, create_instance_with_ports,
};

fn completion_record(
    kind: u16,
    token: u32,
    status: i32,
    body_fn: impl FnOnce(&mut WireWriter),
) -> Vec<u8> {
    let mut body = WireWriter::new();
    body_fn(&mut body);
    body.align(8);
    let total = (COMPLETION_HEADER_SIZE + body.len()) as u32;
    let mut out = Vec::with_capacity(total as usize);
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&total.to_le_bytes());
    out.extend_from_slice(&token.to_le_bytes());
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(body.as_bytes());
    out
}

#[derive(Debug, Default)]
struct MockGpuState {
    opened: u32,
    closed: u32,
    raw_stream: Vec<u8>,
    commands: Vec<(u16, Vec<u8>)>,
    released: Vec<(u32, WireHandle)>,
    pending_completions: VecDeque<Vec<u8>>,
    payloads: HashMap<[u8; 8], Vec<u8>>,
    next_payload_id: u32,
    next_ticket: u32,
    fail_first_acquire_with_timeout: bool,
    inject_enobufs_once: bool,
}

#[derive(Debug, Clone)]
struct MockRuntimeGpu {
    state: Arc<Mutex<MockGpuState>>,
}

impl MockRuntimeGpu {
    fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(MockGpuState {
                next_payload_id: 1,
                next_ticket: 1,
                ..Default::default()
            })),
        }
    }

    fn enqueue_query_reply(state: &mut MockGpuState, opcode: u16, token: u32, data: Vec<u8>) {
        let (ph, len) = Self::enqueue_payload(state, data);
        state.pending_completions.push_back(completion_record(
            reply::QUERY_RESULT,
            token,
            0,
            |w| {
                w.write_u32(opcode as u32);
                w.write_handle(ph);
                w.write_u32(len);
            },
        ));
    }

    fn enqueue_payload(state: &mut MockGpuState, data: Vec<u8>) -> (WireHandle, u32) {
        let id = state.next_payload_id;
        state.next_payload_id += 1;
        let handle = WireHandle::new(id, 1);
        let len = data.len() as u32;
        state.payloads.insert(handle.to_le_bytes(), data);
        (handle, len)
    }

    fn process_command(state: &mut MockGpuState, opcode: u16, body: &[u8]) {
        let mut r = WireReader::new(body);
        match opcode {
            op::INSTANCE_REQUEST_ADAPTER => {
                let adapter = r.read_handle(false).unwrap();
                let token = r.read_u32().unwrap();
                let _zero = r.read_u32().unwrap();
                state
                    .pending_completions
                    .push_back(completion_record(reply::ADAPTER, token, 0, |w| {
                        w.write_u32(enums::REQUEST_ADAPTER_STATUS_SUCCESS);
                        w.write_handle(adapter);
                        w.write_string("");
                    }));
            }
            op::ADAPTER_REQUEST_DEVICE => {
                let device = r.read_handle(false).unwrap();
                let token = r.read_u32().unwrap();
                let _zero = r.read_u32().unwrap();
                state
                    .pending_completions
                    .push_back(completion_record(reply::DEVICE, token, 0, |w| {
                        w.write_u32(enums::REQUEST_DEVICE_STATUS_SUCCESS);
                        w.write_handle(device);
                        w.write_string("");
                    }));
            }
            op::ADAPTER_GET_INFO => {
                let token = r.read_u32().unwrap();
                let mut p = WireWriter::new();
                p.write_u32(enums::STATUS_SUCCESS);
                p.write_empty_chain();
                p.write_string("waffle");
                p.write_string("wasm32");
                p.write_string("Waffle Mock GPU");
                p.write_string("Mock WebGPU");
                p.write_u32(enums::BACKEND_TYPE_WEBGPU);
                p.write_u32(enums::ADAPTER_TYPE_INTEGRATED_GPU);
                p.write_u32(0x1234);
                p.write_u32(0x5678);
                p.write_u32(4);
                p.write_u32(64);
                Self::enqueue_query_reply(state, op::ADAPTER_GET_INFO, token, p.take());
            }
            op::ADAPTER_GET_FEATURES | op::DEVICE_GET_FEATURES => {
                let token = r.read_u32().unwrap();
                let mut p = WireWriter::new();
                p.write_u32(1);
                p.write_u32(enums::FEATURE_NAME_TIMESTAMP_QUERY);
                Self::enqueue_query_reply(state, opcode, token, p.take());
            }
            op::ADAPTER_GET_LIMITS | op::DEVICE_GET_LIMITS => {
                let token = r.read_u32().unwrap();
                let mut p = WireWriter::new();
                p.write_u32(enums::STATUS_SUCCESS);
                waffle_wgpu::convert::write_limits(&mut p, &wgpu::Limits::downlevel_webgl2_defaults());
                Self::enqueue_query_reply(state, opcode, token, p.take());
            }
            op::SURFACE_GET_CURRENT_TEXTURE => {
                let tex = r.read_handle(false).unwrap();
                let token = r.read_u32().unwrap();
                let _zero = r.read_u32().unwrap();
                let surface = r.read_handle(false).unwrap();
                if state.fail_first_acquire_with_timeout {
                    state.fail_first_acquire_with_timeout = false;
                    state.pending_completions.push_back(completion_record(
                        reply::SURFACE_TEXTURE,
                        token,
                        0,
                        |w| {
                            w.write_handle(tex);
                            w.write_u32(enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_TIMEOUT);
                        },
                    ));
                    state.pending_completions.push_back(completion_record(
                        reply::FRAME_CREDIT,
                        0,
                        0,
                        |w| w.write_handle(surface),
                    ));
                } else {
                    state.pending_completions.push_back(completion_record(
                        reply::SURFACE_TEXTURE,
                        token,
                        0,
                        |w| {
                            w.write_handle(tex);
                            w.write_u32(enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_SUCCESS_OPTIMAL);
                        },
                    ));
                }
            }
            op::SURFACE_PRESENT => {
                let token = r.read_u32().unwrap();
                let ticket = state.next_ticket;
                state.next_ticket += 1;
                state.pending_completions.push_back(completion_record(
                    reply::PRESENT,
                    token,
                    0,
                    |w| {
                        w.write_u32(enums::STATUS_SUCCESS);
                        w.write_u32(ticket);
                    },
                ));
            }
            op::DEVICE_POP_ERROR_SCOPE => {
                let token = r.read_u32().unwrap();
                state.pending_completions.push_back(completion_record(
                    reply::ERROR_SCOPE,
                    token,
                    0,
                    |w| {
                        w.write_u32(enums::POP_ERROR_SCOPE_STATUS_SUCCESS);
                        w.write_u32(enums::ERROR_TYPE_VALIDATION);
                        w.write_string("simulated validation error");
                    },
                ));
            }
            op::RELEASE => {
                let kind = r.read_u32().unwrap();
                let handle = r.read_handle(false).unwrap();
                state.released.push((kind, handle));
            }
            _ => {}
        }
    }
}

impl RuntimeGpuTransport for MockRuntimeGpu {
    fn open(&self, flags: u32) -> Result<u32, TransportError> {
        assert_eq!(flags, 0);
        let mut s = self.state.lock().unwrap();
        s.opened += 1;
        Ok(s.opened)
    }

    fn append(&self, _conn_id: u32, mut bytes: &[u8]) -> Result<(), TransportError> {
        let mut s = self.state.lock().unwrap();
        s.raw_stream.extend_from_slice(bytes);
        while !bytes.is_empty() {
            let opcode = u16::from_le_bytes(bytes[0..2].try_into().unwrap());
            let flags = u16::from_le_bytes(bytes[2..4].try_into().unwrap());
            let len = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
            assert_eq!(flags, 0);
            assert_eq!(len % 8, 0);
            let body = &bytes[8..len];
            s.commands.push((opcode, body.to_vec()));
            Self::process_command(&mut s, opcode, body);
            bytes = &bytes[len..];
        }
        Ok(())
    }

    fn completions(
        &self,
        _conn_id: u32,
        out: &mut [u8],
        _timeout_ns: i64,
    ) -> Result<usize, TransportError> {
        let mut s = self.state.lock().unwrap();
        if s.inject_enobufs_once {
            s.inject_enobufs_once = false;
            return Err(TransportError::new(errno::ENOBUFS));
        }
        let mut written = 0;
        while let Some(front) = s.pending_completions.front() {
            if written + front.len() > out.len() {
                if written == 0 {
                    return Err(TransportError::new(errno::ENOBUFS));
                }
                break;
            }
            let rec = s.pending_completions.pop_front().unwrap();
            out[written..written + rec.len()].copy_from_slice(&rec);
            written += rec.len();
        }
        Ok(written)
    }

    fn payload(
        &self,
        _conn_id: u32,
        handle_bytes: &[u8; 8],
        out: &mut [u8],
    ) -> Result<(), TransportError> {
        let mut s = self.state.lock().unwrap();
        let data = s
            .payloads
            .remove(handle_bytes)
            .ok_or(TransportError::new(errno::EBADF))?;
        if out.len() < data.len() {
            return Err(TransportError::new(errno::ENOBUFS));
        }
        out[..data.len()].copy_from_slice(&data);
        Ok(())
    }

    fn close(&self, _conn_id: u32) -> Result<(), TransportError> {
        self.state.lock().unwrap().closed += 1;
        Ok(())
    }
}

#[derive(Debug)]
struct MockWaylandSurface {
    binding: WaylandBindingInfo,
    redeemed: Mutex<Vec<(u32, u32, u32)>>,
    abandoned: Mutex<Vec<u32>>,
    fail_redeem: AtomicBool,
    revoked: AtomicBool,
}

impl WaylandSurfaceBridge for MockWaylandSurface {
    fn binding_info(&self) -> WaylandBindingInfo {
        self.binding
    }

    fn redeem_and_commit(
        &self,
        ticket: u32,
        width: u32,
        height: u32,
    ) -> Result<(), WaylandBridgeError> {
        if self.fail_redeem.load(Ordering::Relaxed) {
            return Err(WaylandBridgeError::new("simulated redeem failure"));
        }
        self.redeemed.lock().unwrap().push((ticket, width, height));
        Ok(())
    }

    fn abandon_ticket(&self, ticket: u32) -> Result<(), WaylandBridgeError> {
        self.abandoned.lock().unwrap().push(ticket);
        Ok(())
    }

    fn poll_private_queue(&self) {}

    fn is_revoked(&self) -> bool {
        self.revoked.load(Ordering::Relaxed)
    }
}

#[derive(Debug)]
struct MockWaylandFactory {
    bound_surface: Arc<MockWaylandSurface>,
    bind_count: Mutex<u32>,
}

impl WaylandBridgeFactory for MockWaylandFactory {
    unsafe fn bind_surface(
        &self,
        _display: *mut c_void,
        _surface: *mut c_void,
    ) -> Result<Arc<dyn WaylandSurfaceBridge>, WaylandBridgeError> {
        *self.bind_count.lock().unwrap() += 1;
        Ok(self.bound_surface.clone())
    }
}

fn fake_wayland_target() -> wgpu::SurfaceTargetUnsafe {
    let display = WaylandDisplayHandle::new(NonNull::dangling());
    let window = WaylandWindowHandle::new(NonNull::dangling());
    wgpu::SurfaceTargetUnsafe::RawHandle {
        raw_display_handle: Some(RawDisplayHandle::Wayland(display)),
        raw_window_handle: RawWindowHandle::Wayland(window),
    }
}

fn make_mock_wayland(
    binding_id: u32,
    resize_generation: u32,
    fail_redeem: bool,
) -> (Arc<MockWaylandSurface>, Arc<MockWaylandFactory>) {
    let surface = Arc::new(MockWaylandSurface {
        binding: WaylandBindingInfo {
            binding_id,
            resize_generation,
        },
        redeemed: Mutex::new(Vec::new()),
        abandoned: Mutex::new(Vec::new()),
        fail_redeem: AtomicBool::new(fail_redeem),
        revoked: AtomicBool::new(false),
    });
    let factory = Arc::new(MockWaylandFactory {
        bound_surface: surface.clone(),
        bind_count: Mutex::new(0),
    });
    (surface, factory)
}

fn find_release_pos(commands: &[(u16, Vec<u8>)], kind: u32) -> usize {
    commands
        .iter()
        .position(|(code, body)| {
            *code == op::RELEASE && u32::from_le_bytes(body[0..4].try_into().unwrap()) == kind
        })
        .expect("expected release record")
}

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

        let frame = match surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(tex) => tex,
            other => panic!("expected Success after frame-credit retry, got {other:?}"),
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
fn redeem_failure_abandons_ticket_and_revoked_surface_reports_lost() {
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

    wl_surface.revoked.store(true, Ordering::Relaxed);
    let err = surface.get_current_texture();
    assert!(matches!(err, wgpu::CurrentSurfaceTexture::Lost));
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
