---
"@bcgov/epic-map": patch
---

Stop drawing a layer's outline below the zoom it draws at. For dense,
province-wide layers such as Streams the outline was a solid mass over the map.
Below its floor an enabled layer now draws nothing, and its row's "Zoom in to
view" is the guide. A layer whose floor is past the map's maximum zoom, already
marked "Not visible at any zoom", no longer shows on the map at all.
