# @zenfg/webgpu 0.3.1

Date: 2026-12-14

### Fixes

- Resolve reads and preserved contents against the values available when a
  node starts. Ignore empty buffer accesses when finding output producers.
- Track the depth of 3D texture views and copies at each mip level.
- Keep compiled execution independent of later recordings. A saved `unwrap`
  stops resolving resources after its pass callback returns.

### Upgrading

The runtime freezes its logical buffer, texture and view handles. Use a
`WeakMap` for application metadata. If a 0.3.0 capture lists a zero-byte
clear as an output producer, preserve the original and recapture with 0.3.1.

This release pins `@zenfg/snapshot` 0.1.3 and produces Snapshot 1.2.
See the [WebGPU upgrade notes](https://github.com/uinosoft/zenfg/blob/npm/webgpu/v0.3.1/packages/webgpu/docs/MIGRATION.md)
and [PR #38](https://github.com/uinosoft/zenfg/pull/38).
