import { execFileSync, spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import typegpuPlugin from 'unplugin-typegpu/esbuild';
import { assertTrackedTestCoverage, collectTestFiles, hasBuiltEntrypoints } from './test-discovery.mjs';
import { pnpmCommand } from './package-manager.mjs';

const rootDir = resolve(import.meta.dirname, '..');

const outDir = resolve(rootDir, '.test-dist', 'tests');
// Keep required roots explicit so a rename or deletion cannot hide a suite.
// An existing root may legitimately have no Node tests.
const defaultTestRoots = [
    resolve(rootDir, 'apps', 'site', 'examples', 'pixi-interop', 'tests'),
    resolve(rootDir, 'apps', 'site', 'examples', 'pixi-surface', 'tests'),
    resolve(rootDir, 'apps', 'site', 'examples', 'glyph-interop', 'tests'),
    resolve(rootDir, 'apps', 'site', 'examples', 'playcanvas-gsplat-shared', 'tests'),
    resolve(rootDir, 'apps', 'site', 'examples', 'playcanvas-gsplat-interop', 'tests'),
    resolve(rootDir, 'apps', 'site', 'examples', 'playcanvas-gsplat-streaming-interop', 'tests'),
	resolve(rootDir, 'scripts', 'tests'),
	resolve(rootDir, 'packages', 'webgpu', 'tests'),
	resolve(rootDir, 'packages', 'snapshot', 'tests'),
	resolve(rootDir, 'packages', 'inspector', 'tests'),
	resolve(rootDir, 'apps', 'site', 'tests'),
	resolve(rootDir, 'apps', 'site', 'inspector', 'tests'), // Currently browser-only; still required.
	resolve(rootDir, 'apps', 'site', 'playground', 'tests'),
	resolve(rootDir, 'apps', 'site', 'examples', 'interactive-background', 'tests'),
	resolve(rootDir, 'apps', 'site', 'examples', 'refractive-flow', 'tests'),
	resolve(rootDir, 'apps', 'site', 'examples', 'reference-renderer', 'tests'),
	resolve(rootDir, 'apps', 'site', 'examples', 'reference-renderer-demo', 'tests'),
	resolve(rootDir, 'apps', 'site', 'examples', 'three-interop', 'tests'),
	resolve(rootDir, 'apps', 'site', 'examples', 'babylon-interop', 'tests'),
	resolve(rootDir, 'apps', 'site', 'examples', 'babylon-lite-interop', 'tests'),
	resolve(rootDir, 'apps', 'site', 'examples', 'typegpu-slime-mold', 'tests'),
	resolve(rootDir, 'apps', 'site', 'examples', 'typegpu-monocular-light-injection', 'tests'),
	resolve(rootDir, 'apps', 'site', 'examples', 'particles4all-framegraph', 'tests'),
];
const requestedTestRoots = process.argv.slice(2).map((path) => resolve(rootDir, path));
const testRoots = requestedTestRoots.length > 0 ? requestedTestRoots : defaultTestRoots;
// Only the full CI run immediately following a successful workspace typecheck
// can reuse its builds. Local and focused runs also work outside a Git checkout.
const afterTypecheck = requestedTestRoots.length === 0 && process.env.ZENFG_TEST_AFTER_TYPECHECK === '1';

let entryPoints;
try {
    entryPoints = testRoots.flatMap((dir) => collectTestFiles(dir));
    if (afterTypecheck) {
        const tracked = execFileSync('git', ['ls-files', '-z', '--', '*.test.ts'], { cwd: rootDir, encoding: 'utf8' });
        assertTrackedTestCoverage(rootDir, entryPoints, tracked.split('\0'));
    }
} catch (error) {
    console.error(error.message);
    process.exit(1);
}
if (entryPoints.length === 0) {
    console.error('No test files were found in the configured test roots.');
    process.exit(1);
}

if (!afterTypecheck || !hasBuiltEntrypoints(resolve(rootDir, 'packages'))) {
    const invocation = pnpmCommand(['run', 'build:packages']);
    const packageBuild = spawnSync(invocation.command, invocation.args, { cwd: rootDir, env: invocation.env, stdio: 'inherit' });

    if (packageBuild.error) {
        console.error(packageBuild.error);
        process.exit(1);
    }
    if (packageBuild.status !== 0) {
        process.exit(packageBuild.status ?? 1);
    }
}

function collectCompiledTestFiles(dir) {
    const entries = readdirSync(dir, { withFileTypes: true });
    const files = [];

    for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
            files.push(...collectCompiledTestFiles(fullPath));
            continue;
        }
        if (entry.isFile() && entry.name.endsWith('.cjs')) {
            files.push(fullPath);
        }
    }

    return files;
}

rmSync(resolve(rootDir, '.test-dist'), { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
    entryPoints,
    outdir: outDir,
    bundle: true,
    format: 'cjs',
    outExtension: { '.js': '.cjs' },
    platform: 'node',
    target: 'node24',
    sourcemap: 'inline',
    logLevel: 'silent',
    plugins: [{
        name: 'vite-url-test-stub',
        setup(buildContext) {
            buildContext.onResolve({ filter: /\?(?:raw|url)$/ }, (args) => ({
                path: args.path.endsWith('.ini?raw')
                    ? resolve(args.resolveDir, args.path.slice(0, -4)) : args.path,
                namespace: args.path.endsWith('.ini?raw') ? 'ini-test-source' : 'vite-url-test-stub',
            }));
            buildContext.onLoad({ filter: /.*/, namespace: 'ini-test-source' }, (args) => ({
                contents: `export default ${JSON.stringify(readFileSync(args.path, 'utf8'))};`,
                loader: 'js',
            }));
            buildContext.onLoad({ filter: /.*/, namespace: 'vite-url-test-stub' }, () => ({
                contents: 'export default "test-asset-url";',
                loader: 'js',
            }));
        },
	}, typegpuPlugin({
		include: /apps[\\/]site[\\/]examples[\\/](?:glyph-interop|typegpu-(?:slime-mold|monocular-light-injection))[\\/]src[\\/].*\.ts$/,
	})],
});

const compiledTests = collectCompiledTestFiles(outDir)
    .filter((file) => statSync(file).isFile());

const result = spawnSync(process.execPath, ['--test', ...compiledTests], {
    cwd: rootDir,
    stdio: 'inherit',
});

process.exit(result.status ?? 1);
