//! A scripted `runtime_gpu` transport and Wayland bridge for backend tests.

use core::ffi::c_void;
use core::ptr::NonNull;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use raw_window_handle::{
    RawDisplayHandle, RawWindowHandle, WaylandDisplayHandle, WaylandWindowHandle,
};
use waffle_gpu_sys::{
    RuntimeGpuTransport, TransportError, WireHandle, WireReader, WireWriter, encode_completion,
    enums, errno, op, payload_arena, reply,
};
use waffle_wgpu::{
    WaylandBindingInfo, WaylandBridgeError, WaylandBridgeFactory, WaylandRevokeReason,
    WaylandSurfaceBridge, block_on,
};

/// Payload slots the runtime publishes per connection.
pub const PAYLOAD_SLOTS: usize = 64;

const HANDLE_BYTES: usize = 8;
const RELEASED_HANDLE_OFFSET: usize = 4;

#[derive(Debug, Default)]
pub struct MockGpuState {
    pub opened: u32,
    pub closed: u32,
    pub raw_stream: Vec<u8>,
    pub commands: Vec<(u16, Vec<u8>)>,
    pub released: Vec<(u32, WireHandle)>,
    pub pending_completions: VecDeque<Vec<u8>>,
    pub payloads: HashMap<[u8; 8], Vec<u8>>,
    /// What single buffers contain. Maps of all others return `0xAB` bytes.
    pub contents: HashMap<[u8; HANDLE_BYTES], Vec<u8>>,
    /// The next map that starts at this offset fails.
    pub fail_map_at: Option<usize>,
    /// Runtimes up to 0.0.212 give an empty result a handle and a slot, newer ones neither.
    pub empty_results_take_slots: bool,
    /// Buffers the browser has mapped. It refuses to map them again before an unmap.
    pub mapped: HashSet<[u8; HANDLE_BYTES]>,
    pub next_payload_id: u32,
    pub next_ticket: u32,
    pub fail_first_acquire_with_timeout: bool,
    pub inject_enobufs_once: bool,
    /// The first surface to acquire times out, with no frame credit until the test grants one.
    pub withhold_first_surface: bool,
    pub withheld: HashSet<WireHandle>,
    /// Surfaces seen by `surface.get_current_texture`, in acquire order.
    pub acquires: Vec<WireHandle>,
    /// Work-done replies wait here until the test releases them.
    pub hold_work_done: bool,
    pub held_work_done: VecDeque<Vec<u8>>,
    /// Overrides the `QUEUE_WORK_RESULT` body status when set.
    pub work_done_status: Option<u32>,
    pub fail_present: bool,
    pub fail_append: bool,
    pub fail_append_after_submit: bool,
    pub fail_completions: bool,
    pub fail_payload: bool,
    /// When set, the next `SURFACE_GET_CURRENT_TEXTURE` enqueues a token-zero `PRESENT_FAILED`
    /// right before its `SURFACE_TEXTURE(SUCCESS_OPTIMAL)` reply in the same completion batch.
    pub prepend_present_failed_on_next_acquire: bool,
    /// Ranges of each `buffer-unmap-writes` record.
    pub unmap_writes: Vec<Vec<(u64, Vec<u8>)>>,
}

/// Disconnect-aware rendezvous that pauses `MockRuntimeGpu::payload` before it locks mock state.
#[derive(Debug)]
pub struct PayloadPause {
    pub entered: std::sync::mpsc::Sender<()>,
    pub release: std::sync::mpsc::Receiver<()>,
}

/// Pair of channels coordinating a paused `payload` call without hanging if either thread panics.
pub fn payload_pause_pair() -> (
    PayloadPause,
    std::sync::mpsc::Receiver<()>,
    std::sync::mpsc::Sender<()>,
) {
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    (
        PayloadPause {
            entered: entered_tx,
            release: release_rx,
        },
        entered_rx,
        release_tx,
    )
}

#[derive(Debug, Clone)]
pub struct MockRuntimeGpu {
    pub state: Arc<Mutex<MockGpuState>>,
    pub payload_pause: Arc<Mutex<Option<PayloadPause>>>,
}

impl MockRuntimeGpu {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(MockGpuState {
                next_payload_id: 1,
                next_ticket: 1,
                ..Default::default()
            })),
            payload_pause: Arc::default(),
        }
    }

    fn enqueue_query_reply(state: &mut MockGpuState, opcode: u16, token: u32, data: Vec<u8>) {
        let (ph, len) = Self::enqueue_payload(state, data);
        state.pending_completions.push_back(encode_completion(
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

    /// Ends the timeout of a withheld surface and sends its frame credit.
    pub fn grant_credit(&self, surface: WireHandle) {
        let mut s = self.state.lock().unwrap();
        s.withheld.remove(&surface);
        s.pending_completions
            .push_back(encode_completion(reply::FRAME_CREDIT, 0, 0, |w| {
                w.write_handle(surface)
            }));
    }

    /// Enqueues an asynchronous token-zero `PRESENT_FAILED` completion for `surface`.
    pub fn inject_present_failed(&self, surface: WireHandle, message: &str) {
        self.state
            .lock()
            .unwrap()
            .pending_completions
            .push_back(encode_completion(reply::PRESENT_FAILED, 0, 0, |w| {
                w.write_handle(surface);
                w.write_string(message);
            }));
    }

    /// Delivers the oldest held work-done reply.
    pub fn release_work_done(&self) {
        let mut s = self.state.lock().unwrap();
        let record = s.held_work_done.pop_front().expect("held work-done reply");
        s.pending_completions.push_back(record);
    }

    fn enqueue_surface_texture(state: &mut MockGpuState, token: u32, tex: WireHandle, status: u32) {
        state.pending_completions.push_back(encode_completion(
            reply::SURFACE_TEXTURE,
            token,
            0,
            |w| {
                w.write_handle(tex);
                w.write_u32(status);
            },
        ));
    }

    fn enqueue_surface_acquire(
        state: &mut MockGpuState,
        surface: WireHandle,
        tex: WireHandle,
        token: u32,
    ) {
        state.acquires.push(surface);
        if state.withhold_first_surface {
            state.withhold_first_surface = false;
            state.withheld.insert(surface);
        }
        if state.withheld.contains(&surface) {
            Self::enqueue_surface_texture(
                state,
                token,
                tex,
                enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_TIMEOUT,
            );
            return;
        }
        if state.fail_first_acquire_with_timeout {
            state.fail_first_acquire_with_timeout = false;
            Self::enqueue_surface_texture(
                state,
                token,
                tex,
                enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_TIMEOUT,
            );
            state.pending_completions.push_back(encode_completion(
                reply::FRAME_CREDIT,
                0,
                0,
                |w| w.write_handle(surface),
            ));
            return;
        }
        if state.prepend_present_failed_on_next_acquire {
            state.prepend_present_failed_on_next_acquire = false;
            state.pending_completions.push_back(encode_completion(
                reply::PRESENT_FAILED,
                0,
                0,
                |w| {
                    w.write_handle(surface);
                    w.write_string("batched present failure");
                },
            ));
        }
        Self::enqueue_surface_texture(
            state,
            token,
            tex,
            enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_SUCCESS_OPTIMAL,
        );
    }

    fn enqueue_payload(state: &mut MockGpuState, data: Vec<u8>) -> (WireHandle, u32) {
        if data.is_empty() && !state.empty_results_take_slots {
            return (WireHandle::NULL, 0);
        }
        assert!(
            state.payloads.len() < PAYLOAD_SLOTS,
            "every payload slot is occupied"
        );
        let waiting: usize = state.payloads.values().map(Vec::len).sum();
        assert!(
            waiting + data.len() <= payload_arena::DATABYTES,
            "the payload arena is full"
        );
        let id = state.next_payload_id;
        state.next_payload_id += 1;
        let handle = WireHandle::new(id, 1);
        let len = data.len() as u32;
        state.payloads.insert(handle.to_le_bytes(), data);
        (handle, len)
    }

    fn enqueue_map_result(
        state: &mut MockGpuState,
        token: u32,
        status: u32,
        (payload, length): (WireHandle, u32),
    ) {
        state
            .pending_completions
            .push_back(encode_completion(reply::MAP_RESULT, token, 0, |w| {
                w.write_u32(status);
                w.write_string("");
                w.write_handle(payload);
                w.write_u32(length);
            }));
    }

    fn process_command(state: &mut MockGpuState, opcode: u16, body: &[u8]) {
        let mut r = WireReader::new(body);
        let unmapped = match opcode {
            op::BUFFER_UNMAP | op::BUFFER_UNMAP_WRITES | op::BUFFER_DESTROY => Some(0),
            op::RELEASE => Some(RELEASED_HANDLE_OFFSET),
            _ => None,
        };
        if let Some(at) = unmapped {
            state.mapped.remove(&body[at..at + HANDLE_BYTES]);
        }
        match opcode {
            op::INSTANCE_REQUEST_ADAPTER => {
                let adapter = r.read_handle(false).unwrap();
                let token = r.read_u32().unwrap();
                let _zero = r.read_u32().unwrap();
                state.pending_completions.push_back(encode_completion(
                    reply::ADAPTER,
                    token,
                    0,
                    |w| {
                        w.write_u32(enums::REQUEST_ADAPTER_STATUS_SUCCESS);
                        w.write_handle(adapter);
                        w.write_string("");
                    },
                ));
            }
            op::ADAPTER_REQUEST_DEVICE => {
                let device = r.read_handle(false).unwrap();
                let token = r.read_u32().unwrap();
                let _zero = r.read_u32().unwrap();
                state.pending_completions.push_back(encode_completion(
                    reply::DEVICE,
                    token,
                    0,
                    |w| {
                        w.write_u32(enums::REQUEST_DEVICE_STATUS_SUCCESS);
                        w.write_handle(device);
                        w.write_string("");
                    },
                ));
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
                waffle_wgpu::convert::write_limits(
                    &mut p,
                    &wgpu::Limits::downlevel_webgl2_defaults(),
                );
                Self::enqueue_query_reply(state, opcode, token, p.take());
            }
            op::SURFACE_GET_CURRENT_TEXTURE => {
                let tex = r.read_handle(false).unwrap();
                let token = r.read_u32().unwrap();
                let _zero = r.read_u32().unwrap();
                let surface = r.read_handle(false).unwrap();
                Self::enqueue_surface_acquire(state, surface, tex, token);
            }
            op::SURFACE_PRESENT => {
                let token = r.read_u32().unwrap();
                let (status, ticket) = if state.fail_present {
                    (enums::STATUS_ERROR, 0)
                } else {
                    state.next_ticket += 1;
                    (enums::STATUS_SUCCESS, state.next_ticket - 1)
                };
                state.pending_completions.push_back(encode_completion(
                    reply::PRESENT,
                    token,
                    0,
                    |w| {
                        w.write_u32(status);
                        w.write_u32(ticket);
                    },
                ));
            }
            op::BUFFER_MAP_ASYNC => {
                let token = r.read_u32().unwrap();
                let _zero = r.read_u32().unwrap();
                let buffer = r.read_handle(false).unwrap();
                let _mode = r.read_u64().unwrap();
                let offset = r.read_u64().unwrap() as usize;
                let size = r.read_u64().unwrap() as usize;
                if state.fail_map_at.take_if(|at| *at == offset).is_some() {
                    Self::enqueue_map_result(
                        state,
                        token,
                        enums::MAP_ASYNC_STATUS_ERROR,
                        (WireHandle::NULL, 0),
                    );
                    return;
                }
                let buffer = buffer.to_le_bytes();
                assert!(state.mapped.insert(buffer), "the buffer is already mapped");
                let contents = state.contents.get(&buffer);
                let data = match contents.and_then(|bytes| bytes.get(offset..offset + size)) {
                    Some(bytes) => bytes.to_vec(),
                    None => vec![0xAB; size],
                };
                let payload = Self::enqueue_payload(state, data);
                let status = enums::MAP_ASYNC_STATUS_SUCCESS;
                Self::enqueue_map_result(state, token, status, payload);
            }
            op::BUFFER_UNMAP_WRITES => {
                let _buffer = r.read_handle(false).unwrap();
                let count = r.read_u32().unwrap();
                let ranges = (0..count)
                    .map(|_| {
                        let offset = r.read_u64().unwrap();
                        let len = r.read_u32().unwrap() as usize;
                        (offset, r.take(len).unwrap().to_vec())
                    })
                    .collect();
                state.unmap_writes.push(ranges);
            }
            op::QUEUE_SUBMIT => {
                if state.fail_append_after_submit {
                    state.fail_append = true;
                }
            }
            op::QUEUE_ON_SUBMITTED_WORK_DONE => {
                let token = r.read_u32().unwrap();
                let status = state
                    .work_done_status
                    .unwrap_or(enums::QUEUE_WORK_DONE_STATUS_SUCCESS);
                let record = encode_completion(reply::QUEUE_WORK_RESULT, token, 0, |w| {
                    w.write_u32(status);
                    w.write_string("");
                });
                if state.hold_work_done {
                    state.held_work_done.push_back(record);
                } else {
                    state.pending_completions.push_back(record);
                }
            }
            op::DEVICE_POP_ERROR_SCOPE => {
                let token = r.read_u32().unwrap();
                state.pending_completions.push_back(encode_completion(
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
        if s.fail_append {
            return Err(TransportError::new(errno::EPIPE));
        }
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
        timeout_ns: i64,
    ) -> Result<usize, TransportError> {
        let mut s = self.state.lock().unwrap();
        if s.fail_completions {
            return Err(TransportError::new(errno::EPIPE));
        }
        // Nothing would ever arrive, so the real runtime would block forever here.
        assert!(
            timeout_ns >= 0 || !s.pending_completions.is_empty(),
            "indefinite completion wait with nothing outstanding"
        );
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
        if let Some(pause) = self.payload_pause.lock().unwrap().take() {
            let _ = pause.entered.send(());
            let _ = pause
                .release
                .recv_timeout(std::time::Duration::from_secs(10));
        }
        let mut s = self.state.lock().unwrap();
        if s.fail_payload {
            return Err(TransportError::new(errno::EPIPE));
        }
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
pub struct MockWaylandSurface {
    pub binding: WaylandBindingInfo,
    pub redeemed: Mutex<Vec<(u32, u32, u32)>>,
    pub abandoned: Mutex<Vec<u32>>,
    pub fail_redeem: AtomicBool,
    pub revoked: Mutex<Option<WaylandRevokeReason>>,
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

    fn revoke_reason(&self) -> Option<WaylandRevokeReason> {
        *self.revoked.lock().unwrap()
    }
}

#[derive(Debug)]
pub struct MockWaylandFactory {
    pub bound_surface: Arc<MockWaylandSurface>,
    pub bind_count: Mutex<u32>,
    /// When set, records how many GPU connections were open at each bind.
    pub gpu: Option<Arc<Mutex<MockGpuState>>>,
    pub opened_at_bind: Mutex<Vec<u32>>,
}

impl WaylandBridgeFactory for MockWaylandFactory {
    unsafe fn bind_surface(
        &self,
        _display: *mut c_void,
        _surface: *mut c_void,
    ) -> Result<Arc<dyn WaylandSurfaceBridge>, WaylandBridgeError> {
        *self.bind_count.lock().unwrap() += 1;
        if let Some(gpu) = &self.gpu {
            let opened = gpu.lock().unwrap().opened;
            self.opened_at_bind.lock().unwrap().push(opened);
        }
        Ok(self.bound_surface.clone())
    }
}

pub fn fake_wayland_target() -> wgpu::SurfaceTargetUnsafe {
    let display = WaylandDisplayHandle::new(NonNull::dangling());
    let window = WaylandWindowHandle::new(NonNull::dangling());
    wgpu::SurfaceTargetUnsafe::RawHandle {
        raw_display_handle: Some(RawDisplayHandle::Wayland(display)),
        raw_window_handle: RawWindowHandle::Wayland(window),
    }
}

pub fn make_mock_wayland(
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
        revoked: Mutex::new(None),
    });
    let factory = Arc::new(MockWaylandFactory {
        bound_surface: surface.clone(),
        bind_count: Mutex::new(0),
        gpu: None,
        opened_at_bind: Mutex::new(Vec::new()),
    });
    (surface, factory)
}

pub fn find_release_pos(commands: &[(u16, Vec<u8>)], kind: u32) -> usize {
    commands
        .iter()
        .position(|(code, body)| {
            *code == op::RELEASE && u32::from_le_bytes(body[0..4].try_into().unwrap()) == kind
        })
        .expect("expected release record")
}

/// Position of the first record with `opcode`.
pub fn find_command_pos(commands: &[(u16, Vec<u8>)], opcode: u16) -> Option<usize> {
    commands.iter().position(|(code, _)| *code == opcode)
}

/// Requests an adapter and device from a mock instance.
pub fn mock_device(instance: &wgpu::Instance) -> (wgpu::Adapter, wgpu::Device, wgpu::Queue) {
    let adapter = block_on(instance.request_adapter(&Default::default())).expect("adapter");
    let (device, queue) = block_on(adapter.request_device(&Default::default())).expect("device");
    (adapter, device, queue)
}
