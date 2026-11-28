# Desktop Reading Room Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Execute inline in the existing checkout; the user delegates implementation and publication.

**Goal:** Make desktop discovery and scrolling straightforward while preserving populated shelves.

**Architecture:** Replace the desktop-only style block and add a small desktop navigation section to the standalone runtime. Existing shelf/provider/reader state remains canonical.

**Tech Stack:** Standalone HTML/CSS/JavaScript, Playwright, existing Pages/Worker workflow.

**Spec:** `docs/superpowers/specs/2026-11-28-desktop-reading-room-design.md`

## Global constraints

- Desktop breakpoint: 1100px; sidebar: 224px. Phone layout and cached catalog behavior stay intact.
- All 52 shelves remain available; restricted shelves stay last.
- Native vertical wheel scrolling, visible desktop horizontal scrollbar and explicit shelf arrows.
- No new dependencies or provider/query changes.

## Review focus

- Short rows and grids must not show unusable horizontal arrows.
- Refresh/hydration/pagination must preserve the shelf controls.
- Hidden or format-filtered shelf navigation must reveal the requested destination.
- Sidebar navigation and dialogs must not trap document scroll or keyboard input.
- Desktop styling must not create 320/390px reader overflow or startup image floods.

### Task 1: Shelf navigation

- [x] Add failing Playwright behavior checks for next/previous arrows, wheel/PageDown and reader-close scrolling.
- [x] Add shelf arrow controls, accessible track labels and resize/scroll state updates in `apps/web/index.html`.
- [x] Verify pagination/refresh still work and controls remain after hydration.

### Task 2: Desktop reading room

- [x] Add behavior checks for sidebar shelf search, navigation, Saved/Favorites and desktop/phone layout boundaries.
- [x] Replace `style#desktop-reading-room`; add sidebar, compact welcome and era selector.
- [x] Wire navigation to existing view/filter events; show complete covers and unobstructed access metadata.
- [x] Inspect real screenshots at 1280, 1440 and 1920px; correct density, clipping and scrolling.

### Task 3: Verification and publication

- [x] Run `pnpm check` and `pnpm test:browser` — 21 backend resilience checks and desktop/mobile browser regressions pass.
- [x] Run the deployed smoke using local HTML against real production data, including 320/390px reader checks — layouts, shelves and navigation pass; upstream comic reading failure remains reported below.
- [x] Bump the service-worker version, commit and push through GitHub main.
- [x] Verify CI, Pages, Worker and the post-release smoke — CI, build and publication pass; the strict live reading check reports the upstream error below.
- [ ] Inspect the actual updated desktop tab after the final short-window adjustment.

Ruling: use the approved dark direction and proceed without another approval round, following the user's standing delegation to design, implement and publish.

Ruling: desktop shelf-directory jumps are immediate. Smooth scrolling drifted away
from the selected shelf while asynchronous rows changed height; the immediate
jump preserves native scroll anchoring and passed the conflicting-state test.

Independent review identified hidden-shelf loading and ordering defects; both now
have reproduced regressions and repairs. Keyboard details/grid/reader focus and
Escape navigation also have a complete browser test.

Live QA limitation: the unchanged production image endpoint returns
`media_upstream_403` for uncached Comic Book Plus scan pages. All shelf, desktop
navigation, cover-layout and mobile geometry checks passed; the strict reading
availability assertion still fails. Do not relax that assertion or describe the
full live smoke as passing. This UI release does not change providers or queries.

The published `f30f563` smoke confirmed 52 populated shelves, visible covers,
three desktop widths, arrows/wheel/directory navigation and 320/390px reader
geometry. Its source failure was explicitly `media_upstream_403`.

Ruling: add a compact layout for desktop windows at most 800px high. A reproduced
1280×720 test placed the first issue's access label below the screen; compact
header spacing now keeps the full first card visible without shrinking covers.
