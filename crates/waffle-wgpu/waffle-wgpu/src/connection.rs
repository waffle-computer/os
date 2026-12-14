//! Connection state, generational handle allocator, command batching, and completion pump.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use waffle_gpu_sys::{
    CompletionBody, CompletionRecord, MAX_HANDLES, RuntimeGpuTransport, TransportError,
    WaffleRuntimeGpu, WireError, WireHandle, WireWriter, decode_completions, op,
};

const AUTO_FLUSH_THRESHOLD_BYTES: usize = 1024 * 1024;
const INITIAL_COMPLETION_BUF_BYTES: usize = 16 * 1024;
const MAX_COMPLETION_BUF_BYTES: usize = 1024 * 1024;

#[derive(Debug)]
pub enum ConnectionError {
    Transport(TransportError),
    Wire(WireError),
    Closed(u32),
    HandleTableExhausted,
    TokenExhausted,
    UnexpectedCompletion,
}

impl std::fmt::Display for ConnectionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "waffle-wgpu connection error: {self:?}")
    }
}

impl std::error::Error for ConnectionError {}

impl From<TransportError> for ConnectionError {
    fn from(value: TransportError) -> Self {
        Self::Transport(value)
    }
}

impl From<WireError> for ConnectionError {
    fn from(value: WireError) -> Self {
        Self::Wire(value)
    }
}

// wgpu requires `Send` callbacks only where its handles are `Send`. On Wasm its callbacks carry no
// `Send` bound, so these aliases follow the same split and accept both kinds.

/// Asynchronous callback invoked when a token completion arrives during polling. It receives
/// `None` when the reply can no longer arrive: the connection closed or was dropped, or the
/// caller cancelled the token.
#[cfg(not(target_family = "wasm"))]
pub type TokenCallback = Box<dyn FnOnce(Option<CompletionRecord>) + Send + 'static>;
/// Asynchronous callback invoked when a token completion arrives during polling. It receives
/// `None` when the reply can no longer arrive: the connection closed or was dropped, or the
/// caller cancelled the token.
#[cfg(target_family = "wasm")]
pub type TokenCallback = Box<dyn FnOnce(Option<CompletionRecord>) + 'static>;

/// Callback invoked for device-scoped uncaptured errors (`reply::UNCAPTURED_ERROR`).
pub type UncapturedErrorCallback = Arc<dyn Fn(u32, String) + Send + Sync + 'static>;

/// Callback invoked for device loss (`reply::DEVICE_LOST`).
#[cfg(not(target_family = "wasm"))]
pub type DeviceLostCallback = Box<dyn FnOnce(u32, String) + Send + 'static>;
/// Callback invoked for device loss (`reply::DEVICE_LOST`).
#[cfg(target_family = "wasm")]
pub type DeviceLostCallback = Box<dyn FnOnce(u32, String) + 'static>;

struct HandleSlot {
    generation: u32,
    in_use: bool,
}

struct ConnectionInner {
    conn_id: Option<u32>,
    closed_reason: Option<u32>,
    slots: Vec<HandleSlot>,
    free_ids: VecDeque<u32>,
    next_id: u32,
    next_token: u32,
    pending_commands: WireWriter,
    completion_buf: Vec<u8>,
    ready_replies: HashMap<u32, CompletionRecord>,
    token_callbacks: HashMap<u32, TokenCallback>,
    cancelled_callbacks: HashMap<u32, TokenCallback>,
    frame_credits: HashMap<WireHandle, u32>,
    lost_surfaces: HashMap<WireHandle, bool>,
    present_failures: VecDeque<(WireHandle, String)>,
    uncaptured_handlers: HashMap<WireHandle, UncapturedErrorCallback>,
    device_lost_handlers: HashMap<WireHandle, DeviceLostCallback>,
}

impl ConnectionInner {
    fn new() -> Self {
        Self {
            conn_id: None,
            closed_reason: None,
            slots: Vec::new(),
            free_ids: VecDeque::new(),
            next_id: 2,
            next_token: 1,
            pending_commands: WireWriter::with_capacity(4096),
            completion_buf: vec![0u8; INITIAL_COMPLETION_BUF_BYTES],
            ready_replies: HashMap::new(),
            token_callbacks: HashMap::new(),
            cancelled_callbacks: HashMap::new(),
            frame_credits: HashMap::new(),
            lost_surfaces: HashMap::new(),
            present_failures: VecDeque::new(),
            uncaptured_handlers: HashMap::new(),
            device_lost_handlers: HashMap::new(),
        }
    }

    fn alloc_handle(&mut self) -> Result<WireHandle, ConnectionError> {
        if let Some(id) = self.free_ids.pop_front() {
            let slot = &mut self.slots[(id - 2) as usize];
            slot.generation = slot.generation.wrapping_add(1).max(1);
            slot.in_use = true;
            return Ok(WireHandle::new(id, slot.generation));
        }
        if self.next_id > MAX_HANDLES {
            return Err(ConnectionError::HandleTableExhausted);
        }
        let id = self.next_id;
        self.next_id += 1;
        self.slots.push(HandleSlot {
            generation: 1,
            in_use: true,
        });
        Ok(WireHandle::new(id, 1))
    }

    fn release_handle(&mut self, object_kind: u32, handle: WireHandle) {
        if handle.id < 2 || handle.is_null() {
            return;
        }
        let idx = (handle.id - 2) as usize;
        let Some(slot) = self.slots.get_mut(idx) else {
            return;
        };
        if !slot.in_use || slot.generation != handle.generation {
            return;
        }
        slot.in_use = false;
        self.free_ids.push_back(handle.id);

        if self.conn_id.is_some() && self.closed_reason.is_none() {
            let start = self.pending_commands.begin_record(op::RELEASE);
            self.pending_commands.write_u32(object_kind);
            self.pending_commands.write_handle(handle);
            self.pending_commands.end_record(start);
        }
    }

    fn alloc_token(&mut self) -> Result<u32, ConnectionError> {
        let token = self.next_token;
        if token == 0 || token == u32::MAX {
            return Err(ConnectionError::TokenExhausted);
        }
        self.next_token = token + 1;
        Ok(token)
    }

    fn ensure_open(&mut self, transport: &dyn RuntimeGpuTransport) -> Result<u32, ConnectionError> {
        if let Some(reason) = self.closed_reason {
            return Err(ConnectionError::Closed(reason));
        }
        if let Some(id) = self.conn_id {
            return Ok(id);
        }
        let id = transport.open(0)?;
        self.conn_id = Some(id);
        Ok(id)
    }

    fn flush(&mut self, transport: &dyn RuntimeGpuTransport) -> Result<(), ConnectionError> {
        if self.pending_commands.is_empty() {
            return Ok(());
        }
        let conn_id = self.ensure_open(transport)?;
        let bytes = self.pending_commands.take();
        transport.append(conn_id, &bytes)?;
        Ok(())
    }

    fn drain_completions(
        &mut self,
        transport: &dyn RuntimeGpuTransport,
        timeout_ns: i64,
    ) -> Result<Vec<DeferredCallback>, ConnectionError> {
        let conn_id = self.ensure_open(transport)?;
        let written = loop {
            match transport.completions(conn_id, &mut self.completion_buf, timeout_ns) {
                Ok(n) => break n,
                Err(err) if err.is_no_bufs() => {
                    let next_len = (self.completion_buf.len() * 2).min(MAX_COMPLETION_BUF_BYTES);
                    if next_len == self.completion_buf.len() {
                        return Err(ConnectionError::Transport(err));
                    }
                    self.completion_buf.resize(next_len, 0);
                }
                Err(err) => return Err(ConnectionError::Transport(err)),
            }
        };
        if written == 0 {
            return Ok(Vec::new());
        }
        let records = decode_completions(&self.completion_buf[..written])?;
        let mut callbacks = Vec::new();
        for record in records {
            self.route_record(record, &mut callbacks);
        }
        Ok(callbacks)
    }

    fn route_record(&mut self, record: CompletionRecord, callbacks: &mut Vec<DeferredCallback>) {
        if record.header.token != 0 {
            if let Some(cb) = self
                .token_callbacks
                .remove(&record.header.token)
                .or_else(|| self.cancelled_callbacks.remove(&record.header.token))
            {
                callbacks.push(DeferredCallback::Token(cb, record));
            } else {
                self.ready_replies.insert(record.header.token, record);
            }
            return;
        }
        match record.body {
            CompletionBody::FrameCredit { surface } => {
                let entry = self.frame_credits.entry(surface).or_insert(0);
                *entry = entry.saturating_add(1);
            }
            CompletionBody::SurfaceLost { surface } => {
                self.lost_surfaces.insert(surface, true);
            }
            CompletionBody::PresentFailed { surface, message } => {
                self.present_failures.push_back((surface, message));
            }
            CompletionBody::UncapturedError {
                device,
                error_type,
                message,
            } => {
                if let Some(handler) = self.uncaptured_handlers.get(&device).cloned() {
                    callbacks.push(DeferredCallback::Uncaptured(handler, error_type, message));
                }
            }
            CompletionBody::DeviceLost {
                device,
                reason,
                message,
            } => {
                if let Some(cb) = self.device_lost_handlers.remove(&device) {
                    callbacks.push(DeferredCallback::DeviceLost(cb, reason, message));
                }
            }
            CompletionBody::Closed { reason } => {
                self.closed_reason = Some(reason);
                // No reply arrives after close, so settle every pending callback now.
                callbacks.extend(self.settle_token_callbacks());
            }
            _ => {}
        }
    }
}

impl ConnectionInner {
    fn settle_token_callbacks(&mut self) -> Vec<DeferredCallback> {
        self.token_callbacks
            .drain()
            .chain(self.cancelled_callbacks.drain())
            .map(|(_, cb)| DeferredCallback::Settled(cb))
            .collect()
    }
}

enum DeferredCallback {
    Token(TokenCallback, CompletionRecord),
    Settled(TokenCallback),
    Uncaptured(UncapturedErrorCallback, u32, String),
    DeviceLost(DeviceLostCallback, u32, String),
}

fn run_callbacks(callbacks: Vec<DeferredCallback>) {
    for item in callbacks {
        match item {
            DeferredCallback::Token(cb, record) => cb(Some(record)),
            DeferredCallback::Settled(cb) => cb(None),
            DeferredCallback::Uncaptured(handler, error_type, message) => {
                handler(error_type, message);
            }
            DeferredCallback::DeviceLost(cb, reason, message) => cb(reason, message),
        }
    }
}

/// Shared handle to one lazy `runtime_gpu` connection.
pub struct GpuConnection {
    transport: Arc<dyn RuntimeGpuTransport>,
    inner: Mutex<ConnectionInner>,
    /// Buffer maps whose callbacks have not run yet. A device wait covers them too.
    maps_in_flight: AtomicUsize,
}

impl std::fmt::Debug for GpuConnection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GpuConnection")
            .field("transport", &self.transport)
            .finish()
    }
}

impl GpuConnection {
    pub fn new_default() -> Arc<Self> {
        Self::with_transport(Arc::new(WaffleRuntimeGpu))
    }

    pub fn with_transport(transport: Arc<dyn RuntimeGpuTransport>) -> Arc<Self> {
        Arc::new(Self {
            transport,
            inner: Mutex::new(ConnectionInner::new()),
            maps_in_flight: AtomicUsize::new(0),
        })
    }

    /// Opens the `runtime_gpu` connection now instead of on the first command.
    pub fn open(&self) -> Result<(), ConnectionError> {
        let mut inner = self.inner.lock().unwrap();
        inner.ensure_open(self.transport.as_ref()).map(|_| ())
    }

    pub fn map_started(&self) {
        self.maps_in_flight.fetch_add(1, Ordering::AcqRel);
    }

    pub fn map_settled(&self) {
        self.maps_in_flight.fetch_sub(1, Ordering::AcqRel);
    }

    pub fn maps_in_flight(&self) -> usize {
        self.maps_in_flight.load(Ordering::Acquire)
    }

    pub fn alloc_handle(&self) -> Result<WireHandle, ConnectionError> {
        self.inner.lock().unwrap().alloc_handle()
    }

    pub fn alloc_token(&self) -> Result<u32, ConnectionError> {
        self.inner.lock().unwrap().alloc_token()
    }

    pub fn release_handle(&self, object_kind: u32, handle: WireHandle) {
        self.inner
            .lock()
            .unwrap()
            .release_handle(object_kind, handle);
    }

    /// Encodes a command into the batch buffer, flushing automatically if > 1 MiB.
    pub fn write_command<F>(&self, opcode: u16, f: F) -> Result<(), ConnectionError>
    where
        F: FnOnce(&mut WireWriter),
    {
        let mut inner = self.inner.lock().unwrap();
        let _ = inner.ensure_open(self.transport.as_ref())?;
        let start = inner.pending_commands.begin_record(opcode);
        f(&mut inner.pending_commands);
        inner.pending_commands.end_record(start);
        if inner.pending_commands.len() >= AUTO_FLUSH_THRESHOLD_BYTES {
            inner.flush(self.transport.as_ref())?;
        }
        Ok(())
    }

    pub fn flush(&self) -> Result<(), ConnectionError> {
        let mut inner = self.inner.lock().unwrap();
        inner.flush(self.transport.as_ref())
    }

    pub fn register_token_callback(&self, token: u32, callback: TokenCallback) {
        let ready = {
            let mut inner = self.inner.lock().unwrap();
            if inner.closed_reason.is_some() {
                None
            } else if let Some(record) = inner.ready_replies.remove(&token) {
                Some(record)
            } else {
                inner.token_callbacks.insert(token, callback);
                return;
            }
        };
        callback(ready);
    }

    /// Settles the callback for `token` with `None` now and routes its late reply to `on_late`,
    /// which can release what the reply carries. Returns false when nothing was pending.
    pub fn cancel_token_callback(&self, token: u32, on_late: TokenCallback) -> bool {
        let pending = {
            let mut inner = self.inner.lock().unwrap();
            let pending = inner.token_callbacks.remove(&token);
            if pending.is_some() {
                inner.cancelled_callbacks.insert(token, on_late);
            }
            pending
        };
        let Some(callback) = pending else {
            return false;
        };
        callback(None);
        true
    }

    pub fn set_uncaptured_error_handler(
        &self,
        device: WireHandle,
        handler: UncapturedErrorCallback,
    ) {
        self.inner
            .lock()
            .unwrap()
            .uncaptured_handlers
            .insert(device, handler);
    }

    pub fn set_device_lost_callback(&self, device: WireHandle, callback: DeviceLostCallback) {
        self.inner
            .lock()
            .unwrap()
            .device_lost_handlers
            .insert(device, callback);
    }

    /// Flushes queued commands and pumps completions once. It waits up to `timeout_ns` (or
    /// indefinitely when negative) only while a callback awaits a reply; with none outstanding,
    /// nothing guarantees a completion, so it does not wait. Returns whether none remain.
    pub fn poll(&self, timeout_ns: i64) -> Result<bool, ConnectionError> {
        let callbacks = {
            let mut inner = self.inner.lock().unwrap();
            if inner.conn_id.is_none() {
                return Ok(true);
            }
            let timeout_ns = if inner.token_callbacks.is_empty() {
                0
            } else {
                timeout_ns
            };
            inner.flush(self.transport.as_ref())?;
            inner.drain_completions(self.transport.as_ref(), timeout_ns)?
        };
        run_callbacks(callbacks);
        let inner = self.inner.lock().unwrap();
        Ok(inner.token_callbacks.is_empty())
    }

    fn pump_blocking_once(&self) -> Result<(), ConnectionError> {
        let callbacks = {
            let mut inner = self.inner.lock().unwrap();
            if let Some(reason) = inner.closed_reason {
                return Err(ConnectionError::Closed(reason));
            }
            inner.flush(self.transport.as_ref())?;
            inner.drain_completions(self.transport.as_ref(), -1)?
        };
        run_callbacks(callbacks);
        Ok(())
    }

    /// Flushes queued commands and waits synchronously until the reply for `token` arrives.
    pub fn wait_for_token(&self, token: u32) -> Result<CompletionRecord, ConnectionError> {
        loop {
            if let Some(record) = self.inner.lock().unwrap().ready_replies.remove(&token) {
                return Ok(record);
            }
            self.pump_blocking_once()?;
        }
    }

    /// Forgets frame credits counted for `surface`. A credit only matters after a `timeout`
    /// acquire, and the runtime sends it after that reply, so an acquire starts from zero.
    pub fn reset_frame_credits(&self, surface: WireHandle) {
        self.inner.lock().unwrap().frame_credits.remove(&surface);
    }

    /// Takes one frame credit for `surface` if one has arrived, without waiting.
    pub fn take_frame_credit(&self, surface: WireHandle) -> bool {
        let mut inner = self.inner.lock().unwrap();
        match inner.frame_credits.get_mut(&surface) {
            Some(count) if *count > 0 => {
                *count -= 1;
                true
            }
            _ => false,
        }
    }

    pub fn is_closed(&self) -> bool {
        self.inner.lock().unwrap().closed_reason.is_some()
    }

    pub fn is_surface_lost(&self, surface: WireHandle) -> bool {
        self.inner
            .lock()
            .unwrap()
            .lost_surfaces
            .get(&surface)
            .copied()
            .unwrap_or(false)
    }

    pub fn clear_surface_state(&self, surface: WireHandle) {
        let mut inner = self.inner.lock().unwrap();
        inner.frame_credits.remove(&surface);
        inner.lost_surfaces.remove(&surface);
    }

    /// Copy-once read of a payload arena handle returned in a completion record.
    pub fn read_payload(
        &self,
        handle: WireHandle,
        length: u32,
    ) -> Result<Vec<u8>, ConnectionError> {
        if handle.is_null() || length == 0 {
            return Ok(Vec::new());
        }
        let conn_id = {
            let mut inner = self.inner.lock().unwrap();
            inner.ensure_open(self.transport.as_ref())?
        };
        let mut buf = vec![0u8; length as usize];
        self.transport
            .payload(conn_id, &handle.to_le_bytes(), &mut buf)?;
        Ok(buf)
    }
}

impl Drop for GpuConnection {
    fn drop(&mut self) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        let pending = inner.settle_token_callbacks();
        if let Some(conn_id) = inner.conn_id.take() {
            if !inner.pending_commands.is_empty() && inner.closed_reason.is_none() {
                let bytes = inner.pending_commands.take();
                let _ = self.transport.append(conn_id, &bytes);
            }
            let _ = self.transport.close(conn_id);
        }
        drop(inner);
        run_callbacks(pending);
    }
}

/// Owned RAII guard that emits `OP_RELEASE` when the last reference drops.
#[derive(Debug)]
pub struct OwnedGpuHandle {
    pub conn: Arc<GpuConnection>,
    pub kind: u32,
    pub handle: WireHandle,
}

impl OwnedGpuHandle {
    pub fn new(conn: Arc<GpuConnection>, kind: u32, handle: WireHandle) -> Self {
        Self { conn, kind, handle }
    }
}

impl Drop for OwnedGpuHandle {
    fn drop(&mut self) {
        self.conn.release_handle(self.kind, self.handle);
    }
}
