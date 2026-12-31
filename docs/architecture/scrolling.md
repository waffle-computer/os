# Settling the desktop strip

## Prior art

[niri](https://github.com/niri-wm/niri/blob/87b894424e1e190517690de099542679a0eddb97/src/layout/scrolling.rs)
pairs each resting position with a column to activate. [PaperWM](https://github.com/paperwm/PaperWM/blob/2d460db8365b2dee235dde15103161e67df83247/gestures.js)
also chooses a window at release. Waffle already has a policy for the position
of every focused column, including the ends of the strip. Use it in both directions.

[CSS scroll snap](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/scroll-snap-type)
can snap again when targets move. Here the targets are live windows that slide,
resize and follow a pointer. Snapping their painted bounds would compete with
drag scrolling. [Embla's wheel plugin](https://github.com/xiel/embla-carousel-wheel-gestures/blob/637a56a727fef9cae05b6340f342838efe171a28/embla-carousel-wheel-gestures/src/WheelGesturesPlugin.ts)
separates the wheel axis from the other axis and yields to a drag. Use those
rules with the WM's existing scroller. A carousel would own a second layout,
selection and animation loop.

## Ownership and data

The scrolling layout gives each window a rectangle and the front window a
clamped, centered scroll offset. The frame view used to accept any offset the
browser reached, even when the focused window was off screen.

Keep the browser's scroll container. While a gesture runs, only its offset
changes. The WM takes horizontal wheel motion before a terminal or Wayland client
can consume it. Shift with a wheel also moves sideways. An ordinary vertical
wheel moves the strip over the title or a gap and scrolls the app over its body.
Wheel streams include momentum. Count their travel once, from the last logical
destination if the next gesture catches an animation in flight.

At rest the engine's column geometry chooses the closest destination. A deliberate
short wheel stroke advances at least one column, within the ends of the strip.
The view submits the usual focus command once if the window changed. Otherwise
it returns to the current target. Native pans settle against the same columns.
A screen reader or find in page can scroll the strip while it slides to a column.
A slide stays between its start and its target and only comes closer. After a
change of direction it can first drift towards the old target. A strip anywhere
else was scrolled by someone else, so it settles like a native pan. A scroll that
lands within the rest of the way looks like a slow frame, and the slide's target
wins. Until a slide has turned, that includes a jump behind the point where it
turned, up to the old target and even by a whole column. Browsers can stop a
slide without a `scrollend`, so one timer per slide looks whether the strip still
moves and otherwise finishes the way.

Nobody follows the strip while a layer covers the desktop. What scrolls it then
chooses no column. Once the layer closes, the strip goes to the active column if
it isn't there.

Keyboard commands, window drops and popup placement keep using the same frame.
No separate selection or saved scroll offset survives a layout change.

## Threat model and non-goals

Input can outlive a presentation, arrive while a drag owns the strip, or race
with a workspace switch, focus change, fill or overlay. Discard stale input.
Only the selected workspace's visible columns may receive focus. A late scroll
event must leave a newer keyboard destination intact. Keep client vertical
input, browser zoom, locked pointers, phone gestures and other layouts with
their current owners. No changes to clients, the Wayland protocol or the kernel.

## Change and verification

Ship the shared geometry, strip input and regressions together. Check uneven
widths, end stops, tiny motions, repeated gestures, interrupted motion, focus
and teardown with the WM clock. Exercise real wheel events in Chromium and
WebKit with desktop apps, including vertical scrolling and keyboard navigation.
Keep the existing drag, pinning and phone suites green. No layout solves or
client resizes per wheel event. Measure any change to that path before shipping.
