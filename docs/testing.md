# Testing Guide

ZenFG uses deterministic unit and contract tests as its required test layer.
Native GPU, browser WebGPU and engine interop acceptance tests run separately.
They require a usable adapter and may depend on a particular driver, browser
channel or external demo asset.

## Test layers

| Layer | Main coverage | Runs in pull request CI |
| --- | --- | --- |
| TypeScript Node tests | FrameGraph logic using mock WebGPU objects, Snapshot, Inspector, examples, and scripts | Yes, through `pnpm test` |
| Rust tests | CPU graph compilation, `wgpu::Device::noop()` execution and validation, pool, timing, UI contracts, and examples | Yes, through `cargo test --workspace --all-features` |
| Cross-language conformance | TypeScript/Rust Snapshot producers, validators, and golden projections | Yes |
| Playwright docs browser test | Documentation routes, links, search, theme, layout, responsive behavior, and page errors | Yes; this is not a WebGPU test |
| Native GPU acceptance | wgpu compute, copy, preflight, texture readback, pool reuse and optional timing on a physical GPU | Compiled, ignored by default. Run with `pnpm run test:gpu` |
| Browser WebGPU acceptance | Real `navigator.gpu`, command submission, readback, repeated execution and optional timing | Run explicitly with `pnpm run test:gpu browser` |
| GPU engine interop | Integration with Three.js, Babylon.js, PixiJS, PlayCanvas, and other real renderers | No; run manually for the changed integration |
| Release consumer checks | Packed npm/Cargo artifacts and installed-package consumers | Yes in release preflight; registry verification runs in publish workflow |

The default Rust execution tests use wgpu's noop backend. This exercises the wgpu API
and validation path without requiring a physical GPU or driver, but it does not
test Vulkan/Metal/DX12 backend behavior, shader execution, or hardware readback.
TypeScript package tests use mock WebGPU objects and likewise do not replace the
manual browser acceptance tests.

There is currently no scheduled/nightly GPU workflow. CI's Playwright job runs
ordinary Chromium page tests; it does not request an adapter or execute WebGPU.

## Local development

Run all default Node tests:

```sh
pnpm test
```

Run a focused package test set:

```sh
pnpm test packages/webgpu/tests
pnpm test packages/snapshot/tests
pnpm test packages/inspector/tests
```

Run type, documentation, and build checks:

```sh
pnpm run typecheck
pnpm run docs:check
pnpm run docs:test
pnpm run build
```

Run Rust tests and static checks:

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets --all-features -- -D warnings
cargo test --locked --workspace --all-features
cargo test --locked --workspace --all-features --doc
cargo check --locked --workspace --all-features --examples
```

Run cross-language Snapshot conformance:

```sh
pnpm run test:cross-language
```

`pnpm test` discovers Node `.test.ts` files only. Directories named `browser`
and `gpu` are deliberately excluded and their scripts must be run explicitly.

## Pull request CI

The required checks are defined in `.github/workflows/checks.yml` and include:

- TypeScript typechecking, default Node tests, package/site build, docs checks,
  and package archive validation;
- Playwright Chromium checks for the generated documentation site;
- Rust formatting, Clippy, workspace tests, doctests, and example compilation;
- TypeScript/Rust cross-language conformance;
- release smoke, package checks, and isolated package consumers.

No job currently installs a GPU runtime or hardware runner. A passing CI run
therefore establishes deterministic graph, API-validation, contract, packaging,
and ordinary browser-page behavior, not compatibility with every native GPU
driver.

## Runtime GPU acceptance

From the workspace root, run the default hardware targets or select one or more
targets. The browser target builds WebGPU and its dependency before launching.
Native-only runs use Cargo and do not launch a browser.

```sh
pnpm run test:gpu
pnpm run test:gpu vulkan
pnpm run test:gpu dx12 browser --require-timing
```

| Host | Default targets |
| --- | --- |
| Windows | `dx12`, `vulkan`, `browser` |
| macOS | `metal`, `browser` |
| Other | `vulkan`, `browser` |

Each requested native backend must expose a discrete or integrated GPU. The
[browser suite](../packages/webgpu/tests/gpu/README.md) requires a non-fallback
adapter. A missing backend, failed readback or incomplete result fails the
command. The runner continues with the remaining targets. Without timestamp
queries the data checks still run and the timing check is marked skipped.
`--require-timing` makes this skip fail the command.

Inspect `.test-dist/gpu-acceptance/result.json` for adapter details, passed
checks, skips and errors. Copy the file elsewhere before running `pnpm test`,
which clears `.test-dist`. The browser exercises a single compiled plan twice.
Rust records two frames on the same graph to check reuse of pooled resources.
Both runs change the input to detect stale values after external submission.

To isolate the [native suite](../crates/zenfg/tests/hardware/main.rs) with
Cargo, set `ZENFG_GPU_BACKEND` to `dx12`, `vulkan` or `metal` and run
`cargo test --locked -p zenfg --test hardware -- --ignored --nocapture`.
It checks a logical clear, compute output and split copies, a buffer-to-texture
round trip with initialized row padding, the last depth slice of each 3D mip,
and timing recovery after exceeding the query limit. The four copy directions
use `Frame::copy_commands`. A separate `Frame::copy_pass` case checks that a
mixed declaration fails before submission.

## Browser and WebGPU acceptance

For site changes, build and serve the production-like pages in one terminal:

```sh
pnpm run preview:pages
```

The preview is served at `http://127.0.0.1:4173/zenfg/`. Set the URL explicitly
because the general browser scripts default to the development site port:

```powershell
$env:CONTENT_URL = "http://127.0.0.1:4173/zenfg/"
$env:HOME_URL = "http://127.0.0.1:4173/zenfg/"
$env:EXAMPLES_URL = "http://127.0.0.1:4173/zenfg/playground/"
node apps/site/tests/browser/content.mjs
node apps/site/tests/browser/home.mjs
node apps/site/tests/browser/interaction.mjs
node apps/site/inspector/tests/browser/timing.mjs
```

Playground acceptance scripts use the Examples preview, normally
`http://127.0.0.1:4173/zenfg/playground/`:

```powershell
$env:EXAMPLES_URL = "http://127.0.0.1:4173/zenfg/playground/"
node apps/site/playground/tests/browser/layout.mjs
node apps/site/playground/tests/browser/runtimeStatus.mjs
node apps/site/playground/tests/browser/runtimeOverlay.mjs
node apps/site/playground/tests/browser/fullscreen.mjs
```

These tests launch a local browser with WebGPU enabled. WebGPU acceptance needs
a browser and adapter that can create a device; `--enable-unsafe-webgpu` does not
provide an adapter when the machine or browser has no usable backend. Some
example tests also fetch external models or other assets. Use `GPU_TEST_BROWSER`
or the script-specific `GPU_TEST_CHANNEL` when the default browser is unavailable.

For renderer interop changes, run the matching project test rather than every
GPU suite. Examples include:

```sh
node apps/site/examples/three-interop/tests/gpu/run.mjs
node apps/site/examples/babylon-lite-interop/tests/gpu/run.mjs
node apps/site/examples/pixi-interop/tests/gpu/run.mjs
```

See each example's `tests/gpu/README.md` for browser, adapter, environment, and
asset requirements. GPU tests are acceptance checks, not performance benchmarks
or portable CI tests.

## CPU performance comparisons

Run `pnpm run benchmark:compare HEAD --quick` to check the current working
tree against its last commit. Omit `--quick` for measurements or use
`pnpm run benchmark:compare <baseline> --candidate <commit>` to test two
trusted revisions. The [comparison guide](../scripts/benchmarks/README.md)
describes the workloads, timing boundaries, structure checks and reports.
Pull request CI checks workload contracts and statistics without gating on
elapsed time. Use the GPU acceptance commands above for hardware correctness.

## Release verification

The publish workflow reruns the required checks before preparing packages. To
run the local preflight and package consumers:

```sh
pnpm run pack:check
pnpm run cargo:package-check
pnpm run release:smoke
pnpm run release:check
pnpm run release:test
pnpm run release:assess
```

Registry visibility, artifact integrity, provenance, and final publication are
handled by the manually dispatched publish workflow. Run the relevant
`pnpm run test:gpu` targets and renderer suites separately before release
when GPU-facing behavior changed.

## Validation scope

ZenFG validates deterministic graph contracts and device-independent descriptor
structure before native allocation where practical. Device features, limits,
format capabilities, native render-pass compatibility, and backend-specific
behavior remain the responsibility of WebGPU or wgpu. Browser WebGPU accepts
sample counts 1 and 4; native wgpu can support additional counts when the format
and selected backend permit them, so ZenFG does not impose the browser-only
sample-count restriction on its Rust API.

`TRANSIENT_ATTACHMENT` is defined by newer WebGPU specifications and wgpu, but
is not currently part of ZenFG's supported graph usage contract. It is not the
same as a ZenFG transient resource. ZenFG does not infer or enable it, and
explicit use is rejected because Snapshot 1.2 does not encode that usage flag.
