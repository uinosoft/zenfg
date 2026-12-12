import { FrameGraphRecorderImpl } from './frameRecorder.ts';
import { FRAME_GRAPH_ERROR_CODES, FrameGraphError } from './error.ts';
import { createGpuProfilerState, destroyGpuProfiler } from './gpuProfiler.ts';
import type { FrameGraphRuntimeState } from './internalTypes.ts';
import { ResourcePool } from './resourcePool.ts';
import { assertResourcePoolScope, createResourcePoolScope } from './resourcePoolScope.ts';
import type {
	FrameGraphRecorder, FrameGraphResourcePoolStats, ResourcePoolScope, ResourcePoolEntryInfo, ResourcePoolEvictionReport,
} from './types.ts';

/**
 * Long-lived device-bound runtime shared by independent recordings and compiled
 * frames. It owns only the transient pool and GPU profiler.
 *
 * @remarks A `FrameGraph` may create many independent single-use recorders, but
 * only one compiled frame may execute at a time. Imported textures and buffers
 * always remain caller-owned. Call {@link FrameGraph.destroy} before releasing
 * the device-bound runtime.
 *
 * @example
 * ```ts
 * import { FrameGraph } from '@zenfg/webgpu';
 *
 * const graph = new FrameGraph(device);
 * const frame = graph.beginFrame();
 * const buffer = frame.createBuffer({ label: 'scratch', size: 256 });
 * frame.clearBuffer({ operations: [{ target: buffer }], sideEffect: true });
 * frame.compile().execute();
 * graph.destroy();
 * ```
 *
 * @beta
 */
export class FrameGraph {
	private readonly runtime: FrameGraphRuntimeState;

	/** Creates a FrameGraph runtime bound permanently to `device`. */
	constructor(device: GPUDevice) {
		this.runtime = {
			device,
			pool: new ResourcePool(device),
			gpuProfiler: createGpuProfilerState(device),
			scopeOwner: {},
			nextScopeIndex: 1,
			isMaintainingPool: false,
			isExecuting: false,
			isDestroyed: false,
		};
	}

	/**
	 * Starts an independent single-use recording.
	 *
	 * @throws If this runtime has been destroyed.
	 */
	beginFrame(): FrameGraphRecorder {
		this.assertNotDestroyed();
		return new FrameGraphRecorderImpl(this.runtime);
	}

	/**
	 * Returns aggregate transient-pool counters and retained-byte estimates.
	 *
	 * @throws If this runtime has been destroyed.
	 */
	getResourcePoolStats(): FrameGraphResourcePoolStats {
		this.assertNotDestroyed();
		return this.runtime.pool.getStats();
	}

	/** Creates an opaque partition identity that owns no GPU resources. */
	createResourcePoolScope(): ResourcePoolScope {
		this.assertNotDestroyed();
		const index = this.runtime.nextScopeIndex;
		if (!Number.isSafeInteger(index)) throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.Internal, 'Resource pool scope identities exhausted.', { phase: 'record' });
		this.runtime.nextScopeIndex++;
		return createResourcePoolScope(this.runtime.scopeOwner, index);
	}

	/**
	 * Calls a synchronous boolean predicate once for each retained physical instance, in unspecified order.
	 * Selection finishes before any pool mutation. Throwing or returning an async/non-boolean value leaves
	 * the pool unchanged. Callback side effects outside the pool are not rolled back.
	 * During maintenance, same-runtime execution, eviction, clearing and destruction are rejected.
	 */
	evictResourcePool(predicate: (info: ResourcePoolEntryInfo) => boolean): ResourcePoolEvictionReport {
		this.assertNotDestroyed();
		this.assertNotExecuting('evictResourcePool');
		this.runtime.isMaintainingPool = true;
		try {
			return this.runtime.pool.evict(predicate);
		} finally {
			this.runtime.isMaintainingPool = false;
		}
	}

	/**
	 * Destroys retained resources in the specified scope. Omitted/undefined means every domain.
	 * Clearing does not invalidate the scope or compiled frames: executing an old plan repopulates its cache.
	 * To clear only the default domain, use evictResourcePool(info => info.scope === undefined).
	 */
	clearResourcePool(scope?: ResourcePoolScope): void {
		this.assertNotDestroyed();
		this.assertNotExecuting('clearResourcePool');
		if (scope !== undefined) assertResourcePoolScope(scope, this.runtime.scopeOwner);
		this.evictResourcePool((info) => scope === undefined || info.scope === scope);
	}

	/**
	 * Permanently releases runtime-owned resources and invalidates outstanding
	 * recorders and compiled frames. Imported resources remain caller-owned.
	 * Repeated calls after successful destruction are no-ops.
	 *
	 * @throws If a compiled frame is currently executing.
	 */
	destroy(): void {
		if (this.runtime.isDestroyed) {
			return;
		}
		this.assertNotExecuting('destroy');
		this.runtime.isDestroyed = true;
		try { this.runtime.pool.destroy(); }
		finally { destroyGpuProfiler(this.runtime.gpuProfiler); }
	}

	private assertNotDestroyed(phase: 'record' | 'execute' = 'record'): void {
		if (this.runtime.isDestroyed) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.Destroyed,
				'FrameGraph has been destroyed.',
				{ phase },
			);
		}
	}

	private assertNotExecuting(operation: string): void {
		if (this.runtime.isMaintainingPool) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.ResourcePoolMaintenance,
				'Operation cannot run during resource pool maintenance.', { phase: 'record', context: { operation } });
		}
		if (this.runtime.isExecuting) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.ConcurrentExecution,
				`FrameGraph.${operation}() cannot be called while CompiledFrame.execute() is running.`,
				{ phase: 'record', context: { operation } },
			);
		}
	}
}
