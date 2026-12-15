import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runBrowserGpu } from '../packages/webgpu/tests/gpu/run.mjs';
import { gpuOptions, nativeGpuResult, runGpuAcceptance } from './gpu-acceptance.mjs';
import { pnpm, root } from './package-manager.mjs';

function runNative(backend) {
  const cargo = spawnSync('cargo', [
    'test', '--locked', '-p', 'zenfg', '--test', 'hardware', '--', '--ignored', '--nocapture',
  ], {
    cwd: root, env: { ...process.env, ZENFG_GPU_BACKEND: backend }, encoding: 'utf8',
    timeout: 600_000,
  });
  if (cargo.error) throw cargo.error;
  if (cargo.status !== 0) {
    throw new Error([cargo.stdout, cargo.stderr].join('\n').trim());
  }
  return nativeGpuResult(cargo.stdout);
}

const options = gpuOptions(process.argv.slice(2), process.platform);
const output = resolve(root, '.test-dist/gpu-acceptance');
await mkdir(output, { recursive: true });
const report = await runGpuAcceptance(options, async target => {
  console.log('Running GPU acceptance for ' + target);
  if (target !== 'browser') return runNative(target);
  pnpm(['-r', '--filter', '@zenfg/webgpu...', 'run', 'build'], { stdio: 'inherit' });
  return runBrowserGpu();
});

const file = resolve(output, 'result.json');
await writeFile(file, JSON.stringify(report, null, 2) + '\n');
for (const result of report.results) {
  console.log(result.target, result.ok ? 'PASS' : 'FAIL', result.adapter ?? '');
  for (const label of result.passed) console.log('  PASS', label);
  for (const label of result.skipped) console.log('  SKIP', label);
  if (result.error) console.error(result.error);
}
console.log('GPU report saved to ' + file);
if (!report.ok) process.exitCode = 1;
