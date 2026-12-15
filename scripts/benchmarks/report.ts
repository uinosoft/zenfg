import { isDeepStrictEqual } from 'node:util';

export type Measurement = {
	suite: string;
	scenario: string;
	size: number;
	mode: string;
	operation: string;
	structure: Record<string, number | string | null>;
	warmup: number;
	micros: number[];
};

type Round = { baseline: Measurement[]; candidate: Measurement[] };

export function roundOrder(index: number) {
	return index % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline'];
}

function indexRows(rows: Measurement[]) {
	const result = new Map<string, Measurement>();
	for (const row of rows) {
		const { suite, scenario, size, mode, operation, structure, warmup, micros } = row;
		const key = [suite, scenario, size, mode, operation].join('/');
		if (![suite, scenario, mode, operation].every(s => typeof s === 'string' && s.length) ||
			!Number.isSafeInteger(size) || size < 1 || !Number.isSafeInteger(warmup) || warmup < 1 ||
			!structure || !Object.keys(structure).length || !Array.isArray(micros) || !micros.length ||
			micros.some(value => !Number.isFinite(value) || value < 0)) {
			throw new Error(`Invalid measurement for ${key}`);
		}
		if (result.has(key)) throw new Error(`Duplicate measurement for ${key}`);
		result.set(key, row);
	}
	if (!result.size) throw new Error('No benchmark measurements');
	return result;
}

function median(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarize(rows: Measurement[]) {
	const structure = rows[0].structure;
	const percentiles = rows.map(row => {
		if (!isDeepStrictEqual(row.structure, structure)) throw new Error(`Unstable structure for ${row.scenario}`);
		const sorted = [...row.micros].sort((a, b) => a - b);
		const rank = (fraction: number) => sorted[Math.ceil(fraction * sorted.length) - 1];
		return { p50: rank(0.5), p95: rank(0.95) };
	});
	const p50s = percentiles.map(p => p.p50);
	return {
		structure, percentiles, p50: median(p50s), p95: median(percentiles.map(p => p.p95)),
		p50Range: [Math.min(...p50s), Math.max(...p50s)],
	};
}

function delta(before: number, after: number) {
	return { micros: after - before, percent: before === 0 ? null : (after - before) / before * 100 };
}

export function compareRounds(rounds: Round[]) {
	if (!rounds.length) throw new Error('No benchmark rounds');
	const pairs = rounds.map(round => ({ baseline: indexRows(round.baseline), candidate: indexRows(round.candidate) }));
	const first = pairs[0].baseline;
	return [...first].map(([key, row]) => {
		function collect(side: keyof Round) {
			return summarize(pairs.map(pair => {
				const other = pair[side].get(key);
				if (!other || pair[side].size !== first.size) throw new Error(`Mismatched workloads near ${key}`);
				if (other.warmup !== row.warmup || other.micros.length !== row.micros.length) {
					throw new Error(`Mismatched sample counts for ${key}`);
				}
				return other;
			}));
		}
		const baseline = collect('baseline');
		const candidate = collect('candidate');
		const match = isDeepStrictEqual(baseline.structure, candidate.structure);
		return {
			key, warmup: row.warmup, samples: row.micros.length, baseline, candidate, match,
			change: match ? { p50: delta(baseline.p50, candidate.p50), p95: delta(baseline.p95, candidate.p95) } : null,
		};
	});
}

type Revision = { commit: string; dirty: boolean; ref: string };
type Metadata = {
	started: string; baseline: Revision; candidate: Revision; quick: boolean;
	environment: { platform: string; arch: string; cpu: string; node: string; rustc?: string };
};

export function renderMarkdown(metadata: Metadata, comparisons: ReturnType<typeof compareRounds>, count: number) {
	const { started, environment: env, quick } = metadata;
	function label(revision: Revision) {
		const commit = revision.commit.slice(0, 12);
		if (revision.ref !== 'working tree') return commit;
		return commit + (revision.dirty ? ' (working tree, dirty)' : ' (working tree)');
	}
	const fixed = (n: number) => n.toFixed(2);
	function p50(summary: ReturnType<typeof summarize>) {
		const range = count > 1 ? ' [' + summary.p50Range.map(fixed).join('–') + ']' : '';
		return fixed(summary.p50) + range;
	}
	const change = (d: ReturnType<typeof delta>) => fixed(d.micros) + (d.percent === null ? ' (n/a)' : ' (' + d.percent.toFixed(1) + '%)');
	const lines = [
		'# ZenFG CPU comparison', '',
		`${label(metadata.baseline)} → ${label(metadata.candidate)} · ${started}`, '',
		[`${env.platform} ${env.arch}`, env.cpu, 'Node ' + env.node, env.rustc].filter(Boolean).join(' · '), '',
		`${count} alternating rounds. Median of per-round nearest-rank percentiles in µs. Positive changes mean slower.`,
		...(count > 1 ? ['Brackets show the lowest and highest round P50. Repeat noisy comparisons before drawing conclusions.'] : []),
		'Mock WebGPU and wgpu noop measure CPU costs only. Compare within a row.',
		...(quick ? ['', '**Quick smoke run. Do not interpret changes as performance evidence.**'] : []), '',
		'| Suite / scenario / size / mode / operation | Warmup + samples | P50 base → candidate | Δ P50 | P95 base → candidate | Δ P95 | Structure |',
		'| --- | ---: | ---: | ---: | ---: | ---: | --- |',
	];
	const details = [];
	for (const { key, warmup, samples, baseline: a, candidate: b, change: diff } of comparisons) {
		lines.push('| ' + [
			key, warmup + ' + ' + samples,
			p50(a) + ' → ' + p50(b), diff ? change(diff.p50) : '—',
			fixed(a.p95) + ' → ' + fixed(b.p95), diff ? change(diff.p95) : '—',
			diff ? 'same' : '**changed**',
		].join(' | ') + ' |');
		if (!diff) details.push('', '### ' + key, '', '- Baseline `' + JSON.stringify(a.structure) + '`',
			'- Candidate `' + JSON.stringify(b.structure) + '`');
	}
	if (details.length) lines.push('', '## Structure changes', '', 'Timing deltas are withheld for these workloads.', ...details);
	lines.push('', 'See `results.json` for all samples, per-round percentiles, P50 ranges and structure summaries.', '');
	return lines.join('\n');
}
