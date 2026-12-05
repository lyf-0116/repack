---
"@callstack/repack": patch
---

Fix ScriptManager prefetch/load deduplication and cache invalidation races.

- A `loadScript` that joins an in-flight `prefetchScript` now takes over the
  in-flight entry and shares one execution pipeline with all concurrent
  loads instead of each registering a separate promise and executing the
  same chunk multiple times.
- `invalidateScripts` matches caller-prefixed `uniqueId` keys (`<caller>_<scriptId>`)
  when given the bare script id and stamps a per-uniqueId invalidation
  generation. Cache writes (`updateCache`/`saveCache`) from an older
  generation are discarded, so an in-flight load cannot resurrect deleted
  cache keys via the whole-table storage snapshot.
- In-flight entries are released with ownership checks on settlement, and a
  failed handoff releases the entry so the next load fetches again.
