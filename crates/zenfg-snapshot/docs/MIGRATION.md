# zenfg-snapshot upgrade notes

<!-- generated:language:start -->
**English** | [简体中文][documentation-zh]

[documentation-en]: ./MIGRATION.md
[documentation-zh]: ./MIGRATION.zh-CN.md
<!-- generated:language:end -->

Package API versions and Snapshot wire versions are independent. The historical
changes below apply to the named releases, not to every current integration.

## Output validation in zenfg-snapshot 0.1.2

The reader checks recorded writes against the output range and reports
`invalid-root-producer` for impossible claims. For example, WebGPU 0.3.0 could
list a zero-byte clear as a producer. Keep affected files and recapture with
WebGPU 0.3.1 when possible. Snapshot 1.2 remains the wire format.

If you pin dependencies, use `zenfg-snapshot` 0.1.2 with the `snapshot` feature
of `zenfg` 0.3.1. The minimum `serde_json` version is 1.0.157. The Rust codec
preserves integer values in extensions without converting them through
floating point. Check the numeric limits of other readers separately.

## Snapshot 1.2 and package 0.1.1

Snapshot 1.2 remains canonical. Package 0.1.1 fixes ancestry validation without
changing valid captures or codec APIs. Supported 1.1 inputs are validated before
migration; CPU becomes not-collected. Legacy V0 and Candidate V1 remain readable.
Canonical 1.0 and unknown versions remain rejected. Validation and serialization
alone do not migrate. Preserve provenance and extensions; never change a version
number to invent absent capture facts.

## Release history

See [component release notes](https://github.com/uinosoft/zenfg/tree/cargo/zenfg-snapshot/v0.1.1/docs/releases)
for package versions and historical acceptance evidence.
