import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { cpus, release } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildSync } from 'esbuild';
import { compareRounds, renderMarkdown, roundOrder } from './report.ts';

const root = resolve(import.meta.dirname, '../..');
const reports = join(root, 'target/benchmark-reports');
const usage = 'pnpm run benchmark:compare <baseline> [--candidate <ref>] [--suite all|webgpu|inspector|rust] [--rounds N] [--quick]';

function run(command, args, cwd = root, options = {}) {
	return execFileSync(command, args, {
		cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024, ...options,
	});
}

function revision(ref) {
	const commit = run('git', ['rev-parse', '--verify', '--end-of-options', (ref ?? 'HEAD') + '^{commit}']).trim();
	return ref === undefined
		? { ref: 'working tree', commit, dirty: !!run('git', ['status', '--porcelain']).trim() }
		: { ref, commit, dirty: false };
}

function copySources(paths, directory) {
	for (const path of paths) cpSync(join(root, path), join(directory, path), { recursive: true });
}

function snapshot(directory, source, paths) {
	mkdirSync(directory);
	if (source.ref === 'working tree') {
		copySources(paths, directory);
	} else {
		const input = run('git', ['archive', '--format=tar', source.commit, '--', ...paths], root, { encoding: 'buffer' });
		run('tar', ['-xf', '-'], directory, { input });
	}
}

function bundle(directory) {
	copySources([
		'scripts/benchmarks/workloads.mjs',
		'packages/webgpu/benchmarks/FrameGraphCompileBenchmark.ts',
		'packages/snapshot/fixtures/minimal.fgsnapshot.json',
		'apps/site/examples/reference-renderer/src',
		'apps/site/examples/reference-renderer/tests/fakeWebGpu.ts',
		'apps/site/examples/three-interop/src/graph.ts',
	], directory);
	buildSync({
		absWorkingDir: directory, entryPoints: ['scripts/benchmarks/workloads.mjs'], outfile: 'workloads.mjs',
		bundle: true, platform: 'node', format: 'esm', target: 'node24',
		alias: { '@zenfg/webgpu': './packages/webgpu/src/index.ts', '@zenfg/snapshot': './packages/snapshot/src/index.ts' },
	});
}

function buildRust(directory) {
	const test = 'crates/zenfg/tests/performance.rs';
	copySources([test], directory);
	// Git archives keep commit times. Invalidate local crate inputs even when
	// building an older revision against the same Cargo dependency cache.
	const now = new Date();
	for (const file of ['crates/zenfg/src/lib.rs', 'crates/zenfg-snapshot/src/lib.rs', test]) {
		utimesSync(join(directory, file), now, now);
	}
	const output = run('cargo', [
		'test', '--release', '--locked', '-p', 'zenfg', '--test', 'performance', '--no-run',
		'--message-format=json-render-diagnostics', '--target-dir', join(root, 'target/benchmark-comparison'),
	], directory);
	const artifact = output.trim().split(/\r?\n/).map(line => JSON.parse(line))
		.find(item => item.reason === 'compiler-artifact' && item.target.name === 'performance' && item.executable);
	if (!artifact) throw new Error('Cargo did not produce the performance test executable.');
	// The second build can replace the shared target's executable.
	const executable = join(directory, process.platform === 'win32' ? 'measure.exe' : 'measure');
	copyFileSync(artifact.executable, executable);
	return executable;
}

function prepare(directory, source, suite, quick) {
	const node = suite !== 'rust';
	const rust = suite === 'all' || suite === 'rust';
	const paths = [];
	if (node) paths.push('packages/webgpu/src', 'packages/snapshot/src', 'packages/inspector/src');
	if (rust) paths.push('Cargo.toml', 'Cargo.lock', 'crates');
	snapshot(directory, source, paths);
	if (node) bundle(directory);
	const executable = rust && buildRust(directory);
	const env = { ...process.env };
	if (quick) env.ZENFG_BENCH_QUICK = '1';
	else delete env.ZENFG_BENCH_QUICK;
	return () => {
		const rows = node ? JSON.parse(run(process.execPath, ['workloads.mjs', suite], directory, { env })) : [];
		if (executable) {
			const output = run(executable, ['--ignored', '--nocapture', '--exact', 'measure'], directory, { env });
			const line = output.split(/\r?\n/).find(line => line.startsWith('ZENFG_BENCH='));
			if (!line) throw new Error('Missing Rust benchmark output.');
			rows.push(...JSON.parse(line.slice('ZENFG_BENCH='.length)));
		}
		return rows;
	};
}

function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			candidate: { type: 'string' }, rounds: { type: 'string' },
			suite: { type: 'string', default: 'all' }, quick: { type: 'boolean', default: false },
			help: { type: 'boolean' },
		},
	});
	if (values.help) return console.log(usage);
	const { suite, quick } = values;
	const count = Number(values.rounds ?? (quick ? 2 : 5));
	if (positionals.length !== 1 || !positionals[0] || values.candidate === '' ||
		!['all', 'webgpu', 'inspector', 'rust'].includes(suite) || !Number.isSafeInteger(count) || count < 1) {
		throw new Error(usage);
	}
	const baseline = revision(positionals[0]);
	const harness = revision();
	const candidate = values.candidate === undefined ? harness : revision(values.candidate);
	const environment = {
		platform: process.platform, release: release(), arch: process.arch, cpu: cpus()[0]?.model,
		node: process.version, v8: process.versions.v8,
		...(suite === 'all' || suite === 'rust' ? { rustc: run('rustc', ['--version']).trim(), cargo: run('cargo', ['--version']).trim() } : {}),
	};
	const metadata = {
		protocol: 'zenfg-comparison/v1', started: new Date().toISOString(),
		suite, quick, harness, baseline, candidate, environment,
	};
	mkdirSync(reports, { recursive: true });
	const scratch = mkdtempSync(join(reports, 'build-'));
	try {
		const runners = {
			baseline: prepare(join(scratch, 'baseline'), baseline, suite, quick),
			candidate: prepare(join(scratch, 'candidate'), candidate, suite, quick),
		};
		const rounds = [];
		for (let i = 0; i < count; i++) {
			const order = roundOrder(i);
			console.log(`Round ${i + 1}/${count} (${order.join(' then ')})`);
			const round = { order };
			for (const side of order) round[side] = runners[side]();
			rounds.push(round);
		}
		const comparisons = compareRounds(rounds);
		const output = mkdtempSync(join(reports, metadata.started.replace(/[:.]/g, '-') + '-'));
		writeFileSync(join(output, 'results.json'), JSON.stringify({ ...metadata, comparisons, rounds }, null, 2) + '\n');
		writeFileSync(join(output, 'report.md'), renderMarkdown(metadata, comparisons, rounds.length));
		const changed = comparisons.filter(item => !item.match).length;
		console.log(`${comparisons.length} comparisons, ${changed} structural differences. Reports in ${output}`);
		if (changed) process.exitCode = 1;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

try {
	main();
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
