// Bundled once per revision. The driver supplies the same workload sources to both.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BufferAccess, FrameGraph } from '@zenfg/webgpu';
import { validateFrameGraphSnapshot } from '@zenfg/snapshot';
import {
	createBenchmarkDevice,
	createFrameGraphCompileBenchmarkRecorder,
	measureFrameGraphBenchmarkSamples,
	summarizeFrameGraphCompileReport,
} from '../../packages/webgpu/benchmarks/FrameGraphCompileBenchmark.ts';
import { createDebugViewModel } from '../../packages/inspector/src/debugCaptureModel.ts';
import minimal from '../../packages/snapshot/fixtures/minimal.fgsnapshot.json' with { type: 'json' };
import { createReferenceRenderer } from '../../apps/site/examples/reference-renderer/src/index.ts';
import { createFakeGpu, installWebGpuGlobals } from '../../apps/site/examples/reference-renderer/tests/fakeWebGpu.ts';
import { recordCoRendering } from '../../apps/site/examples/three-interop/src/graph.ts';

const rows = [];
const quick = Boolean(process.env.ZENFG_BENCH_QUICK);

function sampleCounts(workload) {
	if (quick) return [1, 3];
	// Pool-only execution can change speed several hundred calls into a fresh process.
	if (workload.scenario === 'pool') return [1500, 1000];
	return workload.size >= 2000 ? [3, 20] : [100, 300];
}

function measure(workload, operation, prepare, run, preparationTiming = 'before-timer') {
	const [warmup, samples] = sampleCounts(workload);
	const micros = measureFrameGraphBenchmarkSamples({
		prepare, run, preparationTiming, warmupCount: warmup, sampleCount: samples,
		clock: { nowNanoseconds: process.hrtime.bigint },
	});
	rows.push({ ...workload, operation, warmup, micros });
	return warmup + samples;
}

// Inspect a separate, untimed report even for compact cases.
function describe(scenario, size, record) {
	const { compilationReport } = record().compile({ report: true });
	const structure = summarizeFrameGraphCompileReport(compilationReport);
	assert.equal(structure.retainedNodeCount, size);
	return {
		suite: 'webgpu', scenario, size, mode: 'compact',
		structure: {
			...structure,
			sha256: createHash('sha256').update(JSON.stringify(compilationReport)).digest('hex'),
		},
	};
}

function linear(size) {
	const graph = new FrameGraph(createBenchmarkDevice());
	const record = () => createFrameGraphCompileBenchmarkRecorder(graph, 'linear-chain', size);
	const workload = describe('linear-chain', size, record);
	assert.equal(workload.structure.culledNodeCount, 1);
	measure(workload, 'record', record, () => {}, 'inside-timer');
	measure(workload, 'compile', record, frame => frame.compile());
	measure({ ...workload, mode: 'report' }, 'compile', record, frame => frame.compile({ report: true }));
	measure(workload, 'record-compile-execute', record, frame => frame.compile().execute(), 'inside-timer');
	measure(workload, 'execute-repeated', () => record().compile(), plan => plan.execute(), 'once');
	measure({ ...workload, mode: 'cpu-timing' }, 'execute-repeated', () => record().compile(),
		plan => plan.executeWithTiming({ timing: 'cpu' }), 'once');
	graph.destroy();
}

function pool(mode) {
	const graph = new FrameGraph(createBenchmarkDevice());
	const record = () => createFrameGraphCompileBenchmarkRecorder(graph, 'allocation-aliasing', 64);
	const workload = describe('pool', 64, record);
	assert.equal(workload.structure.allocationCount, 1);
	const plan = record().compile();
	const executions = measure({ ...workload, mode }, 'execute-repeated', () => {
		if (mode === 'cold') graph.clearResourcePool();
		return plan;
	}, prepared => prepared.execute());
	const { createdCount, reuseCount, retainedCount } = graph.getResourcePoolStats();
	assert.equal(retainedCount, 1);
	assert.equal(createdCount, mode === 'cold' ? executions : 1);
	assert.equal(reuseCount, mode === 'cold' ? 0 : executions - 1);
	graph.destroy();
}

function reportChain(size) {
	const graph = new FrameGraph(createBenchmarkDevice());
	function record() {
		const frame = graph.beginFrame();
		const buffer = frame.createBuffer({ size: 4 });
		for (let i = 0; i < size; i++) {
			const write = frame.use(buffer, BufferAccess.StorageWrite, { contents: i ? 'preserve' : 'overwrite' });
			frame.command({ sideEffect: false, uses: [write] });
		}
		frame.markOutput(buffer);
		return frame;
	}
	const workload = describe('preserve-chain', size, record);
	measure({ ...workload, mode: 'report' }, 'compile', record, frame => frame.compile({ report: true }));
	graph.destroy();
}

function coRendering() {
	const { device, trace } = createFakeGpu();
	const graph = new FrameGraph(device);
	const reference = createReferenceRenderer(device, { maxInstances: 1 });
	const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
	reference.setInstances([{ shape: 'cube', transform: identity, color: [1, 0.5, 0] }]);
	const attachments = {
		color: device.createTexture({ format: 'rgba16float', size: [64, 48], usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }),
		depth: device.createTexture({ format: 'depth32float', size: [64, 48], usage: GPUTextureUsage.RENDER_ATTACHMENT }),
	};
	const three = { device, reverseZ: false, getAttachments: () => attachments, render: () => device.queue.submit([]) };
	function record() {
		const frame = graph.beginFrame();
		const { color } = recordCoRendering(frame, three, reference, identity);
		frame.markOutput(color);
		return frame;
	}
	const workload = describe('three-interop', 4, record);
	record().compile().execute();
	assert.equal(trace.submits, 2);
	assert.equal(trace.indirectDraws.length, 3);
	measure(workload, 'record-compile', record, frame => frame.compile(), 'inside-timer');
	reference.destroy();
	graph.destroy();
}

function inspector(size) {
	const snapshot = structuredClone(minimal);
	const { graph } = snapshot;
	for (let i = 0; i < size; i++) {
		const id = 'node:' + i;
		const groupId = 'group:' + i;
		graph.groups.push({ id: groupId, label: 'g' });
		graph.nodes.push({
			id, groupId, kind: 'compute', sideEffect: true, recordingOrder: i,
			compileState: { status: 'retained', executionOrder: i },
		});
		graph.roots.push({ reason: 'side-effect', nodeId: id });
	}
	graph.segments.push({ id: 'segment:0', order: 0, kind: 'frame-graph', nodeIds: graph.nodes.map(n => n.id) });
	assert.deepEqual(validateFrameGraphSnapshot(snapshot), []);
	const model = createDebugViewModel(snapshot);
	assert.equal(model.debugGroups.length, size);
	assert.equal(model.nodes.length, size);
	assert.ok(model.debugGroups.every(group => group.summary.retainedNodeCount === 1));
	const structure = {
		groups: model.debugGroups.length, nodes: model.nodes.length,
		roots: model.roots.length, segments: model.executionSegments.length,
	};
	measure({ suite: 'inspector', scenario: 'sibling-groups', size, mode: 'model', structure },
		'build-view-model', () => snapshot, createDebugViewModel, 'once');
}

const suite = process.argv[2];
if (suite === 'all' || suite === 'webgpu') {
	installWebGpuGlobals();
	linear(12);
	linear(64);
	pool('cold');
	pool('warm');
	coRendering();
	reportChain(8000);
}
if (suite === 'all' || suite === 'inspector') inspector(2000);
console.log(JSON.stringify(rows));
