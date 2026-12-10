---
"@bcgov/epic-map": patch
---

Keep the wheel inside the map. A wheel over a control with nothing to scroll,
or past the end of a panel, is cancelled at the widget's root instead of
scrolling the host page, and the scrolling panels no longer hand a touch or
trackpad overscroll to the page. Wheel-zoom on the map, scrolling within a
panel, and ctrl+wheel browser zoom are unchanged.
