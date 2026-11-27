# Loading repair — November 27, 2026

The production Pages and Worker deployments were enabled and successful. The
loading regression was in the browser: each of 52 shelves eagerly requested its
first six covers, regardless of its position. Manga also bypassed the cached
Worker for its Archive feed and waited for every secondary feed before rendering.

The repair assigns cover URLs only when their images approach the viewport,
including horizontal shelf scrolling. Manga renders the first usable cached feed
and merges later results only while the same page and request remain current.
Saved shelves younger than 15 minutes reopen without another automatic refresh;
manual refresh still bypasses caches. Older snapshots remain visible during
refresh. Restored snapshots retain working pagination.

The redundant legacy live-smoke workflow was removed. Pages already invokes the
locked-dependency post-release workflow, which can also be dispatched manually.
That workflow now enforces a startup image-request budget and checks actual
visible covers, as well as shelf contents and reader actions.

## Measurements

Chrome at 1440 × 1000, a fresh browser context, production data, with the same
scroll to Manga after three seconds. The baseline was release `05e9a95`; the
candidate used local HTML against the same live backend. Network timings vary,
so these observations are diagnostic measurements rather than a latency SLA.

| Observation | Baseline | Candidate |
| --- | ---: | ---: |
| Cover image requests by 25 seconds | 341 | 32 |
| Visible covers loaded at six seconds | 13 / 18 | 18 / 18 |
| Visible covers loaded at 25 seconds | 13 / 18 | 18 / 18 |
| Slowest completed request in the profile | 18.6 seconds | 1.5 seconds |
| Populated shelves at 12 seconds | 52 / 52 | 52 / 52 |

Verification: 21 backend resilience tests and 19 real-browser regressions passed.
The candidate live smoke also passed all 52 racks, duplicate/date checks, manual
newspaper and Comic Book Plus refresh, page/adjacent-issue navigation, and 390px
and 320px reader layouts. Raw profiles and screenshots are generated under
`artifacts/loading-before/` and `artifacts/loading-after/` and are not committed.

The external Comic Book Plus scheduled scraper's provider-side HTTP 403 remains
separate from this repair; its committed catalog and in-app reader remain usable.
