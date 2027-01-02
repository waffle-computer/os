//! Connection state, generational handle allocator, command batching, and completion pump.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use waffle_gpu_sys::{
    CompletionBody, CompletionRecord, MAX_HANDLES, RuntimeGpuTransport, TransportError,
    WaffleRuntimeGpu, WireError, WireHandle, WireWriter, decode_completions, op,
};

use wgpu::custom::BoxSubmittedWorkDoneCallback;

use crate::map_request::MapRequest;
use crate::timeline::Timeline;

mod maps;

use maps::MapQueue;
pub use maps::{MAP_PART_BYTES, MAX_WRITE_MAP_BYTES};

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
    /// Generation the host expects the next time this slot ID is allocated. Advances only when a
    /// handle published to the host is released; reclaiming an unpublished handle keeps it intact.
    next_generation: u32,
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
    /// Internal state updates (submission watermarks, etc.) that run before any user callback.
    internal_callbacks: HashMap<u32, TokenCallback>,
    /// User-visible async callbacks awaiting their completion record, ordered by token so
    /// terminal settlement preserves submission callback order (maps before work-done).
    token_callbacks: BTreeMap<u32, TokenCallback>,
    /// Cleanup callbacks for cancelled tokens (e.g. freeing a late copy-once map payload).
    cancelled_callbacks: HashMap<u32, TokenCallback>,
    /// User callbacks whose completion has arrived, queued so earlier callbacks can cancel later
    /// ones or re-enter `poll()` without deadlocking.
    ready_user_callbacks: VecDeque<DeferredCallback>,
    /// Callbacks of calls that failed at once inside a user callback. They run in the next drain,
    /// so a callback that tries again and again can't keep one drain going for ever.
    next_drain: VecDeque<DeferredCallback>,
    /// Set by `shutdown`, after which nothing polls.
    shut_down: bool,
    /// The queues of all devices. They hold work-done callbacks, so one stays until those ran.
    timelines: Vec<Arc<Timeline>>,
    /// Tracks the thread currently draining `ready_user_callbacks` and its reentrant nesting
    /// depth, so competing threads and re-entrant failure paths defer to the active owner while
    /// same-thread nested polls still make progress.
    active_drain: Option<CallbackDrain>,
    frame_credits: HashMap<WireHandle, u32>,
    lost_surfaces: HashSet<WireHandle>,
    failed_surfaces: HashSet<WireHandle>,
    uncaptured_handlers: HashMap<WireHandle, UncapturedErrorCallback>,
    device_lost_handlers: HashMap<WireHandle, DeviceLostCallback>,
    maps: MapQueue,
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
            internal_callbacks: HashMap::new(),
            token_callbacks: BTreeMap::new(),
            cancelled_callbacks: HashMap::new(),
            ready_user_callbacks: VecDeque::new(),
            next_drain: VecDeque::new(),
            shut_down: false,
            timelines: Vec::new(),
            active_drain: None,
            frame_credits: HashMap::new(),
            lost_surfaces: HashSet::new(),
            failed_surfaces: HashSet::new(),
            uncaptured_handlers: HashMap::new(),
            device_lost_handlers: HashMap::new(),
            maps: MapQueue::default(),
        }
    }

    fn alloc_handle(&mut self) -> Result<WireHandle, ConnectionError> {
        if let Some(id) = self.free_ids.pop_front() {
            let slot = &mut self.slots[(id - 2) as usize];
            slot.in_use = true;
            return Ok(WireHandle::new(id, slot.next_generation));
        }
        if self.next_id > MAX_HANDLES {
            return Err(ConnectionError::HandleTableExhausted);
        }
        let id = self.next_id;
        self.next_id += 1;
        self.slots.push(HandleSlot {
            next_generation: 1,
            in_use: true,
        });
        Ok(WireHandle::new(id, 1))
    }

    fn release_handle(&mut self, object_kind: u32, handle: WireHandle) {
        if !self.free_slot(handle, true) {
            return;
        }
        if self.conn_id.is_some() && self.closed_reason.is_none() {
            let start = self.pending_commands.begin_record(op::RELEASE);
            self.pending_commands.write_u32(object_kind);
            self.pending_commands.write_handle(handle);
            self.pending_commands.end_record(start);
        }
    }

    /// Reclaims a handle that was never published to the host without emitting `OP_RELEASE` or
    /// advancing the generation the host expects for that slot.
    fn reclaim_unpublished_handle(&mut self, handle: WireHandle) {
        let _ = self.free_slot(handle, false);
    }

    fn free_slot(&mut self, handle: WireHandle, advance_generation: bool) -> bool {
        if handle.id < 2 || handle.is_null() {
            return false;
        }
        let idx = (handle.id - 2) as usize;
        let Some(slot) = self.slots.get_mut(idx) else {
            return false;
        };
        if !slot.in_use || slot.next_generation != handle.generation {
            return false;
        }
        slot.in_use = false;
        if advance_generation {
            slot.next_generation = slot.next_generation.wrapping_add(1).max(1);
        }
        self.free_ids.push_back(handle.id);
        true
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
        let mut internal = Vec::new();
        let mut canceled = Vec::new();
        for record in records {
            self.route_record(record, &mut internal, &mut canceled);
        }
        // The submissions of the whole batch count before anything that could run user code.
        internal.extend(canceled);
        Ok(internal)
    }

    fn route_record(
        &mut self,
        record: CompletionRecord,
        internal: &mut Vec<DeferredCallback>,
        canceled: &mut Vec<DeferredCallback>,
    ) {
        let token = record.header.token;
        if token != 0 {
            if let Some(cb) = self.internal_callbacks.remove(&token) {
                internal.push(DeferredCallback::Token { token, cb, record });
            } else if let Some(cb) = self.cancelled_callbacks.remove(&token) {
                canceled.push(DeferredCallback::Token { token, cb, record });
            } else if let Some(cb) = self.token_callbacks.remove(&token) {
                self.ready_user_callbacks
                    .push_back(DeferredCallback::Token { token, cb, record });
            } else {
                self.ready_replies.insert(token, record);
            }
            return;
        }
        match record.body {
            CompletionBody::FrameCredit { surface } => {
                let entry = self.frame_credits.entry(surface).or_insert(0);
                *entry = entry.saturating_add(1);
            }
            CompletionBody::SurfaceLost { surface } => {
                self.lost_surfaces.insert(surface);
            }
            CompletionBody::PresentFailed { surface, .. } => {
                self.failed_surfaces.insert(surface);
            }
            CompletionBody::UncapturedError {
                device,
                error_type,
                message,
            } => {
                if let Some(handler) = self.uncaptured_handlers.get(&device).cloned() {
                    self.ready_user_callbacks
                        .push_back(DeferredCallback::Uncaptured(handler, error_type, message));
                }
            }
            CompletionBody::DeviceLost {
                device,
                reason,
                message,
            } => {
                if let Some(cb) = self.device_lost_handlers.remove(&device) {
                    self.ready_user_callbacks
                        .push_back(DeferredCallback::DeviceLost(cb, reason, message));
                }
            }
            CompletionBody::Closed { reason } => {
                internal.extend(self.fail_connection(reason));
            }
            _ => {}
        }
    }

    fn settle_internal_callbacks(&mut self) -> Vec<DeferredCallback> {
        self.internal_callbacks
            .drain()
            .chain(self.cancelled_callbacks.drain())
            .map(|(_, cb)| DeferredCallback::Settled(cb))
            .collect()
    }

    fn enqueue_settled_user_callbacks(&mut self) {
        let settled = core::mem::take(&mut self.token_callbacks)
            .into_values()
            .map(DeferredCallback::Settled);
        self.ready_user_callbacks.extend(settled);
        let unsent = self.maps.take_waiting().map(MapRequest::into_failure);
        self.ready_user_callbacks
            .extend(unsent.map(DeferredCallback::Settled));
    }

    /// Queues the callback of a call that failed at once.
    fn push_failed_call(&mut self, callback: TokenCallback) {
        let thread = std::thread::current().id();
        let inside_callback = self
            .active_drain
            .as_ref()
            .is_some_and(|drain| drain.owner == thread);
        let queue = if inside_callback {
            &mut self.next_drain
        } else {
            &mut self.ready_user_callbacks
        };
        queue.push_back(DeferredCallback::Settled(callback));
    }

    fn has_ready_callbacks(&self) -> bool {
        !self.ready_user_callbacks.is_empty()
            || !self.next_drain.is_empty()
            || self.timelines.iter().any(|it| it.has_ready_work_done())
    }

    /// Marks the connection closed/failed and stages every pending internal and user callback to
    /// settle outside the lock.
    fn fail_connection(&mut self, reason: u32) -> Vec<DeferredCallback> {
        if self.closed_reason.is_none() {
            self.closed_reason = Some(reason);
        }
        let _ = self.pending_commands.take();
        self.enqueue_settled_user_callbacks();
        self.settle_internal_callbacks()
    }

    fn remove_ready_token(&mut self, token: u32) -> Option<(TokenCallback, CompletionRecord)> {
        let pos = self.ready_user_callbacks.iter().position(|item| {
            matches!(item, DeferredCallback::Token { token: queued, .. } if *queued == token)
        })?;
        match self.ready_user_callbacks.remove(pos)? {
            DeferredCallback::Token { cb, record, .. } => Some((cb, record)),
            _ => None,
        }
    }

    fn register_internal_or_take(
        &mut self,
        token: u32,
        callback: TokenCallback,
    ) -> Option<(TokenCallback, Option<CompletionRecord>)> {
        if self.closed_reason.is_some() {
            return Some((callback, None));
        }
        if let Some(record) = self.ready_replies.remove(&token) {
            return Some((callback, Some(record)));
        }
        let replaced = self.internal_callbacks.insert(token, callback);
        debug_assert!(replaced.is_none(), "duplicate internal callback");
        None
    }

    fn register_user_callback(&mut self, token: u32, callback: TokenCallback) -> bool {
        if self.closed_reason.is_some() {
            self.push_failed_call(callback);
            return true;
        }
        if let Some(record) = self.ready_replies.remove(&token) {
            self.ready_user_callbacks
                .push_back(DeferredCallback::Token {
                    token,
                    cb: callback,
                    record,
                });
            return true;
        }
        let replaced = self.token_callbacks.insert(token, callback);
        debug_assert!(replaced.is_none(), "duplicate token callback registration");
        false
    }

    fn detach_token(
        &mut self,
        token: u32,
        on_late: &mut Option<TokenCallback>,
    ) -> (
        Option<TokenCallback>,
        Option<(TokenCallback, CompletionRecord)>,
    ) {
        if let Some(cb) = self.token_callbacks.remove(&token) {
            if let Some(late) = on_late.take() {
                let replaced = self.cancelled_callbacks.insert(token, late);
                debug_assert!(replaced.is_none(), "duplicate cancelled token");
            }
            return (Some(cb), None);
        }
        if let Some((cb, record)) = self.remove_ready_token(token) {
            return (Some(cb), on_late.take().map(|late| (late, record)));
        }
        (None, None)
    }

    fn close_transport(&mut self, transport: &dyn RuntimeGpuTransport, flush_pending: bool) {
        let Some(conn_id) = self.conn_id.take() else {
            return;
        };
        if flush_pending && !self.pending_commands.is_empty() {
            let bytes = self.pending_commands.take();
            let _ = transport.append(conn_id, &bytes);
        }
        let _ = transport.close(conn_id);
    }

    fn take_shutdown_state(&mut self, transport: &dyn RuntimeGpuTransport) -> ShutdownState {
        self.shut_down = true;
        let was_open = self.closed_reason.is_none();
        if was_open {
            self.closed_reason = Some(0);
        }
        self.close_transport(transport, was_open);
        let _ = self.pending_commands.take();
        self.enqueue_settled_user_callbacks();
        ShutdownState {
            internal: self.settle_internal_callbacks(),
            _uncaptured: core::mem::take(&mut self.uncaptured_handlers),
            _device_lost: core::mem::take(&mut self.device_lost_handlers),
        }
    }

    fn awaits_reply(&self) -> bool {
        !self.token_callbacks.is_empty()
            || !self.internal_callbacks.is_empty()
            || !self.cancelled_callbacks.is_empty()
    }

    fn try_enter_user_drain(&mut self, thread: std::thread::ThreadId, allow_reentry: bool) -> bool {
        let entered = self.count_user_drain(thread, allow_reentry);
        if entered {
            self.ready_user_callbacks.append(&mut self.next_drain);
        }
        entered
    }

    fn count_user_drain(&mut self, thread: std::thread::ThreadId, allow_reentry: bool) -> bool {
        match self.active_drain.as_mut() {
            None => {
                self.active_drain = Some(CallbackDrain {
                    owner: thread,
                    depth: 1,
                });
                true
            }
            Some(active) if allow_reentry && active.owner == thread => {
                active.depth += 1;
                true
            }
            Some(_) => false,
        }
    }

    fn leave_user_drain(&mut self) {
        let Some(active) = self.active_drain.as_mut() else {
            return;
        };
        debug_assert_eq!(active.owner, std::thread::current().id());
        if active.depth <= 1 {
            self.active_drain = None;
        } else {
            active.depth -= 1;
        }
    }

    fn pop_ready_user_callback_or_leave(&mut self) -> Option<DeferredCallback> {
        // These waited longer than everything in `ready_user_callbacks`.
        let mut timelines = self.timelines.iter();
        if let Some(callback) = timelines.find_map(|it| it.take_ready_work_done()) {
            return Some(DeferredCallback::WorkDone(callback));
        }
        if let Some(item) = self.ready_user_callbacks.pop_front() {
            return Some(item);
        }
        self.leave_user_drain();
        None
    }

    /// Callbacks that will never run, because the last drain after `shutdown` has ended.
    fn take_abandoned_callbacks(&mut self) -> VecDeque<DeferredCallback> {
        if !self.shut_down || self.active_drain.is_some() {
            return VecDeque::new();
        }
        let mut abandoned = core::mem::take(&mut self.next_drain);
        let work_done = self.timelines.iter().flat_map(|it| it.abandon());
        abandoned.extend(work_done.map(DeferredCallback::WorkDone));
        abandoned
    }
}

struct CallbackDrain {
    owner: std::thread::ThreadId,
    depth: usize,
}

struct ShutdownState {
    internal: Vec<DeferredCallback>,
    _uncaptured: HashMap<WireHandle, UncapturedErrorCallback>,
    _device_lost: HashMap<WireHandle, DeviceLostCallback>,
}

/// Releases one level of `active_drain` if a user callback unwinds while draining.
struct DrainGuard<'a> {
    inner: &'a Mutex<ConnectionInner>,
    armed: bool,
}

impl<'a> DrainGuard<'a> {
    fn new(inner: &'a Mutex<ConnectionInner>) -> Self {
        Self { inner, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for DrainGuard<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Ok(mut inner) = self.inner.lock() {
            inner.leave_user_drain();
        }
    }
}

enum DeferredCallback {
    Token {
        token: u32,
        cb: TokenCallback,
        record: CompletionRecord,
    },
    Settled(TokenCallback),
    WorkDone(BoxSubmittedWorkDoneCallback),
    Uncaptured(UncapturedErrorCallback, u32, String),
    DeviceLost(DeviceLostCallback, u32, String),
}

fn run_callback(item: DeferredCallback) {
    match item {
        DeferredCallback::Token { cb, record, .. } => cb(Some(record)),
        DeferredCallback::Settled(cb) => cb(None),
        DeferredCallback::WorkDone(cb) => cb(),
        DeferredCallback::Uncaptured(handler, error_type, message) => handler(error_type, message),
        DeferredCallback::DeviceLost(cb, reason, message) => cb(reason, message),
    }
}

fn run_callbacks(callbacks: Vec<DeferredCallback>) {
    for item in callbacks {
        run_callback(item);
    }
}

/// Counts external handles that can drive polling (`Instance`, `Adapter`, `Device`, `Queue`,
/// `Surface`). When the last driver drops, no code can poll anymore, so `shutdown()` settles and
/// releases all pending callbacks (breaking cycles through user-captured resources) and closes the
/// transport.
#[derive(Debug)]
pub struct ConnectionDriver {
    conn: Arc<GpuConnection>,
}

impl ConnectionDriver {
    pub fn conn(&self) -> &Arc<GpuConnection> {
        &self.conn
    }
}

impl Clone for ConnectionDriver {
    fn clone(&self) -> Self {
        self.conn.drivers.fetch_add(1, Ordering::AcqRel);
        Self {
            conn: self.conn.clone(),
        }
    }
}

impl Drop for ConnectionDriver {
    fn drop(&mut self) {
        if self.conn.drivers.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.conn.shutdown();
        }
    }
}

/// Shared handle to one lazy `runtime_gpu` connection.
pub struct GpuConnection {
    transport: Arc<dyn RuntimeGpuTransport>,
    inner: Mutex<ConnectionInner>,
    /// Active poller-capable handles (`ConnectionDriver`).
    drivers: AtomicUsize,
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
            drivers: AtomicUsize::new(0),
        })
    }

    pub fn driver(self: &Arc<Self>) -> ConnectionDriver {
        self.drivers.fetch_add(1, Ordering::AcqRel);
        ConnectionDriver { conn: self.clone() }
    }

    /// Opens the `runtime_gpu` connection now instead of on the first command.
    pub fn open(&self) -> Result<(), ConnectionError> {
        let mut inner = self.inner.lock().unwrap();
        inner.ensure_open(self.transport.as_ref()).map(|_| ())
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

    pub fn reclaim_unpublished_handle(&self, handle: WireHandle) {
        self.inner
            .lock()
            .unwrap()
            .reclaim_unpublished_handle(handle);
    }

    fn run_locked_or_fail<F>(&self, f: F) -> Result<(), ConnectionError>
    where
        F: FnOnce(&mut ConnectionInner, &dyn RuntimeGpuTransport) -> Result<(), ConnectionError>,
    {
        let failed = {
            let mut inner = self.inner.lock().unwrap();
            match f(&mut inner, self.transport.as_ref()) {
                Ok(()) => return Ok(()),
                Err(err) => (err, inner.fail_connection(1)),
            }
        };
        self.finish_failure(failed.0, failed.1)
    }

    /// Encodes a command into the batch buffer, flushing automatically if > 1 MiB.
    pub fn write_command<F>(&self, opcode: u16, f: F) -> Result<(), ConnectionError>
    where
        F: FnOnce(&mut WireWriter),
    {
        self.run_locked_or_fail(|inner, transport| {
            let _ = inner.ensure_open(transport)?;
            let start = inner.pending_commands.begin_record(opcode);
            f(&mut inner.pending_commands);
            inner.pending_commands.end_record(start);
            if inner.pending_commands.len() >= AUTO_FLUSH_THRESHOLD_BYTES {
                inner.flush(transport)?;
            }
            Ok(())
        })
    }

    pub fn flush(&self) -> Result<(), ConnectionError> {
        self.run_locked_or_fail(|inner, transport| inner.flush(transport))
    }

    /// Registers a user callback for `token`. Already-arrived replies and closed-connection
    /// settlements enter `ready_user_callbacks` so they respect FIFO ordering and `active_drain`.
    pub fn register_token_callback(&self, token: u32, callback: TokenCallback) {
        let ready = self
            .inner
            .lock()
            .unwrap()
            .register_user_callback(token, callback);
        if ready {
            self.drain_ready_user_callbacks(false);
        }
    }

    /// Enqueues an immediately settled user callback through the same FIFO and drain owner.
    pub fn enqueue_user_callback(&self, callback: TokenCallback) {
        self.inner.lock().unwrap().push_failed_call(callback);
        self.drain_ready_user_callbacks(false);
    }

    /// Registers an internal state callback that runs in Phase 1 before any user callback.
    pub fn register_internal_token_callback(&self, token: u32, callback: TokenCallback) {
        let immediate = self
            .inner
            .lock()
            .unwrap()
            .register_internal_or_take(token, callback);
        if let Some((cb, record)) = immediate {
            cb(record);
        }
    }

    /// Detaches the callback for `token` (whether still awaiting a reply or already queued for
    /// user delivery) and routes its reply to `on_late` so any copy-once payload handle is freed.
    /// Returns the detached callback so the caller can emit wire records (such as `BUFFER_UNMAP`)
    /// before invoking user code.
    pub fn detach_token_callback(
        &self,
        token: u32,
        on_late: TokenCallback,
    ) -> Option<TokenCallback> {
        let mut on_late = Some(on_late);
        let (pending, late_record) = self.inner.lock().unwrap().detach_token(token, &mut on_late);
        // Drop any unused `on_late` closure strictly after releasing the connection mutex.
        drop(on_late);
        if let Some((on_late, record)) = late_record {
            on_late(Some(record));
        }
        pending
    }

    pub fn set_uncaptured_error_handler(
        &self,
        device: WireHandle,
        handler: UncapturedErrorCallback,
    ) {
        let replaced = self
            .inner
            .lock()
            .unwrap()
            .uncaptured_handlers
            .insert(device, handler);
        drop(replaced);
    }

    pub fn set_device_lost_callback(&self, device: WireHandle, callback: DeviceLostCallback) {
        let replaced = self
            .inner
            .lock()
            .unwrap()
            .device_lost_handlers
            .insert(device, callback);
        drop(replaced);
    }

    pub fn clear_device_handlers(&self, device: WireHandle) {
        let removed = {
            let mut inner = self.inner.lock().unwrap();
            (
                inner.uncaptured_handlers.remove(&device),
                inner.device_lost_handlers.remove(&device),
            )
        };
        drop(removed);
    }

    /// Runs user callbacks that became ready outside a poll, unless a drain already does so.
    pub fn run_ready_callbacks(&self) {
        self.drain_ready_user_callbacks(false);
    }

    fn drain_ready_user_callbacks(&self, allow_reentry: bool) {
        let thread = std::thread::current().id();
        if !self
            .inner
            .lock()
            .unwrap()
            .try_enter_user_drain(thread, allow_reentry)
        {
            return;
        }
        let mut guard = DrainGuard::new(&self.inner);
        while let Some(item) = self.next_ready_user_callback(&mut guard) {
            run_callback(item);
        }
        let abandoned = self.inner.lock().unwrap().take_abandoned_callbacks();
        drop(abandoned);
    }

    fn next_ready_user_callback(&self, guard: &mut DrainGuard<'_>) -> Option<DeferredCallback> {
        let mut inner = self.inner.lock().unwrap();
        let item = inner.pop_ready_user_callback_or_leave();
        if item.is_none() {
            guard.disarm();
        }
        item
    }

    fn finish_failure<T>(
        &self,
        err: ConnectionError,
        internal: Vec<DeferredCallback>,
    ) -> Result<T, ConnectionError> {
        run_callbacks(internal);
        self.drain_ready_user_callbacks(false);
        Err(err)
    }

    fn pump_locked<F>(&self, choose_timeout: F) -> Result<(), ConnectionError>
    where
        F: FnOnce(&ConnectionInner) -> Result<Option<i64>, ConnectionError>,
    {
        let res = {
            let mut inner = self.inner.lock().unwrap();
            let Some(timeout_ns) = choose_timeout(&inner)? else {
                return Ok(());
            };
            match inner
                .flush(self.transport.as_ref())
                .and_then(|()| inner.drain_completions(self.transport.as_ref(), timeout_ns))
            {
                Ok(internal) => Ok(internal),
                Err(err) => Err((err, inner.fail_connection(1))),
            }
        };
        let internal = match res {
            Ok(internal) => internal,
            Err((err, internal)) => return self.finish_failure(err, internal),
        };
        run_callbacks(internal);
        self.drain_ready_user_callbacks(true);
        if let Some(reason) = self.inner.lock().unwrap().closed_reason {
            return Err(ConnectionError::Closed(reason));
        }
        Ok(())
    }

    /// Flushes queued commands and pumps completions once. Phase 1 applies all internal state
    /// updates before Phase 2 invokes user callbacks, so re-entrant waits see current state.
    pub fn poll(&self, timeout_ns: i64) -> Result<(), ConnectionError> {
        let mut can_block = true;
        self.pump_locked(|inner| {
            if inner.conn_id.is_none() {
                return Ok(None);
            }
            can_block = inner.awaits_reply() && !inner.has_ready_callbacks();
            Ok(Some(if can_block { timeout_ns } else { 0 }))
        })?;
        if !can_block && timeout_ns != 0 {
            // Another thread may hold the only reply, and then only it can ask for more.
            std::thread::yield_now();
        }
        Ok(())
    }

    pub(crate) fn add_timeline(&self, timeline: &Arc<Timeline>) {
        let timelines = &mut self.inner.lock().unwrap().timelines;
        timelines.retain(|it| Arc::strong_count(it) > 1 || it.has_pending_callbacks());
        timelines.push(timeline.clone());
    }

    fn timelines(&self) -> Vec<Arc<Timeline>> {
        self.inner.lock().unwrap().timelines.clone()
    }

    /// Whether all queues are empty and the next poll has no callback to run.
    pub(crate) fn is_idle(&self) -> bool {
        let inner = self.inner.lock().unwrap();
        !inner.has_ready_callbacks() && inner.timelines.iter().all(|it| it.is_idle())
    }

    /// Pumps until the submissions, maps and work-done callbacks that exist now are finished, or
    /// the connection fails.
    pub(crate) fn wait_for_started_work(&self) -> Result<(), ConnectionError> {
        let mut waits: Vec<_> = self
            .timelines()
            .into_iter()
            .map(|timeline| (timeline.wait_target(None), timeline))
            .collect();
        self.poll(0)?;
        loop {
            waits.retain(|(target, timeline)| !timeline.is_done(*target));
            if waits.is_empty() {
                return Ok(());
            }
            self.poll(-1)?;
        }
    }

    fn pump_blocking_once(&self) -> Result<(), ConnectionError> {
        self.pump_locked(|inner| {
            if let Some(reason) = inner.closed_reason {
                return Err(ConnectionError::Closed(reason));
            }
            Ok(Some(-1))
        })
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
        self.inner.lock().unwrap().lost_surfaces.contains(&surface)
    }

    pub fn is_surface_present_failed(&self, surface: WireHandle) -> bool {
        self.inner
            .lock()
            .unwrap()
            .failed_surfaces
            .contains(&surface)
    }

    pub fn clear_surface_state(&self, surface: WireHandle) {
        let mut inner = self.inner.lock().unwrap();
        inner.frame_credits.remove(&surface);
        inner.lost_surfaces.remove(&surface);
        inner.failed_surfaces.remove(&surface);
    }

    fn ensure_open_conn(&self) -> Result<u32, ConnectionError> {
        let res = {
            let mut inner = self.inner.lock().unwrap();
            inner
                .ensure_open(self.transport.as_ref())
                .map_err(|err| (err, inner.fail_connection(1)))
        };
        match res {
            Ok(id) => Ok(id),
            Err((err, internal)) => self.finish_failure(err, internal),
        }
    }

    /// Copy-once read of a payload arena handle returned in a completion record. An empty result
    /// has a null handle, and every other handle keeps its slot until it is read here. A terminal
    /// transport error fails the connection and settles all outstanding callbacks outside locks.
    pub fn read_payload(
        &self,
        handle: WireHandle,
        length: u32,
    ) -> Result<Vec<u8>, ConnectionError> {
        if handle.is_null() {
            return Ok(Vec::new());
        }
        let conn_id = self.ensure_open_conn()?;
        let mut buf = vec![0u8; length as usize];
        if let Err(err) = self
            .transport
            .payload(conn_id, &handle.to_le_bytes(), &mut buf)
        {
            let internal = self.inner.lock().unwrap().fail_connection(1);
            return self.finish_failure(ConnectionError::Transport(err), internal);
        }
        Ok(buf)
    }

    /// Settles all pending callbacks, drops stored handlers outside the lock, flushes final
    /// commands if still open, and closes the underlying transport. Idempotent.
    pub fn shutdown(&self) {
        let state = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            inner.take_shutdown_state(self.transport.as_ref())
        };
        run_callbacks(state.internal);
        self.drain_ready_user_callbacks(false);
        drop((state._uncaptured, state._device_lost));
    }
}

impl Drop for GpuConnection {
    fn drop(&mut self) {
        self.shutdown();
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
