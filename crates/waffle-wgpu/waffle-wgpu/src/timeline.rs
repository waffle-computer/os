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
    completed: u64,
    failed_from: Option<u64>,
    next_map_id: u64,
    /// Maps whose callback has not run yet, oldest first, with the submission they belong to.
    maps: BTreeMap<u64, u64>,
    /// Work-done callbacks behind an unfinished map, with the first map ID they don't wait for.
    held_work_done: VecDeque<(u64, TokenCallback)>,
}

impl State {
    fn has_map_before(&self, id: u64) -> bool {
        self.maps
            .first_key_value()
            .is_some_and(|(oldest, _)| *oldest < id)
    }
}

/// A submission counts as done once the runtime finished it and the callbacks of its maps ran. A
/// large read takes several replies, so the maps can finish long after the work.
#[derive(Default)]
pub(crate) struct Timeline {
    state: Mutex<State>,
}

impl std::fmt::Debug for Timeline {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let state = self.state.lock().unwrap();
        f.debug_struct("Timeline")
            .field("submitted", &state.submitted)
            .field("completed", &state.completed)
            .field("failed_from", &state.failed_from)
            .field("maps", &state.maps)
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
        state.completed = state.completed.max(index);
    }

    pub(crate) fn fail_submission(&self, index: u64) {
        let mut state = self.state.lock().unwrap();
        state.failed_from = Some(state.failed_from.map_or(index, |first| first.min(index)));
    }

    /// Index of the newest submission.
    pub(crate) fn submitted(&self) -> u64 {
        self.state.lock().unwrap().submitted
    }

    pub(crate) fn has_failed(&self, target: u64) -> bool {
        let failed_from = self.state.lock().unwrap().failed_from;
        failed_from.is_some_and(|first| target >= first)
    }

    pub(crate) fn is_done(&self, target: u64) -> bool {
        let state = self.state.lock().unwrap();
        state.completed >= target && state.maps.values().all(|submission| *submission > target)
    }

    pub(crate) fn is_idle(&self) -> bool {
        self.is_done(self.submitted())
    }

    pub(crate) fn start_map(&self, last_use: &LastUse) -> u64 {
        let mut state = self.state.lock().unwrap();
        let id = state.next_map_id;
        state.next_map_id += 1;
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
            released.push(callback);
        }
        released
    }

    /// Wraps a work-done callback so that it runs after the callbacks of all maps started by now,
    /// as `wgpu` promises.
    pub(crate) fn after_started_maps(self: &Arc<Self>, callback: TokenCallback) -> TokenCallback {
        let next_id = self.state.lock().unwrap().next_map_id;
        let timeline = self.clone();
        Box::new(move |record| {
            if let Some(callback) = timeline.hold_behind_maps(next_id, callback) {
                callback(record);
            }
        })
    }

    /// Keeps the callback if a map before `id` is unfinished. Otherwise hands it back to run now.
    fn hold_behind_maps(&self, id: u64, callback: TokenCallback) -> Option<TokenCallback> {
        let mut state = self.state.lock().unwrap();
        if state.held_work_done.is_empty() && !state.has_map_before(id) {
            return Some(callback);
        }
        state.held_work_done.push_back((id, callback));
        None
    }
}
