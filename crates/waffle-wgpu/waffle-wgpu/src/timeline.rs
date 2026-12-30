//! What happened on a queue in which order: its submissions, the maps of the buffers they used,
//! and the work-done callbacks behind those maps.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use wgpu::custom::BoxSubmittedWorkDoneCallback;

/// Index of the newest submission that used a mappable buffer, or zero.
#[derive(Clone, Debug, Default)]
pub(crate) struct LastUse(Arc<AtomicU64>);

impl LastUse {
    pub(crate) fn note(&self, submission: u64) {
        self.0.fetch_max(submission, Ordering::Relaxed);
    }

    fn submission(&self) -> u64 {
        self.0.load(Ordering::Relaxed)
    }
}

/// A map or a work-done callback that has not started.
struct Pending {
    /// Newest submission it belongs to.
    submission: u64,
    /// A work-done callback whose reply has arrived.
    work_done: Option<BoxSubmittedWorkDoneCallback>,
}

#[derive(Default)]
struct State {
    submitted: u64,
    /// Newest submission that finished or failed. The runtime reports them in order.
    ended: u64,
    failed_from: Option<u64>,
    /// Numbers maps and work-done callbacks in the order they were registered.
    next_id: u64,
    /// By that number. Maps finish in any order. A work-done callback runs once it is the first
    /// one here, so it comes after every earlier map, also one that failed at once.
    pending: BTreeMap<u64, Pending>,
}

impl State {
    fn register(&mut self, submission: u64) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        let pending = Pending {
            submission,
            work_done: None,
        };
        self.pending.insert(id, pending);
        id
    }

    fn has_ready_work_done(&self) -> bool {
        self.pending
            .first_key_value()
            .is_some_and(|(_, first)| first.work_done.is_some())
    }
}

/// What a wait covers: the work that exists when it starts. Callbacks can start more work, and a
/// wait that followed it might never end.
#[derive(Clone, Copy, Debug)]
pub(crate) struct WaitTarget {
    submission: u64,
    /// First ID of the maps and work-done callbacks that started later.
    next_id: u64,
}

/// A submission counts as done once it finished or failed and the callbacks of its maps and its
/// work-done callbacks have started. A large read takes several replies, so that can be long after
/// the work.
#[derive(Default)]
pub(crate) struct Timeline {
    state: Mutex<State>,
}

impl std::fmt::Debug for Timeline {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let state = self.state.lock().unwrap();
        f.debug_struct("Timeline")
            .field("submitted", &state.submitted)
            .field("ended", &state.ended)
            .field("failed_from", &state.failed_from)
            .field("pending", &state.pending.len())
            .finish()
    }
}

impl Timeline {
    pub(crate) fn begin_submission(&self) -> u64 {
        let mut state = self.state.lock().unwrap();
        state.submitted += 1;
        state.submitted
    }

    pub(crate) fn complete_submission(&self, index: u64) {
        let mut state = self.state.lock().unwrap();
        state.ended = state.ended.max(index);
    }

    pub(crate) fn fail_submission(&self, index: u64) {
        let mut state = self.state.lock().unwrap();
        state.ended = state.ended.max(index);
        state.failed_from = Some(state.failed_from.map_or(index, |first| first.min(index)));
    }

    /// Index of the newest submission.
    pub(crate) fn submitted(&self) -> u64 {
        self.state.lock().unwrap().submitted
    }

    /// Everything up to `submission`, or up to the newest one.
    pub(crate) fn wait_target(&self, submission: Option<u64>) -> WaitTarget {
        let state = self.state.lock().unwrap();
        WaitTarget {
            submission: submission.unwrap_or(state.submitted),
            next_id: state.next_id,
        }
    }

    pub(crate) fn has_failed(&self, target: WaitTarget) -> bool {
        let failed_from = self.state.lock().unwrap().failed_from;
        failed_from.is_some_and(|first| target.submission >= first)
    }

    pub(crate) fn is_done(&self, target: WaitTarget) -> bool {
        let state = self.state.lock().unwrap();
        let mut pending = state.pending.range(..target.next_id);
        state.ended >= target.submission
            && pending.all(|(_, pending)| pending.submission > target.submission)
    }

    pub(crate) fn is_idle(&self) -> bool {
        self.is_done(self.wait_target(None))
    }

    pub(crate) fn has_pending_callbacks(&self) -> bool {
        !self.state.lock().unwrap().pending.is_empty()
    }

    pub(crate) fn start_map(&self, last_use: &LastUse) -> u64 {
        let mut state = self.state.lock().unwrap();
        state.register(last_use.submission())
    }

    /// Call this before the map's callback, so that a wait inside it doesn't wait for itself.
    pub(crate) fn finish_map(&self, id: u64) {
        self.state.lock().unwrap().pending.remove(&id);
    }

    pub(crate) fn start_work_done(&self) -> u64 {
        let mut state = self.state.lock().unwrap();
        let submitted = state.submitted;
        state.register(submitted)
    }

    /// The reply for a work-done callback has arrived. `take_ready_work_done` hands it out when it
    /// is its turn.
    pub(crate) fn work_done_arrived(&self, id: u64, callback: BoxSubmittedWorkDoneCallback) {
        let mut state = self.state.lock().unwrap();
        if let Some(pending) = state.pending.get_mut(&id) {
            pending.work_done = Some(callback);
        }
    }

    pub(crate) fn has_ready_work_done(&self) -> bool {
        self.state.lock().unwrap().has_ready_work_done()
    }

    pub(crate) fn take_ready_work_done(&self) -> Option<BoxSubmittedWorkDoneCallback> {
        let mut state = self.state.lock().unwrap();
        if !state.has_ready_work_done() {
            return None;
        }
        state.pending.pop_first()?.1.work_done
    }

    /// Everything that has not started, for a connection on which nothing runs any more.
    pub(crate) fn abandon(&self) -> Vec<BoxSubmittedWorkDoneCallback> {
        let pending = core::mem::take(&mut self.state.lock().unwrap().pending);
        let callbacks = pending.into_values();
        callbacks.filter_map(|pending| pending.work_done).collect()
    }
}
