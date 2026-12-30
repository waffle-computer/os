//! What happened on a queue in which order: its submissions, the maps of the buffers they used,
//! and the work-done callbacks behind those maps.

use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::connection::TokenCallback;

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

#[derive(Default)]
struct State {
    submitted: u64,
    /// Newest submission that finished or failed. The runtime reports them in order.
    ended: u64,
    failed_from: Option<u64>,
    /// Numbers maps and work-done callbacks in the order they were started.
    next_id: u64,
    /// Maps whose callback has not started, by ID, with the submission they belong to.
    maps: BTreeMap<u64, u64>,
    /// The same for work-done callbacks.
    work_done: BTreeMap<u64, u64>,
    /// Work-done callbacks behind an unfinished map, with the first map ID they don't wait for.
    held_work_done: VecDeque<(u64, TokenCallback)>,
}

impl State {
    fn take_id(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id - 1
    }

    fn has_map_before(&self, id: u64) -> bool {
        self.maps
            .first_key_value()
            .is_some_and(|(oldest, _)| *oldest < id)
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
            .field("maps", &state.maps)
            .field("work_done", &state.work_done)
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
        let mut callbacks = state
            .maps
            .range(..target.next_id)
            .chain(state.work_done.range(..target.next_id));
        state.ended >= target.submission
            && callbacks.all(|(_, submission)| *submission > target.submission)
    }

    pub(crate) fn is_idle(&self) -> bool {
        self.is_done(self.wait_target(None))
    }

    pub(crate) fn start_map(&self, last_use: &LastUse) -> u64 {
        let mut state = self.state.lock().unwrap();
        let id = state.take_id();
        state.maps.insert(id, last_use.submission());
        id
    }

    /// Returns the work-done callbacks that waited for this map, to run right after its own. Call
    /// this before the map's callback, so that a wait inside it doesn't wait for itself.
    pub(crate) fn finish_map(&self, id: u64) -> Vec<TokenCallback> {
        let mut state = self.state.lock().unwrap();
        state.maps.remove(&id);
        let mut released = Vec::new();
        while let Some((id, callback)) = state.held_work_done.pop_front() {
            if state.has_map_before(id) {
                state.held_work_done.push_front((id, callback));
                break;
            }
            state.work_done.remove(&id);
            released.push(callback);
        }
        released
    }

    /// Wraps a work-done callback so that it runs after the callbacks of all maps started by now,
    /// as `wgpu` promises.
    pub(crate) fn start_work_done(self: &Arc<Self>, callback: TokenCallback) -> TokenCallback {
        let mut state = self.state.lock().unwrap();
        let id = state.take_id();
        let submitted = state.submitted;
        state.work_done.insert(id, submitted);
        drop(state);
        let timeline = self.clone();
        Box::new(move |record| {
            if let Some(callback) = timeline.hold_behind_maps(id, callback) {
                callback(record);
            }
        })
    }

    /// Keeps the callback if a map before `id` is unfinished. Otherwise hands it back to run now.
    fn hold_behind_maps(&self, id: u64, callback: TokenCallback) -> Option<TokenCallback> {
        let mut state = self.state.lock().unwrap();
        if state.held_work_done.is_empty() && !state.has_map_before(id) {
            state.work_done.remove(&id);
            return Some(callback);
        }
        state.held_work_done.push_back((id, callback));
        None
    }
}
