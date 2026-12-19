# zenfg 0.4.0

Date: 2026-12-19

### Added

`Frame::copy_commands` returns a `CopyPassBuilder` for executable copies
between buffers and textures. Each command records its own source and
destination accesses. The Rust compiler rejects manual access declarations
and callback finishers on this builder.

### Upgrading

Existing `Frame::copy_pass` calls still work. For a pass that only records
copies, switch to `frame.copy_commands(label)` and keep the same copy methods
and `finish()` call. Keep using `copy_pass` for manual access declarations
in planning graphs.

Record at least one command before calling `finish()` on the new builder.
An empty pass returns `FG1106`. A zero-sized copy counts as a command but
produces no graph value.

The optional `snapshot` feature still requires exactly `zenfg-snapshot`
0.1.2 and exports Snapshot 1.2. See the
[Rust upgrade notes](https://github.com/uinosoft/zenfg/blob/cargo/zenfg/v0.4.0/crates/zenfg/docs/MIGRATION.md)
and [PR #44](https://github.com/uinosoft/zenfg/pull/44).
