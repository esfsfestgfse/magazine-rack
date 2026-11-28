# Desktop reading room

The user selected a dark reading room with a shelf sidebar, large covers and clear
scrolling controls. They authorize design and execution; retain the working
catalog, cache, request-state and reader contracts.

At widths of 1100px and above, replace the existing desktop override with a
charcoal reading room: a 224px fixed sidebar, a compact sticky search/actions bar,
a short editorial welcome, format/era controls, compact character shortcuts and
one full-width shelf per row. Covers show their complete scan, with legible titles
and access labels below. No large banner, floating mobile navigation or crowded
horizontal shelf index on desktop. Mobile retains its existing layout.

The sidebar offers Discover, Saved issues, Favorites and Recent, plus searchable
groups for characters, comics/manga, magazines/zines, newspapers, partner sources
and restricted racks. Restricted content stays last and is never featured at the
top. Sidebar navigation reuses existing views and shelf filters.

All shelf rows gain previous/next buttons and keyboard-focusable tracks. Desktop
horizontal scrollbars remain visible; vertical wheel and PageDown continue to
scroll the document. Do not hijack ordinary vertical wheel events. Arrow buttons
move a page of covers, disable where appropriate, and cooperate with existing
pagination. Closing reader/details/grid must leave page scrolling usable.

Approaches considered: a bright editorial newsstand (user selected dark), a dense
wall-only layout (less useful for named shelves), and the selected reading room.
Implement in the existing canonical standalone HTML. No new runtime dependencies,
provider changes, invented covers or new frontend architecture.

Acceptance: navigation works with mouse and keyboard at 1280, 1440 and 1920px;
native page and horizontal shelf scrolling work; sidebar filtering and view
changes work; refreshed/hydrated shelves keep controls; no horizontal document
overflow; existing 320/390px phone reader checks and all shelf-loading regressions
remain passing. Verify production content and deploy through the existing gates.
