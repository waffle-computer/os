# Command search

## Prior art

The [WAI-ARIA listbox example](https://www.w3.org/WAI/ARIA/apg/patterns/listbox/examples/listbox-scrollable/) scrolls the active option into view while focus stays on the control. A partial list also needs [its logical positions and size](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Attributes/aria-posinset). [TanStack Virtual](https://github.com/TanStack/virtual) lets a range include a pinned row. Its Solid adapter targets Solid 1. [create-virtualized-list-solid](https://github.com/doeixd/create-virtualized-list-solid) adapts the core for Solid 2 and reconciles by position. Here only the flat search results need a window. They have one row height, and command identity must survive edits to their order. Use a slice of those commands with a pinned active option. Keep native scrolling, Solid's keyed list and fuzzysort.

## Ownership

The shell captures the window and its registration before the launcher takes focus. Keep those actions for the opening. Derive eligibility and layout hints when the layout or available apps change. The Files model owns the Home index. Subscribe only while the query has text and release on clear, model replacement or dismissal.

The panel owns the query and selection. An untouched query can suggest its first match. An explicit choice keeps its command and option ID across provider updates. Cache its position for navigation and look it up again only when the results change. If it disappears, clear the active descendant and wait for a new choice or query edit. Project the highlight by position so each mounted option reads its own key.

Keyboard navigation reveals the chosen row. A provider update keeps a visible choice in view. If the user has scrolled away, leave the viewport alone and keep the active option mounted for assistive technology.

## Threat model and non-goals

A guest can remove a file, reuse a name or replace a window while the launcher is open. Enter must never select a different command as a result. Keep the mount, path and program checks at execution. File names are text and never become DOM IDs. This change leaves filesystem consistency, fuzzy ranking and the desktop's keyboard router with their existing owners.

## Delivery and verification

1. Cover removal, reinsertion, wraparound, layout changes and late Home availability. Check the selected command and the action Enter runs.
2. Separate idle suggestions from file search and window the matches. Check subscription lifetime, first and last options, scrolling, pointer picks and ARIA positions. Compare development traces for opening, typing and ArrowDown on the sample Home and an expanded Home. Check that idle work stays independent of Home size and only the old and new highlights change on an in-view arrow step. Repeat the desktop interactions in Chromium and WebKit.
