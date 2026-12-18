/**
 * Lets Firefox turn a slow touch into a click, for a spec whose taps act once and cannot be
 * repeated. By default Firefox clicks only when a touch lifts within 300 ms, so a page that stalls
 * between the two events of a `tap()`, as on a busy machine, swallows it. The setting also hides a
 * handler of ours that is too slow, so `phone-picker.spec.ts` keeps the default. A browser is
 * launched with it, so it goes at the top of a spec.
 */
export const SLOW_TAPS = {
  launchOptions: { firefoxUserPrefs: { 'apz.max_tap_time': 60_000 } },
}
