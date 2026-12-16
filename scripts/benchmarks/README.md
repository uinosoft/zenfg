# Compare CPU performance across revisions

From the repository root, install the locked workspace dependencies and use
the project's Node 24 toolchain. Git and `tar` are required. The Rust suite
also needs the workspace Rust toolchain and Cargo dependencies for both
revisions. Run only trusted revisions with compatible APIs and repository
layouts. Building or running a revision executes its code.

```sh
# Check that both versions can run all workloads.
pnpm run benchmark:compare HEAD --quick

# Compare a commit with local edits, or select two immutable revisions.
pnpm run benchmark:compare main --suite webgpu
pnpm run benchmark:compare 061dc9d --candidate be57946 --rounds 5
```

The first argument is a local Git revision. The candidate defaults to the
working tree, including uncommitted source changes. Use `--candidate <ref>`
for reproducibility. Choose `--suite all` (default), `webgpu`, `inspector` or
`rust`. WebGPU and Inspector use the same source bundle. The runner leaves
the active checkout untouched and needs no hardware adapter.

## What runs

Both versions use the current checkout's benchmark code, fixture and example
recorders. The driver extracts each revision's TypeScript sources and builds
an isolated Node bundle. Rust uses each revision's own manifests, lockfile
and crate sources with the same integration test, `--release --locked` and
the default feature set. The driver copies out each executable before the
next build. Cargo dependencies are cached in `target/benchmark-comparison`.
Dependency changes can affect the measured costs.

| Suite | Workload and size | Timed operation |
| --- | --- | --- |
| WebGPU | 12 or 64 retained nodes, one additional culled node | Record only, compile with or without a report, record through execute, or execute one cached plan repeatedly with or without CPU timing |
| WebGPU | 8,000 writes preserving a single buffer after the first overwrite | Compile with a full report |
| WebGPU | Three.js interop and Reference Renderer, one cube, four retained nodes | Record and compile the example graph. An untimed execution checks submissions and indirect draws on a fake device |
| Inspector | 2,000 sibling groups with identical labels and one retained compute node each | Build the debug view model from a validated snapshot. Excludes DOM and layout |
| Rust | 12 or 64 retained nodes | Separate recording, compilation and execution with compact or full reports. Execution consumes the plan |
| Rust | 258 nodes with fragmented reads and a final overwrite | Separate recording and compact compilation. Only the overwrite survives |
| WebGPU and Rust | 64 compatible transient resources sharing one physical allocation | Execute with a cold pool or reuse a warmed pool. Pool clearing is outside the timer. Counters verify creation and reuse |

Recording includes beginning a frame. Compile-only samples start after
recording. Execution-only samples exclude compilation. WebGPU uses mock
objects and Rust uses wgpu noop. Timings are synchronous CPU wall time,
including host allocations and validation where applicable. They cannot
predict GPU time, FPS or relative speed across runtimes. For more graph
shapes see the [WebGPU microbenchmarks](../../packages/webgpu/benchmarks/README.md).
For hardware checks see the [testing guide](../../docs/testing.md).

## Read the reports

The default is five paired rounds. Each starts fresh processes and reverses
which revision runs first on alternate rounds. Ordinary cases have 100
warmups and 300 measurements per round. The three large stress cases use
3 warmups and 20 measurements. WebGPU pool cases use 1,500 warmups and
1,000 measurements because execution can vary substantially in the first
few hundred calls. `--quick` uses two rounds by default, with one warmup and
three measurements per case. Use it only for smoke checks.

Each run prints a new directory under `target/benchmark-reports/`.

- `report.md` shows the median of the per-round nearest-rank P50 and P95
  values in microseconds. Brackets show each side's range of round P50s.
  Changes are candidate minus baseline. A positive delta means slower.
  Relative change is unavailable for a zero baseline.
- `results.json` contains the same comparisons plus environment, resolved
  commits for the harness and both revisions, sample counts, execution order,
  per-round percentiles, P50 ranges, structure summaries and raw microsecond
  samples. A dirty working tree cannot be reproduced from its HEAD alone.

The runner checks workload identities, sample counts and stable structures
across rounds. WebGPU fingerprints an untimed full report. Rust checks the
available plan counts, including dependencies when a full report exists.
Inspector checks group membership and counts. Different summaries across
revisions suppress the affected deltas and cause a nonzero exit after both
reports are written. Failed assertions, missing workloads or unstable results
abort the run. Investigate correctness before interpreting timings.

Use an idle machine and repeat surprising results. Compare a commit to
itself to estimate noise on the same host. There is no fixed timing threshold.
