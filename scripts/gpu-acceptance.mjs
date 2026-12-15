import { parseArgs } from 'node:util';

/** @param {string[]} args @param {string} platform */
export function gpuOptions(args, platform) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { 'require-timing': { type: 'boolean' } },
  });
  const defaults = platform === 'win32' ? ['dx12', 'vulkan']
    : platform === 'darwin' ? ['metal'] : ['vulkan'];
  const targets = positionals.length ? positionals : [...defaults, 'browser'];
  for (const target of targets) {
    if (!['dx12', 'vulkan', 'metal', 'browser'].includes(target)) {
      throw new Error('Unknown GPU target "' + target + '". Choose dx12, vulkan, metal or browser.');
    }
  }
  return { targets: [...new Set(targets)], requireTiming: values['require-timing'] ?? false };
}

/** @param {string} stdout */
export function nativeGpuResult(stdout) {
  const prefix = 'ZENFG_GPU_RESULT=';
  const reports = stdout.split(/\r?\n/u).filter(line => line.startsWith(prefix));
  if (reports.length !== 1) throw new Error('Expected exactly one native GPU result from Cargo.');
  return JSON.parse(reports[0].slice(prefix.length));
}

/**
 * @typedef {{ ok: boolean, passed: readonly string[], skipped: readonly string[], error?: string,
 *   adapter?: { timestampQuery: boolean, backend?: string, deviceType?: string, isFallbackAdapter?: boolean }
 * }} GpuResult
 */

/** @param {string} target @param {GpuResult} result @param {boolean} requireTiming */
function checkCoverage(target, result, requireTiming) {
  const { adapter, passed, skipped } = result;
  if (!Array.isArray(passed) || !Array.isArray(skipped)
    || [...passed, ...skipped].some(label => typeof label !== 'string' || !label.trim())) {
    throw new Error('Invalid GPU case lists.');
  }
  if (result.ok !== true) return result.error || 'GPU acceptance failed.';
  if (target === 'browser') {
    if (adapter?.isFallbackAdapter !== false) return 'Missing or fallback WebGPU adapter.';
  } else if (adapter?.backend !== target || !['DiscreteGpu', 'IntegratedGpu'].includes(adapter.deviceType ?? '')) {
    return 'Expected a physical GPU on the requested native backend.';
  }

  // A driver without timestamp-query must still complete every readback.
  const basic = target === 'browser' ? 3 : 5;
  if (typeof adapter.timestampQuery !== 'boolean'
    || new Set(passed).size !== passed.length
    || passed.length !== basic + Number(adapter.timestampQuery)
    || skipped.length !== Number(!adapter.timestampQuery)) {
    return 'Incomplete GPU acceptance report.';
  }
  if (requireTiming && !adapter.timestampQuery) return 'Required timestamp-query is unavailable.';
}

/**
 * Continue independent targets after a failure so the report includes every requested backend.
 * @param {ReturnType<typeof gpuOptions>} options
 * @param {(target: string) => Promise<GpuResult>} run
 */
export async function runGpuAcceptance({ targets, requireTiming }, run) {
  const results = [];
  for (const target of targets) {
    try {
      const result = await run(target);
      const error = checkCoverage(target, result, requireTiming);
      results.push({ ...result, target, ...(error ? { ok: false, error } : {}) });
    } catch (error) {
      results.push({ target, ok: false, passed: [], skipped: [], error: String(error) });
    }
  }
  return { ok: results.length > 0 && results.every(result => result.ok), requireTiming, results };
}
