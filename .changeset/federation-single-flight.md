---
'@callstack/repack': patch
---

Fix Module Federation container initialization races when the same remote
package is entered or prefetched concurrently.

- `ScriptManager` now deduplicates in-flight loads and prefetches of the same
  script across callers, so a container is downloaded and evaluated only once
  and failed attempts are retried instead of replaying a rejected promise.
- `Federated.importModule` and the `Federated.createRemote` container loader
  single-flight share-scope initialization, container loading and container
  `init`, preventing rebuilt singletons and half-initialized share scopes.
- Shared singleton versions are validated against every `requiredVersion`
  before a remote initializes, surfacing an explicit error instead of a
  hook-count mismatch / white screen after a remote dependency upgrade.
- The MF v2 core runtime plugin no longer swallows `loadEntry` failures and
  joins concurrent entry loads into one attempt.
