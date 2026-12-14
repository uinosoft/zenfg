# zenfg-snapshot 0.1.2

Date: 2026-12-14

### Fixes

- Check output producers against recorded writes using the same rules as
  `@zenfg/snapshot` 0.1.3. Report `invalid-root-producer` when the selected
  range cannot receive a value from the declared producer.
- Preserve integer values in opaque extensions through decoding and encoding.
- Require `serde_json` 1.0.157 or later. Update an older exact pin before
  resolving this crate.

### Upgrading

The format remains Snapshot 1.2. Preserve captures where WebGPU 0.3.0 listed
a zero-byte clear as an output producer and recapture with WebGPU 0.3.1 when
possible. This crate is the exact dependency of `zenfg` 0.3.1 with the
`snapshot` feature enabled.

See the [Rust Snapshot upgrade notes](https://github.com/uinosoft/zenfg/blob/cargo/zenfg-snapshot/v0.1.2/crates/zenfg-snapshot/docs/MIGRATION.md),
[PR #38](https://github.com/uinosoft/zenfg/pull/38) and
[PR #39](https://github.com/uinosoft/zenfg/pull/39).
