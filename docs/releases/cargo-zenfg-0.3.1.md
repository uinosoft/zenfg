# zenfg 0.3.1

Date: 2026-12-14

### Fixes

- Check that the accesses of retained executable copy passes match their
  commands before submitting any work. Exclude empty ranges from overlap checks.
- Limit dependency tracking to the requested report level. Saturate byte
  estimates at extreme sizes and validate inferred texture view dimensions.
- Export 3D texture copy ranges at the depth of each mip level.

### Upgrading

Each copy command declares its own source and destination. Remove redundant
manual declarations from executable copy passes to avoid `FG1106`. Planning
without execution still supports manual access declarations.

The optional `snapshot` feature pins `zenfg-snapshot` 0.1.2 and continues to
produce Snapshot 1.2. Update any direct pin alongside the runtime. See the
[Rust upgrade notes](https://github.com/uinosoft/zenfg/blob/cargo/zenfg/v0.3.1/crates/zenfg/docs/MIGRATION.md)
and [PR #38](https://github.com/uinosoft/zenfg/pull/38).
