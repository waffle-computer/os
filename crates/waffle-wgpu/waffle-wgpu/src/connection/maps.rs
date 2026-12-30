//! Buffer maps on their way through a connection.
//!
//! The bytes of every map wait in one arena of the runtime until the guest copies them, and a
//! reply that doesn't fit there ends the connection. So a connection asks for a limited number of
//! bytes at a time: a large read is cut into parts, and maps beyond the limit wait their turn.

use std::collections::{BTreeSet, VecDeque};
use std::ops::Range;
use std::sync::{Arc, Weak};

use waffle_gpu_sys::{WireHandle, op, payload_arena};
use wgpu::custom::BoxSubmittedWorkDoneCallback;

use super::{DeferredCallback, GpuConnection, TokenCallback};
use crate::map_request::MapRequest;

/// Bytes of map replies that wait in the arena together, and the largest part of a read. The rest
/// of the arena stays free for the replies to queries.
pub const MAP_PART_BYTES: u64 = 512 * 1024;
/// A write map can't be cut, since its bytes go back while all of it is mapped.
pub const MAX_WRITE_MAP_BYTES: u64 = payload_arena::DATABYTES as u64;
/// Half of the payload slots and of the requests that a connection may have open.
const MAX_MAP_REPLIES: usize = 32;

#[derive(Default)]
pub(super) struct MapQueue {
    next_id: u64,
    /// Maps whose callback has not run yet, oldest first.
    unfinished: BTreeSet<u64>,
    /// Parts that were asked for and whose bytes may still occupy the arena.
    replies: usize,
    /// Bytes asked for since `replies` was last zero. The runtime places a payload in the first
    /// gap that fits, so payloads never reach past this sum, whatever order they are read in.
    used: u64,
    waiting: VecDeque<MapRequest>,
    /// Work-done callbacks behind an unfinished map, with the first map ID they don't wait for.
    held_work_done: VecDeque<(u64, TokenCallback)>,
}

impl MapQueue {
    pub(super) fn is_waiting(&self) -> bool {
        !self.waiting.is_empty()
    }

    fn admit(&mut self, bytes: u64) -> bool {
        let fits = self.replies < MAX_MAP_REPLIES && self.used + bytes <= MAP_PART_BYTES;
        if self.replies > 0 && !fits {
            return false;
        }
        self.replies += 1;
        self.used += bytes;
        true
    }

    fn request(&mut self, request: MapRequest) -> Option<MapRequest> {
        if self.waiting.is_empty() && self.admit(request.bytes) {
            return Some(request);
        }
        self.waiting.push_back(request);
        None
    }

    fn reply_done(&mut self) {
        self.replies -= 1;
        if self.replies == 0 {
            self.used = 0;
        }
    }

    fn next_admitted(&mut self) -> Option<MapRequest> {
        let bytes = self.waiting.front()?.bytes;
        if !self.admit(bytes) {
            return None;
        }
        self.waiting.pop_front()
    }

    fn has_unfinished_before(&self, id: u64) -> bool {
        self.unfinished.first().is_some_and(|oldest| *oldest < id)
    }

    fn take_released_work_done(&mut self) -> Vec<TokenCallback> {
        let mut released = Vec::new();
        while let Some((id, callback)) = self.held_work_done.pop_front() {
            if self.has_unfinished_before(id) {
                self.held_work_done.push_front((id, callback));
                break;
            }
            released.push(callback);
        }
        released
    }
}

impl GpuConnection {
    /// Counts a map as unfinished until `finish_map`, for device waits and work-done callbacks.
    pub fn start_map(&self) -> u64 {
        let mut inner = self.inner.lock().unwrap();
        let id = inner.maps.next_id;
        inner.maps.next_id += 1;
        inner.maps.unfinished.insert(id);
        id
    }

    /// Lets the work-done callbacks behind this map run in the current or next callback drain.
    /// Call this right before the map's callback, so that a wait inside it doesn't wait for itself.
    pub fn finish_map(&self, id: u64) {
        let mut inner = self.inner.lock().unwrap();
        inner.maps.unfinished.remove(&id);
        let released = inner.maps.take_released_work_done();
        inner
            .ready_user_callbacks
            .extend(released.into_iter().map(DeferredCallback::Settled));
    }

    pub fn maps_in_flight(&self) -> usize {
        self.inner.lock().unwrap().maps.unfinished.len()
    }

    /// Asks for one part of a map now, or once earlier replies have made room for it.
    pub(crate) fn request_map(&self, request: MapRequest) {
        let admitted = self.inner.lock().unwrap().maps.request(request);
        if admitted.is_some_and(|request| !request.send(self)) {
            self.map_reply_done();
        }
    }

    /// Reports that the reply to one part has left the arena, or that none will come.
    pub fn map_reply_done(&self) {
        self.inner.lock().unwrap().maps.reply_done();
        while let Some(request) = self.next_admitted_map() {
            if !request.send(self) {
                self.inner.lock().unwrap().maps.reply_done();
            }
        }
    }

    fn next_admitted_map(&self) -> Option<MapRequest> {
        self.inner.lock().unwrap().maps.next_admitted()
    }

    /// Queues the map command for one part and its reply callback. This runs no callback and never
    /// flushes, so the caller may hold the buffer's lock. Returns `None` on a closed connection.
    pub(crate) fn send_map(
        &self,
        buffer: WireHandle,
        mode_bits: u64,
        range: Range<u64>,
        unmap_first: bool,
        on_reply: impl FnOnce(u32) -> TokenCallback,
    ) -> Option<u32> {
        let mut inner = self.inner.lock().unwrap();
        if inner.closed_reason.is_some() {
            return None;
        }
        let token = inner.alloc_token().ok()?;
        let commands = &mut inner.pending_commands;
        if unmap_first {
            let start = commands.begin_record(op::BUFFER_UNMAP);
            commands.write_handle(buffer);
            commands.end_record(start);
        }
        let start = commands.begin_record(op::BUFFER_MAP_ASYNC);
        commands.write_token(token);
        commands.write_handle(buffer);
        commands.write_u64(mode_bits);
        commands.write_u64(range.start);
        commands.write_u64(range.end - range.start);
        commands.end_record(start);
        inner.token_callbacks.insert(token, on_reply(token));
        Some(token)
    }

    /// Wraps a work-done callback so that it runs after the callbacks of all maps started by now,
    /// as `wgpu` promises. A cut or waiting map can finish after the work is done.
    pub fn after_started_maps(
        self: &Arc<Self>,
        callback: BoxSubmittedWorkDoneCallback,
    ) -> TokenCallback {
        let next_id = self.inner.lock().unwrap().maps.next_id;
        let conn = Arc::downgrade(self);
        Box::new(move |_| {
            let callback = hold_behind_maps(&conn, next_id, Box::new(move |_| callback()));
            if let Some(callback) = callback {
                callback(None);
            }
        })
    }
}

/// Keeps the callback if a map before `id` is unfinished. Otherwise hands it back to run now.
fn hold_behind_maps(
    conn: &Weak<GpuConnection>,
    id: u64,
    callback: TokenCallback,
) -> Option<TokenCallback> {
    let Some(conn) = conn.upgrade() else {
        return Some(callback);
    };
    let maps = &mut conn.inner.lock().unwrap().maps;
    if maps.held_work_done.is_empty() && !maps.has_unfinished_before(id) {
        return Some(callback);
    }
    maps.held_work_done.push_back((id, callback));
    None
}
