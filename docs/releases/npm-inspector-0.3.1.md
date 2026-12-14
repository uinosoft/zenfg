# @zenfg/inspector 0.3.1

Date: 2026-12-14

### Changes

- Aggregate child summaries into parent debug groups and build paths and
  search indexes only when needed. This reduces repeated work on deep or
  wide graphs and preserves selection through collapsed groups.
- Use `@zenfg/snapshot` 0.1.3 for imports. If an import fails validation,
  the current capture stays open.

### Upgrading

The format remains Snapshot 1.2. An older capture may identify a zero-byte
clear as an output producer. If the import error points to `producerNodeIds`,
check the recorded writes. Preserve the file and recapture with WebGPU 0.3.1
when possible. See the [Inspector upgrade notes](https://github.com/uinosoft/zenfg/blob/npm/inspector/v0.3.1/packages/inspector/docs/MIGRATION.md)
and [PR #38](https://github.com/uinosoft/zenfg/pull/38).
