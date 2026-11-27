# Investigation: shelves never leave Loading

The user's existing in-app tab was still executing the older v13 document. It
contained 1,258 legacy cards. Reloading that exact tab obtained the v21 document,
restored all 52 shelves, and displayed actual Manga and Comics covers. A separate
fresh Chrome smoke against the exact published revision `5d30030` also passed.
These observations do not identify the cause on another device or session.

The unmodified public v21 release was then opened in real Chrome with storage
writes denied. It emitted `Storage quota exhausted`, created 52 placeholders,
rendered zero cards, and made zero catalog requests. This reproduces the reported
all-racks Loading state, without a failed backend request or disabled GitHub
setting. The candidate passed a live 52-shelf, refresh, and mobile-reader smoke
with that same storage restriction.

Testing conditions absent from the earlier fresh-browser checks reproduced two
failure classes in the shipped code:

1. Startup parsed saved library/history/preferences without protecting against
   invalid JSON, null preferences, malformed history entries, or denied storage.
   After constructing all shelf placeholders, reordering the shelves called
   `savePrefs()` without catching a quota/write error. That exception stopped
   startup before `loadAllShelves()`, leaving every rack on Loading.
2. `fetchWithTimeout()` cleared its deadline at response headers. A server that
   sent headers and then stalled its JSON body left the rack awaiting `json()`
   indefinitely. Timeouts could also surface as AbortError and be mistaken for
   intentional request cancellation, suppressing shelf recovery controls.

The fix validates saved records and preferences, isolates storage read/write
failures from startup, and keeps source request deadlines active through body
download. Deadlines raise TimeoutError; user cancellation remains AbortError.
Failed loads preserve saved cards and expose Retry when no cards are available.

Seven additional real-browser regressions exercise malformed/blocked/full
storage, an incomplete streaming response, and the resulting retry UI. The live
smoke can also run with `SMOKE_BLOCK_STORAGE_WRITES=1` to verify real providers
without writable localStorage. No library or favorites reset is required.
