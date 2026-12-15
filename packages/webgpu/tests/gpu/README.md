# Runtime GPU acceptance

Run `pnpm run test:gpu browser` at the workspace root to build the package and
check its public entry point on a non-fallback WebGPU adapter.

- Clear an imported buffer's logical 64-byte range while preserving the rest of its native 128-byte allocation.
- Retain initialization for a texture-to-buffer copy and verify row padding is zero on readback.
- Read the last depth slice of each mip of a 3D texture through an external submission, then repeat the same plan with new input bytes.
- With `timestamp-query`, submit 2049 timed nodes in `both` mode, report `too-many-timed-nodes`, preserve CPU timing, and successfully time a subsequent small graph.

The [workspace runner](../../../../docs/testing.md#runtime-gpu-acceptance)
writes `.test-dist/gpu-acceptance/result.json`. An adapter without
`timestamp-query` still runs the first three checks and reports the timing
check as skipped. Use `pnpm run test:gpu browser --require-timing` to require
all four checks.

The suite uses Playwright with Microsoft Edge on Windows and Chromium elsewhere.
Set `GPU_TEST_BROWSER` to a Chromium executable or `PLAYWRIGHT_MODULE` to an
external Playwright module if needed. To use an existing build, run
`node packages/webgpu/tests/gpu/run.mjs` directly. This standalone command
writes `.test-dist/webgpu-runtime-gpu/result.json`.
