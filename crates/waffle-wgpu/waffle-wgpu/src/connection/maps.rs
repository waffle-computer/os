//! Buffer maps on their way through a connection.
//!
//! The bytes of every map wait in one arena of the runtime until the guest copies them, and a
//! reply that doesn't fit there ends the connection. So a connection asks for a limited number of
//! bytes at a time: a large read is cut into parts, and maps beyond the limit wait their turn.
//!
//! The parts of a read can't be asked for together. The browser maps one range of a buffer at a
//! time, and an unmap before the reply to a part would cancel that part.

use std::collections::VecDeque;
use std::ops::Range;

use waffle_gpu_sys::{WireHandle, op, payload_arena};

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
    /// Parts that were asked for and whose bytes may still occupy the arena.
    replies: usize,
    /// Bytes asked for since `replies` was last zero. The runtime places a payload in the first
    /// gap that fits, so payloads never reach past this sum, whatever order they are read in.
    used: u64,
    waiting: VecDeque<MapRequest>,
}

impl MapQueue {
    pub(super) fn take_waiting(&mut self) -> impl Iterator<Item = MapRequest> + use<> {
        core::mem::take(&mut self.waiting).into_iter()
    }

    fn reply_done(&mut self) {
        self.replies -= 1;
        if self.replies == 0 {
            self.used = 0;
        }
    }

    fn next_admitted(&mut self) -> Option<MapRequest> {
        let used = self.used + self.waiting.front()?.bytes;
        let fits = self.replies < MAX_MAP_REPLIES && used <= MAP_PART_BYTES;
        if self.replies > 0 && !fits {
            return None;
        }
        self.replies += 1;
        self.used = used;
        self.waiting.pop_front()
    }
}

impl GpuConnection {
    /// Asks for the first part of a map now, or once earlier replies have made room for it.
    pub(crate) fn request_map(&self, request: MapRequest) {
        self.inner.lock().unwrap().maps.waiting.push_back(request);
        self.send_admitted_maps();
        self.run_ready_callbacks();
    }

    /// Reports that the reply to one part has left the arena. The next part of the same read goes
    /// before all other maps, so a read never waits for one that started after it.
    pub(crate) fn map_reply_done(&self, next_part: Option<MapRequest>) {
        {
            let maps = &mut self.inner.lock().unwrap().maps;
            maps.reply_done();
            if let Some(request) = next_part {
                maps.waiting.push_front(request);
            }
        }
        self.send_admitted_maps();
    }

    fn send_admitted_maps(&self) {
        while let Some(request) = self.next_admitted_map() {
            let Err(unsent) = request.send(self) else {
                continue;
            };
            // This can run in the middle of a batch, so it leaves the callback to the next drain.
            let mut inner = self.inner.lock().unwrap();
            inner.maps.reply_done();
            inner.push_failed_call(unsent.into_failure());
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

    /// Queues work-done callbacks whose maps have finished. They waited longer than everything
    /// that is queued now, so they go first.
    pub(crate) fn resume_work_done(&self, callbacks: Vec<TokenCallback>) {
        let ready = &mut self.inner.lock().unwrap().ready_user_callbacks;
        for callback in callbacks.into_iter().rev() {
            ready.push_front(DeferredCallback::Settled(callback));
        }
    }
}
