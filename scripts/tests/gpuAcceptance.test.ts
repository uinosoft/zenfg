import assert from 'node:assert/strict';
import test from 'node:test';
import { gpuOptions, nativeGpuResult, runGpuAcceptance } from '../gpu-acceptance.mjs';

function fixture(target: string, timestampQuery = true) {
  const browser = target === 'browser';
  const passed = ['clear', 'padding', 'volume'];
  if (!browser) passed.push('compute', 'preflight');
  if (timestampQuery) passed.push('timing');
  return {
    ok: true, passed, skipped: timestampQuery ? [] : ['timing (timestamp-query unavailable)'],
    adapter: browser ? { timestampQuery, isFallbackAdapter: false }
      : { timestampQuery, backend: target, deviceType: 'DiscreteGpu' },
  };
}

test('GPU targets follow platform defaults or an explicit selection', () => {
  assert.deepEqual(gpuOptions([], 'win32').targets, ['dx12', 'vulkan', 'browser']);
  assert.deepEqual(gpuOptions([], 'darwin').targets, ['metal', 'browser']);
  assert.deepEqual(gpuOptions([], 'linux').targets, ['vulkan', 'browser']);
  assert.deepEqual(gpuOptions(['browser', '--require-timing', 'browser'], 'win32'),
    { targets: ['browser'], requireTiming: true });
  assert.throws(() => gpuOptions(['noop'], 'linux'), /Unknown GPU target/u);
  assert.throws(() => gpuOptions(['--unknown'], 'linux'));
});

test('Cargo success requires exactly one fresh native report', () => {
  const line = 'ZENFG_GPU_RESULT=' + JSON.stringify(fixture('vulkan'));
  assert.deepEqual(nativeGpuResult('running 1 test\r\n' + line + '\r\ntest result: ok'),
    fixture('vulkan'));
  assert.throws(() => nativeGpuResult('running 0 tests'), /exactly one/u);
  assert.throws(() => nativeGpuResult(line + '\n' + line), /exactly one/u);
  assert.throws(() => nativeGpuResult('ZENFG_GPU_RESULT=INVALID'), SyntaxError);
});

test('missing timing is reported without losing readbacks and strict runs fail', async () => {
  for (const requireTiming of [false, true]) {
    const options = { targets: ['browser', 'metal'], requireTiming };
    const report = await runGpuAcceptance(options, async target => fixture(target, false));
    assert.equal(report.ok, !requireTiming);
    assert.deepEqual(report.results.map(row => row.passed.length), [3, 5]);
    for (const row of report.results) {
      assert.equal(row.ok, !requireTiming);
      assert.deepEqual(row.skipped, ['timing (timestamp-query unavailable)']);
      if (requireTiming) assert.match(row.error ?? '', /timestamp-query/u);
    }
  }
});

test('rejects fallback, software, wrong backend, missing and duplicate checks', async () => {
  for (const [target, invalid] of [
    ['browser', { ...fixture('browser'), adapter: { timestampQuery: true, isFallbackAdapter: true } }],
    ['vulkan', { ...fixture('vulkan'), adapter: { timestampQuery: true, backend: 'vulkan', deviceType: 'Cpu' } }],
    ['dx12', fixture('vulkan')],
    ['browser', { ...fixture('browser'), passed: ['clear', 'padding', 'volume'] }],
    ['browser', { ...fixture('browser'), passed: ['clear', 'padding', 'volume', ''] }],
    ['browser', { ...fixture('browser'), passed: ['clear', 'clear', 'volume', 'timing'] }],
    ['vulkan', { ...fixture('vulkan', false), skipped: [] }],
  ] as const) {
    const report = await runGpuAcceptance(gpuOptions([target], 'linux'), async () => invalid);
    assert.equal(report.ok, false);
    assert.ok(report.results[0].error);
  }
});

test('a failed backend preserves diagnostics and does not hide later targets', async () => {
  const report = await runGpuAcceptance(gpuOptions([], 'win32'), async target => {
    if (target === 'dx12') throw new Error('device unavailable');
    if (target === 'vulkan') return { ...fixture(target), ok: false, error: 'readback mismatch' };
    return fixture(target);
  });
  assert.equal(report.ok, false);
  assert.deepEqual(report.results.map(row => row.ok), [false, false, true]);
  assert.match(report.results[0].error ?? '', /device unavailable/u);
  assert.equal(report.results[1].error, 'readback mismatch');
});
