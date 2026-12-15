import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { compareRounds, renderMarkdown, roundOrder, type Measurement } from '../benchmarks/report.ts';

function sample(micros: number[], operation = 'compile'): Measurement {
	return {
		suite: 'webgpu', scenario: 'linear-chain', size: 12, mode: 'compact', operation,
		structure: { retained: 12, culled: 1 }, warmup: 1, micros,
	};
}

test('rounds alternate order, match by workload and retain the per-round nearest ranks', () => {
	assert.deepEqual([0, 1, 2].map(roundOrder), [
		['baseline', 'candidate'], ['candidate', 'baseline'], ['baseline', 'candidate'],
	]);
	const record = sample([10, 12], 'record');
	const results = compareRounds([
		{ baseline: [sample([100, 1]), record], candidate: [record, sample([4, 10])] },
		{ baseline: [sample([3, 5]), record], candidate: [sample([2, 10]), record] },
	]);
	assert.equal(results.length, 2);
	const [compile] = results;
	assert.deepEqual(compile.baseline.percentiles, [{ p50: 1, p95: 100 }, { p50: 3, p95: 5 }]);
	assert.deepEqual(compile.baseline.p50Range, [1, 3]);
	assert.equal(compile.baseline.p95, 52.5);
	assert.deepEqual(compile.change?.p50, { micros: 1, percent: 50 });
	assert.equal(compile.change?.p95.micros, -42.5);
	assert.deepEqual(results[1].change?.p95, { micros: 0, percent: 0 });
});

test('a zero baseline has an absolute delta only, and structural changes suppress both deltas', () => {
	const row = sample([0]);
	const changed = { ...sample([8]), structure: { retained: 11, culled: 2 } };
	const sameShape = { baseline: [row], candidate: [sample([2])] };
	const [zero] = compareRounds([sameShape, sameShape]);
	assert.deepEqual(zero.change?.p50, { micros: 2, percent: null });
	const differentShape = { baseline: [row], candidate: [changed] };
	const diff = compareRounds([differentShape, differentShape]);
	assert.equal(diff[0].match, false);
	assert.equal(diff[0].change, null);
	const revision = { commit: 'abcdef', dirty: false, ref: 'HEAD' };
	const markdown = renderMarkdown({
		started: '2026-01-01', baseline: revision, candidate: revision, quick: true,
		environment: { platform: 'linux', arch: 'x64', cpu: 'mock', node: 'v24' },
	}, [zero, ...diff], 2);
	assert.match(markdown, /0\.00 \[0\.00–0\.00\] → 2\.00 \[2\.00–2\.00\]/);
	assert.match(markdown, /2\.00 \(n\/a\)/);
	assert.match(markdown, /\*\*changed\*\*/);
	assert.match(markdown, /"retained":11/);
	assert.doesNotMatch(markdown, /Infinity|NaN/);
});

test('invalid, duplicate, missing, unstable or differently sampled workloads cannot be compared', () => {
	const row = sample([1, 2]);
	const both = { baseline: [row], candidate: [row] };
	assert.throws(() => compareRounds([]), /No benchmark rounds/);
	for (const bad of [[], [1, NaN], [Infinity, 1], [-1, 2]]) {
		assert.throws(() => compareRounds([{ ...both, candidate: [sample(bad)] }]), /Invalid measurement/);
	}
	assert.throws(() => compareRounds([{ ...both, candidate: [row, row] }]), /Duplicate/);
	assert.throws(() => compareRounds([{ ...both, candidate: [] }]), /No benchmark measurements/);
	assert.throws(() => compareRounds([{ ...both, candidate: [sample([1, 2], 'record')] }]), /Mismatched workloads/);
	assert.throws(() => compareRounds([{ ...both, candidate: [row, sample([1, 2], 'record')] }]), /Mismatched workloads/);
	assert.throws(() => compareRounds([{ ...both, candidate: [sample([1])] }]), /Mismatched sample counts/);
	assert.throws(() => compareRounds([both, { ...both, baseline: [{ ...row, warmup: 2 }] }]), /Mismatched sample counts/);
	assert.throws(() => compareRounds([both, { ...both, candidate: [{ ...row, structure: { retained: 0 } }] }]), /Unstable structure/);
});

test('Node workloads validate graph, pool, application and Inspector contracts without Git or hardware', () => {
	// Keep esbuild external to the bundled Node tests.
	const { buildSync } = createRequire(resolve('package.json'))('esbuild') as typeof import('esbuild');
	const { outputFiles } = buildSync({
		entryPoints: ['scripts/benchmarks/workloads.mjs'], bundle: true, write: false, platform: 'node', format: 'esm',
		alias: { '@zenfg/webgpu': './packages/webgpu/src/index.ts', '@zenfg/snapshot': './packages/snapshot/src/index.ts' },
	});
	const rows: Measurement[] = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-', 'all'], {
		input: outputFiles[0].contents, encoding: 'utf8', env: { ...process.env, ZENFG_BENCH_QUICK: '1' },
	}));
	const comparisons = compareRounds([{ baseline: rows, candidate: rows }]);
	assert.equal(comparisons.length, 17);
	assert.ok(comparisons.every(row => row.warmup === 1 && row.samples === 3));
	assert.equal(rows.find(row => row.size === 8000)?.structure.retainedNodeCount, 8000);
	assert.equal(rows.find(row => row.suite === 'inspector')?.structure.groups, 2000);
	assert.equal(rows.find(row => row.scenario === 'three-interop')?.structure.retainedNodeCount, 4);
});
