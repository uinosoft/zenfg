# @zenfg/snapshot 0.1.3

Date: 2026-12-14

### Fixes

- Check each declared output producer against the recorded value-producing
  writes. Report `invalid-root-producer` for known disjoint, discarded or
  zero-byte writes. Keep accepting migrated records with unknown ranges
  when the available evidence permits the producer.
- Distinguish dependency IDs that contain NUL characters when checking for
  duplicates. Include WebGPU 0.3.0 partial and empty clears in the shared
  conformance corpus.

### Upgrading

Snapshot 1.2 and the codec API are unchanged. A four-byte clear can contribute
alongside initial contents. A zero-byte clear cannot. Preserve affected files
and capture the frame again with WebGPU 0.3.1 when possible. WebGPU and
Inspector 0.3.1 both pin this package version.

See the [Snapshot upgrade notes](https://github.com/uinosoft/zenfg/blob/npm/snapshot/v0.1.3/packages/snapshot/docs/MIGRATION.md)
and [PR #38](https://github.com/uinosoft/zenfg/pull/38).
