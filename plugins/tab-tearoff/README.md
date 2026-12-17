# dsh-tab-tearoff

Drag any tab out of the right sidebar: instead of the stock 380x300 floating card, it opens as a page-sized floating window (about 78% x 82% of the viewport, clamped to 1280x1000). Drop inside the sidebar keeps the native split/place behavior.

Mouse wheel over a right-sidebar tab strip scrolls the strip horizontally, so tabs that overflow out of view stay reachable (dockkit clips the strip and only scrolls the active tab into view). Wheel deltas are normalised for pixel/line/page modes; the handler stays out of the way when the strip does not overflow and leaves ctrl/alt/meta wheel (zoom and friends) untouched.

Implementation: a client-only DSH plugin; it intercepts the tab pointerup outside every dockkit surface and calls `ctx.sidebarRight.float(tabId, bigRect)`. If the service is unavailable or refuses, the native dockkit handler runs unchanged.
