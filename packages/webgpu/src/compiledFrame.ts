import type { ResourcePool } from './resourcePool.ts';
import { cpuClock } from './cpuTiming.ts';
import { FRAME_GRAPH_ERROR_CODES, FrameGraphError } from './error.ts';
import {
	abortGpuTimingFrame, beginGpuTimingFrame, gpuTimingTimestampWrites,
	readGpuTimingFrame, resolveGpuTimingFrame, type GpuTimingNodeQuery, type GpuProfilerState,
} from './gpuProfiler.ts';
import type { InternalCompiledPlan, CompiledDebugGroup } from './graphCompiler.ts';
import { sameResource } from './handles.ts';
import type { FrameGraphRuntimeState, InternalNode, InternalNodeOf, InternalUse } from './internalTypes.ts';
import { assertNonNegativeSafeInteger } from './numericValidation.ts';
import { invokeSynchronousCallback } from './synchronousCallbacks.ts';
import { defaultViewRole } from './textureViews.ts';
import {
	TextureAccess, type TextureDesc, type BufferDesc, type BufferHandle, type TextureHandle,
	type TextureViewHandle, type TextureViewAccess, type ResourceHandle, type ResourceUse, type UnwrappedResource,
	type CompiledFrame, type CompiledFrameExecuteOptions, type CompiledFrameWithReport,
	type FrameGraphCompilationReport, type FrameGraphTimingMode, type FrameGraphExecutionTiming,
	type FrameGraphCpuExecutionTiming, type FrameGraphGpuExecutionTiming, type FrameGraphBothExecutionTiming,
} from './types.ts';
import { textureAccessUsage } from './usage.ts';

type InternalExecuteContext = {
	readonly frameIndex: number;
	readonly device: GPUDevice;
	readonly commandEncoder: GPUCommandEncoder;
	resolveTexture(handle: TextureHandle): GPUTexture;
	resolveTextureView(handle: TextureViewHandle): GPUTextureView;
	resolveTextureView(handle: TextureHandle, access: TextureViewAccess): GPUTextureView;
	resolveBuffer(handle: BufferHandle): GPUBuffer;
	unwrap<TUse extends ResourceUse>(use: TUse): UnwrappedResource<TUse>;
	invalidate(): void;
};

// Only unwrap escapes to user callbacks. Keep its closure separate so a stale
// reference cannot retain a plan, a report or native resources after the pass.
function scopedUnwrap(
	nodeId: number,
	label: string | undefined,
	resolve: InternalExecuteContext['unwrap'] | undefined,
): Pick<InternalExecuteContext, 'unwrap' | 'invalidate'> {
	return {
		unwrap(use) {
			if (!resolve) {
				throw new FrameGraphError(
					FRAME_GRAPH_ERROR_CODES.ExecutionDeclaration,
					'Resource resolver for node "' + (label ?? nodeId) + '" is no longer active.',
					{ phase: 'execute', nodeId },
				);
			}
			return resolve(use);
		},
		invalidate() {
			resolve = undefined;
		},
	};
}

export class CompiledFrameImpl implements CompiledFrame {
	constructor(
		private readonly runtime: FrameGraphRuntimeState,
		private readonly plan: InternalCompiledPlan,
	) {}

	execute(options: CompiledFrameExecuteOptions = {}): void {
		this.executeCompiled(options);
	}

	executeWithTiming(options: CompiledFrameExecuteOptions & { readonly timing: 'cpu' }): FrameGraphCpuExecutionTiming;
	executeWithTiming(options: CompiledFrameExecuteOptions & { readonly timing: 'gpu' }): FrameGraphGpuExecutionTiming;
	executeWithTiming(options: CompiledFrameExecuteOptions & { readonly timing: 'both' }): FrameGraphBothExecutionTiming;
	executeWithTiming(options: CompiledFrameExecuteOptions & { readonly timing: FrameGraphTimingMode }): FrameGraphExecutionTiming;
	executeWithTiming(options: CompiledFrameExecuteOptions & { readonly timing: FrameGraphTimingMode }): FrameGraphExecutionTiming {
		if (!['cpu', 'gpu', 'both'].includes(options.timing)) throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidArgument, 'Invalid execution timing mode.', { phase: 'execute' });
		return this.executeCompiled(options, options.timing)!;
	}

	private get device(): GPUDevice {
		return this.runtime.device;
	}

	private get pool(): ResourcePool {
		return this.runtime.pool;
	}

	private get gpuProfiler(): GpuProfilerState {
		return this.runtime.gpuProfiler;
	}

	/**
	 * Records and submits the previously compiled logical frame.
	 *
	 * FrameGraph creates and submits one command encoder for each retained
	 * FrameGraph-owned segment and invokes external submission callbacks between
	 * them. `beforeSubmit` runs once per FrameGraph-owned segment. `afterSubmit`
	 * runs once after every segment succeeds; submission does not imply GPU
	 * completion. Transient resources are returned to the pool when execution
	 * exits, including error paths.
	 *
	 * All callbacks are synchronous. They must not retain command encoders, pass
	 * encoders, or resolved transient resources for asynchronous use.
	 *
	 * @param options - Logical frame index and optional submission hooks.
	 *
	 * @throws If no valid compiled plan exists, recording fails, a callback
	 * throws, the graph has been destroyed, or the same graph is already
	 * executing.
	 *
	 * @beta
	 */
	private executeCompiled(options: CompiledFrameExecuteOptions = {}, timing?: FrameGraphTimingMode): FrameGraphExecutionTiming | undefined {
		this.assertNotDestroyed();
		this.assertNotExecuting('execute');
		const plan = this.plan;
		const frameIndex = options.frameIndex ?? 0;
		assertNonNegativeSafeInteger(frameIndex, 'CompiledFrame.execute() frameIndex', { code: FRAME_GRAPH_ERROR_CODES.InvalidArgument, phase: 'execute' });
		const beforeSubmit = options.beforeSubmit;
		const afterSubmit = options.afterSubmit;
		for (const [name, callback] of [['beforeSubmit', beforeSubmit], ['afterSubmit', afterSubmit]] as const) {
			if (callback !== undefined && typeof callback !== 'function') {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidArgument,
					'CompiledFrame.execute() ' + name + ' must be a function when provided.',
					{ phase: 'execute', context: { parameter: name } });
			}
		}
		const cpuDurations = timing === 'cpu' || timing === 'both' ? new Float64Array(plan.nodes.length) : undefined;
		let cpuIndex = 0;
		const cpuStart = cpuDurations ? cpuClock.now() : 0;
		const resourceByLogicalId = new Map<number, GPUTexture | GPUBuffer>();
		const resourceByAllocationId = new Map<number, GPUTexture | GPUBuffer>();
		const textureViewCache = new Map<string, GPUTextureView>();
		const acquiredTransient: Array<{ resource: GPUTexture | GPUBuffer; key: string }> = [];
		const gpuDebugGroups = options.gpuDebugGroups === true ? plan.debugGroupByNodeId : undefined;
		let gpuTiming: ReturnType<typeof beginGpuTimingFrame> | undefined;

		this.runtime.isExecuting = true;
		try {
			this.pool.beginExecution();
			gpuTiming = timing === 'gpu' || timing === 'both'
				? beginGpuTimingFrame(this.gpuProfiler, plan.nodes, frameIndex)
				: undefined;
			for (const compiledResource of plan.resources) {
				const resource = compiledResource.resource;
				if (resource.physical) {
					resourceByLogicalId.set(resource.handle.id, resource.physical);
					continue;
				}
				const allocation = plan.physicalAllocations.get(resource.handle.id);
				if (!allocation) {
					continue;
				}
				const existing = resourceByAllocationId.get(allocation.id);
				if (existing) {
					resourceByLogicalId.set(resource.handle.id, existing);
					continue;
				}
				if (resource.handle.kind === 'texture') {
					const texture = this.pool.acquireTexture(
						resource.desc as TextureDesc,
						compiledResource.usage as GPUTextureUsageFlags,
						allocation.key,
						resource.scope,
					);
					resourceByAllocationId.set(allocation.id, texture);
					resourceByLogicalId.set(resource.handle.id, texture);
					acquiredTransient.push({ resource: texture, key: allocation.key });
				}
				else {
					const buffer = this.pool.acquireBuffer(
						resource.desc as BufferDesc,
						compiledResource.usage as GPUBufferUsageFlags,
						allocation.key,
						resource.scope,
					);
					resourceByAllocationId.set(allocation.id, buffer);
					resourceByLogicalId.set(resource.handle.id, buffer);
					acquiredTransient.push({ resource: buffer, key: allocation.key });
				}
			}

			const frameGraphSegmentCount = plan.frameGraphSegmentCount;
			let frameGraphSegmentIndex = 0;

			for (const segment of plan.executionSegments) {
				if (segment.kind === 'external-submission') {
					const node = segment.nodes[0];
					const start = cpuDurations ? cpuClock.now() : 0;
					this.executeExternalSubmission(node, {
						frameIndex,
						device: this.device,
						resourceByLogicalId,
						textureViewCache,
					});
					if (cpuDurations) cpuDurations[cpuIndex++] = Math.max(0, cpuClock.now() - start) * 1000;
					continue;
				}

				const commandEncoder = this.device.createCommandEncoder();
				let activeGroup: CompiledDebugGroup | undefined;
				for (const node of segment.nodes) {
					if (gpuDebugGroups) {
						const nextGroup = gpuDebugGroups.get(node.id);
						this.syncGpuDebugGroups(commandEncoder, activeGroup, nextGroup);
						activeGroup = nextGroup;
					}
					const start = cpuDurations ? cpuClock.now() : 0;
					this.executeNode(node, {
						frameIndex,
						device: this.device,
						commandEncoder,
						resourceByLogicalId,
						textureViewCache,
						gpuTimingQuery: gpuTiming?.frame?.queryByNodeId.get(node.id),
					});
					if (cpuDurations) cpuDurations[cpuIndex++] = Math.max(0, cpuClock.now() - start) * 1000;
				}
				if (gpuDebugGroups) {
					this.syncGpuDebugGroups(commandEncoder, activeGroup, undefined);
				}
				invokeSynchronousCallback('FrameGraph.beforeSubmit', beforeSubmit, {
					device: this.device,
					commandEncoder,
					frameIndex,
					segmentIndex: frameGraphSegmentIndex,
					segmentCount: frameGraphSegmentCount,
				});
				if (frameGraphSegmentIndex === frameGraphSegmentCount - 1) {
					resolveGpuTimingFrame(this.gpuProfiler, commandEncoder, gpuTiming?.frame);
				}
				this.device.queue.submit([commandEncoder.finish()]);
				frameGraphSegmentIndex++;
			}
			invokeSynchronousCallback('FrameGraph.afterSubmit', afterSubmit, { device: this.device, frameIndex });
			readGpuTimingFrame(this.gpuProfiler, gpuTiming?.frame);
		}
		catch (error) {
			abortGpuTimingFrame(this.gpuProfiler, gpuTiming?.frame);
			throw error;
		}
		finally {
			try {
				this.releaseTransientResources(acquiredTransient);
			}
			finally {
				this.runtime.isExecuting = false;
			}
		}
		const executionDurationMicros = cpuDurations ? Math.max(0, cpuClock.now() - cpuStart) * 1000 : 0;
		if (!timing) return undefined;
		return {
			frameIndex,
			cpu: cpuDurations ? {
				frameIndex, executionDurationMicros,
				nodes: plan.nodes.map((node, index) => ({ nodeId: node.id, kind: node.kind, label: node.label, durationMicros: cpuDurations[index]! })),
			} : undefined,
			gpu: gpuTiming?.promise,
		};
	}

	// Each group stores one parent link. Walk only the part of the path that changes.
	private syncGpuDebugGroups(
		encoder: GPUCommandEncoder,
		active: CompiledDebugGroup | undefined,
		next: CompiledDebugGroup | undefined,
	): void {
		if (active === next) return;
		const opening: CompiledDebugGroup[] = [];
		while (active !== next) {
			if (active && (!next || active.depth >= next.depth)) {
				encoder.popDebugGroup();
				active = active.parent;
			}
			else if (next) {
				opening.push(next);
				next = next.parent;
			}
		}
		for (let i = opening.length - 1; i >= 0; i--) encoder.pushDebugGroup(opening[i].label);
	}

	private releaseTransientResources(
		resources: readonly { readonly resource: GPUTexture | GPUBuffer; readonly key: string }[],
	): void {
		if (resources.length === 0) {
			return;
		}
		if (this.runtime.isDestroyed) {
			this.destroyTransientResources(resources);
			return;
		}
		this.pool.release(resources);
	}

	private destroyTransientResources(resources: readonly { readonly resource: GPUTexture | GPUBuffer }[]): void {
		for (const { resource } of resources) {
			resource.destroy();
		}
	}

	private executeExternalSubmission(
		node: InternalNode,
		options: {
			readonly frameIndex: number;
			readonly device: GPUDevice;
			readonly resourceByLogicalId: ReadonlyMap<number, GPUTexture | GPUBuffer>;
			readonly textureViewCache: Map<string, GPUTextureView>;
		},
	): void {
		if (node.kind !== 'external-submission' || !node.externalSubmit) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.MissingNodeExecutor,
				`External submission node "${node.label ?? node.id}" is missing its submit callback.`,
				{ phase: 'execute', nodeId: node.id },
			);
		}
		const ctx = this.createExecuteContext(node, { ...options, commandEncoder: undefined });
		try {
			invokeSynchronousCallback('FrameGraph.externalSubmit', node.externalSubmit, {
				frameIndex: ctx.frameIndex,
				device: ctx.device,
				unwrap: ctx.unwrap,
			}, node.id);
		}
		finally {
			ctx.invalidate();
		}
	}

	private executeNode(
		node: InternalNode,
		options: {
			readonly frameIndex: number;
			readonly device: GPUDevice;
			readonly commandEncoder: GPUCommandEncoder;
			readonly resourceByLogicalId: ReadonlyMap<number, GPUTexture | GPUBuffer>;
			readonly textureViewCache: Map<string, GPUTextureView>;
			readonly gpuTimingQuery?: GpuTimingNodeQuery;
		},
	): void {
		// A declaration-only command has no native pass to begin. Segment,
		// debug-group and timing bookkeeping still happens in the outer loop.
		if (node.kind === 'command' && !node.commandEncode) return;
		const baseContext = this.createExecuteContext(node, options);
		try {
			switch (node.kind) {
				case 'render': {
					const renderPass = options.commandEncoder.beginRenderPass(this.createRenderPassDescriptor(node, baseContext, options.gpuTimingQuery));
					try {
						invokeSynchronousCallback('FrameGraph.render encode', node.renderEncode, { frameIndex: baseContext.frameIndex, device: baseContext.device, pass: renderPass, unwrap: baseContext.unwrap }, node.id);
					}
					finally {
						renderPass.end();
					}
					return;
				}
				case 'compute': {
					const computePass = options.commandEncoder.beginComputePass(this.createComputePassDescriptor(node, options.gpuTimingQuery));
					try {
						invokeSynchronousCallback('FrameGraph.compute encode', node.computeEncode, { frameIndex: baseContext.frameIndex, device: baseContext.device, pass: computePass, unwrap: baseContext.unwrap }, node.id);
					}
					finally {
						computePass.end();
					}
					return;
				}
				case 'copy':
					this.executeCopyOperations(node, options.commandEncoder, baseContext);
					return;
				case 'clear-buffer':
					this.executeClearBufferOperations(node, options.commandEncoder, baseContext);
					return;
				case 'command':
					invokeSynchronousCallback('FrameGraph.command encode', node.commandEncode, { frameIndex: baseContext.frameIndex, device: baseContext.device, encoder: options.commandEncoder, unwrap: baseContext.unwrap }, node.id);
					return;
				case 'external-submission':
					throw new FrameGraphError(
						FRAME_GRAPH_ERROR_CODES.ExecutionDeclaration,
						`External submission node "${node.label ?? node.id}" cannot execute inside a FrameGraph command segment.`,
						{ phase: 'execute', nodeId: node.id },
					);
			}
		}
		finally {
			baseContext.invalidate();
		}
	}

	private createExecuteContext(
		node: InternalNode,
		options: {
			readonly frameIndex: number;
			readonly device: GPUDevice;
			readonly commandEncoder: GPUCommandEncoder | undefined;
			readonly resourceByLogicalId: ReadonlyMap<number, GPUTexture | GPUBuffer>;
			readonly textureViewCache: Map<string, GPUTextureView>;
		},
	): InternalExecuteContext {
		const canResolve = (handle: ResourceHandle) => node.accesses.some((access) => sameResource(access.resource, handle));
		const textureFor = (handle: TextureHandle): GPUTexture => {
			const texture = options.resourceByLogicalId.get(handle.id);
			if (!texture || !('createView' in texture)) {
				throw new FrameGraphError(
					FRAME_GRAPH_ERROR_CODES.ExecutionResourceUnavailable,
					`Texture "${handle.label ?? handle.id}" is not available during execute.`,
					{ phase: 'execute', nodeId: node.id, resourceId: handle.id },
				);
			}
			return texture;
		};

		const context: InternalExecuteContext = {
			frameIndex: options.frameIndex,
			device: options.device,
			commandEncoder: options.commandEncoder as GPUCommandEncoder,
			resolveTexture: (handle) => {
				const declared = node.accesses.some((entry) => (
					sameResource(entry.resource, handle)
					&& (entry.access === TextureAccess.CopySrc || entry.access === TextureAccess.CopyDst)
				));
				if (!declared) {
					throw new FrameGraphError(
						FRAME_GRAPH_ERROR_CODES.ExecutionDeclaration,
						`Texture "${handle.label ?? handle.id}" was not declared for copy access by node "${node.label ?? node.id}".`,
						{ phase: 'execute', nodeId: node.id, resourceId: handle.id, context: { access: 'copy' } },
					);
				}
				return textureFor(handle);
			},
			resolveTextureView: ((handle: TextureHandle | TextureViewHandle, access?: TextureViewAccess): GPUTextureView => {
				if (handle.kind === 'texture-view') {
					const view = this.plan.textureViews.get(handle.id);
					const declared = node.accesses.some((entry) => entry.textureView === handle);
					if (!view || !declared) {
						throw new FrameGraphError(
							FRAME_GRAPH_ERROR_CODES.ExecutionDeclaration,
							`Texture view "${handle.label ?? handle.id}" was not declared by node "${node.label ?? node.id}".`,
							{ phase: 'execute', nodeId: node.id, context: { resourceKind: 'texture-view' } },
						);
					}
					return this.materializeTextureView(
						textureFor(view.texture),
						view.descriptor,
						view.requiredUsage,
						`view:${handle.id}`,
						options.textureViewCache,
					);
				}
				if (access === undefined) {
					throw new FrameGraphError(
						FRAME_GRAPH_ERROR_CODES.ExecutionDeclaration,
						`Resolving raw texture "${handle.label ?? handle.id}" as a view requires its declared TextureAccess role.`,
						{ phase: 'execute', nodeId: node.id, resourceId: handle.id },
					);
				}
				const declared = node.accesses.find((entry) => (
					sameResource(entry.resource, handle)
						&& entry.access === access
						&& entry.textureView === undefined
						&& entry.textureViewDescriptor !== undefined
				));
				if (!declared?.textureViewDescriptor) {
					throw new FrameGraphError(
						FRAME_GRAPH_ERROR_CODES.ExecutionDeclaration,
						`Texture "${handle.label ?? handle.id}" was not declared with access "${access}" by node "${node.label ?? node.id}".`,
						{ phase: 'execute', nodeId: node.id, resourceId: handle.id, context: { access } },
					);
				}
				return this.materializeTextureView(
					textureFor(handle),
					declared.textureViewDescriptor,
					textureAccessUsage(access),
					`default:${handle.id}:${defaultViewRole(access)}`,
					options.textureViewCache,
				);
			}) as InternalExecuteContext['resolveTextureView'],
			resolveBuffer: (handle) => {
				if (!canResolve(handle)) {
					throw new FrameGraphError(
						FRAME_GRAPH_ERROR_CODES.ExecutionDeclaration,
						`Buffer "${handle.label ?? handle.id}" was not declared by node "${node.label ?? node.id}".`,
						{ phase: 'execute', nodeId: node.id, resourceId: handle.id },
					);
				}
				const buffer = options.resourceByLogicalId.get(handle.id);
				if (!buffer || 'createView' in buffer) {
					throw new FrameGraphError(
						FRAME_GRAPH_ERROR_CODES.ExecutionResourceUnavailable,
						`Buffer "${handle.label ?? handle.id}" is not available during execute.`,
						{ phase: 'execute', nodeId: node.id, resourceId: handle.id },
					);
				}
				return buffer;
			},
			...scopedUnwrap(node.id, node.label, <TUse extends ResourceUse>(use: TUse): UnwrappedResource<TUse> => {
				const internal = use as unknown as InternalUse;
				if (!node.uses.includes(internal)) {
					throw new FrameGraphError(
						FRAME_GRAPH_ERROR_CODES.ExecutionDeclaration,
						`Resource use was not declared by node "${node.label ?? node.id}".`,
						{ phase: 'execute', nodeId: node.id, resourceId: internal.handle.id },
					);
				}
				const access = internal.accesses[0];
				if (!access) {
					throw new FrameGraphError(
						FRAME_GRAPH_ERROR_CODES.Internal,
						`Resource use for node "${node.label ?? node.id}" has no normalized access.`,
						{ phase: 'execute', nodeId: node.id },
					);
				}
				if (internal.kind === 'buffer-use') {
					return context.resolveBuffer(internal.handle) as UnwrappedResource<TUse>;
				}
				if (internal.kind === 'texture-use' && (internal.access === TextureAccess.CopySrc || internal.access === TextureAccess.CopyDst)) {
					return context.resolveTexture(internal.handle) as UnwrappedResource<TUse>;
				}
				return (internal.kind === 'texture-view-use'
					? context.resolveTextureView(internal.handle)
					: context.resolveTextureView(internal.handle, internal.access as TextureViewAccess)) as UnwrappedResource<TUse>;
			}),
		};
		return context;
	}

	private createRenderPassDescriptor(
		node: InternalNodeOf<'render'>,
		ctx: InternalExecuteContext,
		gpuTimingQuery?: GpuTimingNodeQuery,
	): GPURenderPassDescriptor {
		const colorAttachments = node.renderPass.colorAttachments.map((attachment): GPURenderPassColorAttachment => ({
			view: attachment.textureView
				? ctx.resolveTextureView(attachment.textureView)
				: ctx.resolveTextureView(attachment.target, TextureAccess.ColorAttachmentWrite),
			resolveTarget: attachment.resolveTarget
				? (attachment.resolveTextureView
					? ctx.resolveTextureView(attachment.resolveTextureView)
					: ctx.resolveTextureView(attachment.resolveTarget, TextureAccess.ColorAttachmentWrite))
				: undefined,
			depthSlice: attachment.depthSlice,
			loadOp: attachment.loadOp,
			storeOp: attachment.storeOp,
			clearValue: attachment.clearValue,
		}));

		let depthStencilAttachment: GPURenderPassDepthStencilAttachment | undefined;
		const depth = node.renderPass.depthStencilAttachment;
		if (depth) {
			depthStencilAttachment = {
				view: depth.textureView
					? ctx.resolveTextureView(depth.textureView)
					: ctx.resolveTextureView(depth.target, depth.depthReadOnly ? TextureAccess.DepthRead : TextureAccess.DepthWrite),
				depthClearValue: depth.depthLoadOp === 'clear'
					? depth.depthClearValue
					: undefined,
				depthLoadOp: depth.depthLoadOp,
				depthStoreOp: depth.depthStoreOp,
				depthReadOnly: depth.depthReadOnly,
			};
		}

		const timestampWrites = gpuTimingTimestampWrites(this.gpuProfiler, gpuTimingQuery);
		const descriptor: GPURenderPassDescriptor = {
			label: node.label,
			colorAttachments,
			depthStencilAttachment,
			...(timestampWrites ? { timestampWrites } : {}),
		};
		if (node.renderPass.webgpuDescriptorEntries) {
			for (const [key, value] of node.renderPass.webgpuDescriptorEntries) {
				Object.defineProperty(descriptor, key, { value, enumerable: true, writable: true, configurable: true });
			}
		}
		return descriptor;
	}

	private createComputePassDescriptor(node: InternalNode, gpuTimingQuery?: GpuTimingNodeQuery): GPUComputePassDescriptor {
		const timestampWrites = gpuTimingTimestampWrites(this.gpuProfiler, gpuTimingQuery);
		return {
			label: node.label,
			...(timestampWrites ? { timestampWrites } : {}),
		};
	}

	private executeCopyOperations(node: InternalNodeOf<'copy'>, commandEncoder: GPUCommandEncoder, ctx: InternalExecuteContext): void {
		for (const operation of node.copyOperations) {
			switch (operation.type) {
				case 'texture-to-texture':
					commandEncoder.copyTextureToTexture(
						{ texture: ctx.resolveTexture(operation.source), mipLevel: operation.sourceMipLevel, origin: operation.sourceOrigin, aspect: operation.sourceAspect },
						{ texture: ctx.resolveTexture(operation.destination), mipLevel: operation.destinationMipLevel, origin: operation.destinationOrigin, aspect: operation.destinationAspect },
						operation.copySize,
					);
					break;
				case 'buffer-to-buffer':
					commandEncoder.copyBufferToBuffer(
						ctx.resolveBuffer(operation.source),
						operation.sourceOffset ?? 0,
						ctx.resolveBuffer(operation.destination),
						operation.destinationOffset ?? 0,
						operation.size,
					);
					break;
				case 'buffer-to-texture':
					commandEncoder.copyBufferToTexture(
						{ buffer: ctx.resolveBuffer(operation.source), ...operation.sourceLayout },
						{ texture: ctx.resolveTexture(operation.destination), mipLevel: operation.destinationMipLevel, origin: operation.destinationOrigin, aspect: operation.destinationAspect },
						operation.copySize,
					);
					break;
				case 'texture-to-buffer':
					commandEncoder.copyTextureToBuffer(
						{ texture: ctx.resolveTexture(operation.source), mipLevel: operation.sourceMipLevel, origin: operation.sourceOrigin, aspect: operation.sourceAspect },
						{ buffer: ctx.resolveBuffer(operation.destination), ...operation.destinationLayout },
						operation.copySize,
					);
					break;
			}
		}
	}

	private executeClearBufferOperations(node: InternalNodeOf<'clear-buffer'>, commandEncoder: GPUCommandEncoder, ctx: InternalExecuteContext): void {
		for (const operation of node.clearBufferOperations) {
			commandEncoder.clearBuffer(
				ctx.resolveBuffer(operation.target),
				operation.offset,
				operation.size,
			);
		}
	}

	private materializeTextureView(
		texture: GPUTexture,
		descriptor: GPUTextureViewDescriptor,
		usage: GPUTextureUsageFlags,
		cacheKey: string,
		cache: Map<string, GPUTextureView>,
	): GPUTextureView {
		const cached = cache.get(cacheKey);
		if (cached) {
			return cached;
		}
		const view = texture.createView({
			...descriptor,
			...(usage !== 0 ? { usage } : {}),
		});
		cache.set(cacheKey, view);
		return view;
	}

	private assertNotDestroyed(): void {
		if (this.runtime.isDestroyed) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.Destroyed,
				'FrameGraph has been destroyed.',
				{ phase: 'execute' },
			);
		}
	}

	private assertNotExecuting(operation: string): void {
		if (this.runtime.isMaintainingPool) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.ResourcePoolMaintenance,
				'Operation cannot run during resource pool maintenance.', { phase: 'execute', context: { operation } });
		}
		if (this.runtime.isExecuting) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.ConcurrentExecution,
				`CompiledFrame.${operation}() cannot be called while another CompiledFrame.execute() is running on the same FrameGraph runtime.`,
				{ phase: 'execute', context: { operation } },
			);
		}
	}
}

export class ReportedCompiledFrameImpl extends CompiledFrameImpl implements CompiledFrameWithReport {
	constructor(runtime: FrameGraphRuntimeState, plan: InternalCompiledPlan, readonly compilationReport: FrameGraphCompilationReport) {
		super(runtime, plan);
	}
}
