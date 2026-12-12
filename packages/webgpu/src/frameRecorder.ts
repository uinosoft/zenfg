import {
	BufferAccess, TextureAccess,
	type BufferUse, type TextureUse, type TextureViewUse, type TextureViewAccess,
	type BufferDesc, type BufferHandle, type BufferRange, type BufferUseOptions, type BufferWriteUseOptions,
	type ClearBufferNodeDesc, type CommandNodeDesc, type CompiledFrame, type CompiledFrameWithReport,
	type ComputePassNodeDesc, type CopyNodeDesc, type ExternalSubmissionNodeDesc, type FrameGraphRecorder,
	type FrameGraphCompilationReport, type GraphRootReason, type RenderPassNodeDesc, type ResourceAccess,
	type ResourceHandle, type ResourceUse, type TextureDesc, type TextureHandle, type TextureViewDesc,
	type TextureViewHandle, type WriteContents, type WriteUseOptions, type NormalizedTextureViewDesc,
	type ImportBufferOptions, type ImportTextureOptions, type ImportSwapchainTextureOptions, type TransientResourceOptions,
} from './types.ts';
import type {
	FrameGraphRuntimeState, InternalAccess, InternalClearBufferOperation, InternalNode, InternalNodeDesc,
	InternalResource, InternalTextureRegion, InternalTextureView, InternalUse,
} from './internalTypes.ts';
import { bufferAccessValues, textureAccessValues } from './formatCaps.ts';
import { snapshotTextureDescriptor, textureMipExtent, textureSizeTuple } from './resourceDescriptors.ts';
import { FRAME_GRAPH_ERROR_CODES, FrameGraphError } from './error.ts';
import { snapshotRenderPassDescriptorExtras } from './renderPassDescriptor.ts';
import { makeBufferHandle, makeTextureHandle, makeTextureViewHandle, isHandleOwnedBy } from './handles.ts';
import { assertResourcePoolScope } from './resourcePoolScope.ts';
import { bufferAccessMode, textureAccessMode, textureUsageFlag } from './usage.ts';
import {
	bufferTextureCopyFootprint, snapshotCopyOperation, textureCopyOverwritesSubresource, textureCopyIsEmpty, textureCopyRange,
} from './copyValidation.ts';
import { compileFrameGraph, normalizeTextureRootRange, type ResourceRootDeclaration } from './graphCompiler.ts';
import { fullTextureRegion, resolveBufferRange } from './resourceRanges.ts';
import { defaultViewRole, normalizeTextureView, type NormalizedTextureView, type TextureViewDefaultRole } from './textureViews.ts';
import {
	validateBufferDescriptor, validateReadbackBuffer, validateTextureDescriptor, validateTextureRegion, validateTextureViewDescriptor,
} from './descriptorValidation.ts';
import { assertSynchronousCallbackResult } from './synchronousCallbacks.ts';
import { CompiledFrameImpl, ReportedCompiledFrameImpl } from './compiledFrame.ts';

function snapshotColor(value: GPUColor | undefined, field: string): GPUColorDict | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (Symbol.iterator in Object(value)) {
		const values = Array.from(value as Iterable<number>);
		if (values.length !== 4) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidNodeOperation, `${field} iterable must contain exactly 4 values. Received ${values.length}.`, { phase: 'record' });
		}
		return { r: values[0], g: values[1], b: values[2], a: values[3] };
	}
	const color = value as GPUColorDict;
	return { r: color.r, g: color.g, b: color.b, a: color.a };
}

/** Single-use recording implementation created by `FrameGraph.beginFrame()`. */
export class FrameGraphRecorderImpl implements FrameGraphRecorder {
	private readonly recordingOwner = {};
	private nextResourceId = 1;
	private nextTextureViewId = 1;
	private nextNodeId = 1;
	private nextDebugGroupId = 1;
	private readonly resources = new Map<number, InternalResource>();
	private importedTextures = new WeakMap<GPUTexture, TextureHandle>();
	private importedBuffers = new WeakMap<GPUBuffer, BufferHandle>();
	private readonly textureViews = new Map<number, InternalTextureView>();
	private readonly nodes: InternalNode[] = [];
	private readonly rootResources = new Map<string, ResourceRootDeclaration>();
	private readonly debugGroups: FrameGraphCompilationReport['debugGroups'][number][] = [];
	private readonly debugGroupStack: number[] = [];
	private readonly nodeDebugGroupIds = new Map<number, number>();
	private readonly resourceDebugGroupIds = new Map<number, number>();
	private isConsumed = false;

	constructor(private readonly runtime: FrameGraphRuntimeState) {}

	/** Opens a distinct diagnostic-only recording group. */
	pushDebugGroup(label: string): void {
		this.assertCanMutate('pushDebugGroup');
		if (typeof label !== 'string') {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidDebugGroupLabel, 'FrameGraph debug group label must be a string.', { phase: 'record' });
		}
		const normalizedLabel = label.trim();
		if (normalizedLabel.length === 0) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidDebugGroupLabel, 'FrameGraph debug group label must not be empty.', { phase: 'record' });
		}
		const parentId = this.debugGroupStack.at(-1);
		const id = this.nextDebugGroupId++;
		this.debugGroups.push({ id, parentId, label: normalizedLabel });
		this.debugGroupStack.push(id);
	}

	/** Closes the innermost diagnostic recording group. */
	popDebugGroup(): void {
		this.assertCanMutate('popDebugGroup');
		if (this.debugGroupStack.pop() === undefined) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.DebugGroupStackUnderflow, 'FrameGraph debug group stack is empty.', { phase: 'record' });
		}
	}

	/** Runs synchronous recording work inside a distinct diagnostic-only group. */
	withDebugGroup<T>(
		label: string,
		record: () => (T extends PromiseLike<unknown> ? never : T),
	): T {
		this.pushDebugGroup(label);
		try {
			const result = record();
			assertSynchronousCallbackResult('FrameGraph.withDebugGroup()', result, 'record');
			return result;
		}
		finally {
			this.popDebugGroup();
		}
	}

	/**
	 * Registers a transient texture for the current recording.
	 *
	 * FrameGraph snapshots the descriptor, materializing its size and copying its
	 * alternate view-format list.
	 * It allocates the physical texture lazily during execution and may reuse a
	 * compatible pooled allocation whose compiled lifetime does not overlap.
	 *
	 * @param desc - Texture shape, format, and optional allocation usage.
	 * @returns A handle owned by this recording.
	 *
	 * @throws If the runtime has been destroyed or this recorder was consumed.
	 *
	 * @beta
	 */
	createTexture(desc: TextureDesc, options: TransientResourceOptions = {}): TextureHandle {
		this.assertCanMutate('createTexture');
		const scope = options.scope;
		if (scope !== undefined) assertResourcePoolScope(scope, this.runtime.scopeOwner);
		const registeredDesc = snapshotTextureDescriptor(desc);
		validateTextureDescriptor(registeredDesc);
		const handle = makeTextureHandle(this.nextResourceId++, registeredDesc.label, this.recordingOwner);
		this.resources.set(handle.id, {
			handle,
			origin: 'transient',
			scope,
			initialContents: 'undefined',
			desc: registeredDesc,
		});
		this.recordResourceDebugGroup(handle.id);
		return handle;
	}

	/**
	 * Returns the descriptor registered for a logical texture.
	 *
	 * The returned object is an independent snapshot of the registered descriptor.
	 * It is intended for recording-time decisions such as selecting compatible
	 * pipeline variants; mutating it does not change the graph declaration.
	 *
	 * @param handle - Texture handle from the current recording.
	 * @returns The read-only registered descriptor.
	 *
	 * @throws If the runtime is destroyed, this recorder was consumed, or the handle is unknown.
	 *
	 * @beta
	 */
	getTextureDesc(handle: TextureHandle): Readonly<TextureDesc> {
		this.assertCanMutate('getTextureDesc');
		return snapshotTextureDescriptor(this.resourceFor(handle).desc as TextureDesc);
	}

	/**
	 * Creates a recording-scoped logical view of a texture.
	 *
	 * Descriptor defaults follow `GPUTexture.createView()` and are normalized
	 * immediately. The view does not allocate a GPU object until execution.
	 *
	 * @param texture - Parent texture from the current recording.
	 * @param desc - Optional view format, dimension, aspect, and subresources.
	 * @returns A view handle owned by this recording.
	 *
	 * @throws If the runtime is destroyed, this recorder was consumed, or the parent
	 * texture is unknown.
	 *
	 * @beta
	 */
	createTextureView(texture: TextureHandle, desc?: TextureViewDesc): TextureViewHandle {
		this.assertCanMutate('createTextureView');
		const resource = this.resourceFor(texture);
		const normalized = normalizeTextureView(texture, resource.desc as TextureDesc, desc);
		const handle = makeTextureViewHandle(this.nextTextureViewId++, desc?.label, this.recordingOwner);
		this.textureViews.set(handle.id, {
			handle,
			texture,
			desc: normalized.desc,
			descriptor: normalized.descriptor,
			region: normalized.region,
		});
		return handle;
	}

	/**
	 * Returns the normalized descriptor of a logical texture view.
	 *
	 * @param handle - Texture view from the current recording.
	 * @returns Read-only normalized view metadata.
	 *
	 * @throws If the runtime is destroyed, this recorder was consumed, or the view handle is unknown.
	 *
	 * @beta
	 */
	getTextureViewDesc(handle: TextureViewHandle): Readonly<NormalizedTextureViewDesc> {
		this.assertCanMutate('getTextureViewDesc');
		return { ...this.textureViewFor(handle).desc };
	}

	/**
	 * Registers a transient buffer for the current recording.
	 *
	 * FrameGraph takes a shallow descriptor snapshot. It allocates the physical
	 * buffer lazily during execution and may reuse a compatible pooled allocation
	 * whose compiled lifetime does not overlap.
	 *
	 * @param desc - Buffer size and optional allocation usage.
	 * @returns A handle owned by this recording.
	 *
	 * @throws If the runtime has been destroyed or this recorder was consumed.
	 *
	 * @beta
	 */
	createBuffer(desc: BufferDesc, options: TransientResourceOptions = {}): BufferHandle {
		this.assertCanMutate('createBuffer');
		const scope = options.scope;
		if (scope !== undefined) assertResourcePoolScope(scope, this.runtime.scopeOwner);
		const registeredDesc = { ...desc };
		validateBufferDescriptor(registeredDesc, true);
		const handle = makeBufferHandle(this.nextResourceId++, registeredDesc.label, this.recordingOwner);
		this.resources.set(handle.id, {
			handle,
			origin: 'transient',
			scope,
			initialContents: 'undefined',
			desc: registeredDesc,
		});
		this.recordResourceDebugGroup(handle.id);
		return handle;
	}

	/**
	 * Returns the descriptor registered for a logical buffer.
	 *
	 * The returned object is an independent snapshot of the registered descriptor.
	 * For an imported buffer, its size and usage reflect the graph-visible values
	 * after applying `exposedSize` and `exposedUsage`. For a transient buffer whose
	 * usage is omitted, this method does not expose the usage derived later by
	 * compilation. Mutating the returned object does not change the graph
	 * declaration.
	 *
	 * @param handle - Buffer handle from the current recording.
	 * @returns The read-only registered descriptor.
	 *
	 * @throws If the runtime is destroyed, this recorder was consumed, or the handle is unknown.
	 *
	 * @beta
	 */
	getBufferDesc(handle: BufferHandle): Readonly<BufferDesc> {
		this.assertCanMutate('getBufferDesc');
		return { ...this.resourceFor(handle).desc as BufferDesc };
	}

	/**
	 * Imports a caller-owned texture into graph-visible data flow.
	 *
	 * FrameGraph neither creates nor destroys the physical texture. The texture
	 * must belong to this graph's device. Physical metadata is read from the
	 * native object. Optional exposed usage may narrow the graph-visible usage,
	 * and alternate view formats remain a caller-owned declaration.
	 *
	 * @param texture - Caller-owned physical texture.
	 * @param options - Optional graph-local label, alternate view formats, and exposed usage.
	 * Swapchain contents always begin undefined; `initialContents` is not accepted.
	 * @returns A handle owned by this recording.
	 *
	 * @throws If the runtime has been destroyed, this recorder was consumed, or the
	 * physical texture was already imported in the current recording.
	 *
	 * @beta
	 */
	importTexture(texture: GPUTexture, options: ImportTextureOptions = {}): TextureHandle {
		this.assertCanMutate('importTexture');
		this.assertTextureNotImported(texture, 'importTexture');
		const registeredDesc = this.importedTextureDescriptor(texture, options);
		validateTextureDescriptor(registeredDesc);
		const handle = makeTextureHandle(this.nextResourceId++, registeredDesc.label, this.recordingOwner);
		this.resources.set(handle.id, {
			handle,
			origin: 'imported',
			initialContents: options.initialContents ?? 'defined',
			desc: registeredDesc,
			physical: texture,
		});
		this.recordResourceDebugGroup(handle.id);
		this.importedTextures.set(texture, handle);
		return handle;
	}

	/**
	 * Imports the current swapchain texture.
	 *
	 * The caller owns acquisition and presentation lifecycle. FrameGraph does
	 * not destroy the texture. Register a newly acquired texture in each frame
	 * recording, use `markPresent()` to retain its producer, and execute the
	 * compiled frame while that borrowed texture remains current. Re-execution
	 * does not acquire or refresh the swapchain texture.
	 *
	 * @param texture - Current caller-owned swapchain texture.
	 * @param options - Optional graph-local label, alternate view formats, and exposed usage.
	 * @returns A swapchain handle owned by this recording.
	 *
	 * @throws If the runtime has been destroyed, this recorder was consumed, or the
	 * physical texture was already imported in the current recording.
	 *
	 * @beta
	 */
	importSwapchainTexture(texture: GPUTexture, options: ImportSwapchainTextureOptions = {}): TextureHandle {
		this.assertCanMutate('importSwapchainTexture');
		if (options === null || typeof options !== 'object' || Array.isArray(options)) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidArgument, 'FrameGraph.importSwapchainTexture() options must be an object.', { phase: 'record' });
		}
		if (Object.prototype.hasOwnProperty.call(options, 'initialContents')) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidArgument, 'importSwapchainTexture() does not accept initialContents; swapchain contents are always undefined.', { phase: 'record' });
		}
		this.assertTextureNotImported(texture, 'importSwapchainTexture');
		const registeredDesc = this.importedTextureDescriptor(texture, options);
		validateTextureDescriptor(registeredDesc);
		const handle = makeTextureHandle(this.nextResourceId++, registeredDesc.label, this.recordingOwner);
		this.resources.set(handle.id, {
			handle,
			origin: 'swapchain',
			initialContents: 'undefined',
			desc: registeredDesc,
			physical: texture,
		});
		this.recordResourceDebugGroup(handle.id);
		this.importedTextures.set(texture, handle);
		return handle;
	}

	/**
	 * Imports a caller-owned buffer into graph-visible data flow.
	 *
	 * FrameGraph neither creates nor destroys the physical buffer. The buffer
	 * must belong to this graph's device. Physical metadata is read from the
	 * native object. Optional exposed size and usage may narrow the graph-visible
	 * prefix and usage contract.
	 *
	 * @param buffer - Caller-owned physical buffer.
	 * @param options - Optional graph-local label, exposed prefix size, and exposed usage.
	 * @returns A handle owned by this recording.
	 *
	 * @throws If the runtime has been destroyed, this recorder was consumed, or the
	 * physical buffer was already imported in the current recording.
	 *
	 * @beta
	 */
	importBuffer(buffer: GPUBuffer, options: ImportBufferOptions = {}): BufferHandle {
		this.assertCanMutate('importBuffer');
		this.assertBufferNotImported(buffer);
		const registeredDesc: BufferDesc = {
			label: options.label ?? (buffer.label || undefined),
			size: options.exposedSize ?? buffer.size,
			usage: options.exposedUsage ?? buffer.usage,
		};
		validateBufferDescriptor(registeredDesc, false);
		const handle = makeBufferHandle(this.nextResourceId++, registeredDesc.label, this.recordingOwner);
		this.resources.set(handle.id, {
			handle,
			origin: 'imported',
			initialContents: options.initialContents ?? 'defined',
			desc: registeredDesc,
			physical: buffer,
		});
		this.recordResourceDebugGroup(handle.id);
		this.importedBuffers.set(buffer, handle);
		return handle;
	}

	use<TAccess extends TextureAccess>(resource: TextureHandle, access: TAccess, options?: WriteUseOptions): TextureUse<TAccess>;
	use<TAccess extends TextureViewAccess>(resource: TextureViewHandle, access: TAccess, options?: WriteUseOptions): TextureViewUse<TAccess>;
	use<TAccess extends BufferAccess>(resource: BufferHandle, access: TAccess, options?: BufferUseOptions | BufferWriteUseOptions): BufferUse<TAccess>;
	use(
		resource: TextureHandle | TextureViewHandle | BufferHandle,
		access: TextureAccess | BufferAccess,
		options?: WriteUseOptions | BufferUseOptions | BufferWriteUseOptions,
	): ResourceUse {
		this.assertCanMutate('use');
		if (resource.kind === 'texture-view') {
			this.textureViewFor(resource);
		}
		else {
			this.resourceFor(resource);
		}
		const mode = resource.kind === 'buffer'
			? bufferAccessMode(access as BufferAccess)
			: textureAccessMode(access as TextureAccess);
		const normalizedOptions = this.normalizeUseOptions(resource, mode, options);
		const descriptor = (resource.kind === 'buffer'
			? {
				resource,
				access: access as BufferAccess,
				bufferRange: normalizedOptions.range,
				contents: normalizedOptions.contents,
			}
			: {
				resource,
				access: access as TextureAccess,
				contents: normalizedOptions.contents,
			}) as ResourceAccess;
		const internal: InternalUse = {
			kind: resource.kind === 'buffer'
				? 'buffer-use'
				: resource.kind === 'texture-view' ? 'texture-view-use' : 'texture-use',
			access,
			owner: this.recordingOwner,
			handle: resource,
			accesses: this.createAccesses(descriptor),
		} as InternalUse;
		return internal as unknown as ResourceUse;
	}

	private normalizeUseOptions(
		resource: TextureHandle | TextureViewHandle | BufferHandle,
		mode: InternalAccess['mode'],
		options: WriteUseOptions | BufferUseOptions | BufferWriteUseOptions | undefined,
	): { readonly range?: BufferRange; readonly contents?: WriteContents } {
		const resourceId = resource.kind === 'texture-view' ? this.textureViewFor(resource).texture.id : resource.id;
		if (options === undefined) {
			if (mode === 'write') {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidAccess, 'FrameGraph.use() write access requires explicit contents: "overwrite" or "preserve".', { phase: 'record', resourceId });
			}
			return {};
		}
		if (options === null || typeof options !== 'object' || Array.isArray(options)) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidArgument, 'FrameGraph.use() options must be an object.', { phase: 'record', resourceId });
		}
		for (const key of Object.keys(options)) {
			const accepted = (key === 'range' && resource.kind === 'buffer')
				|| (key === 'contents' && mode === 'write');
			if (!accepted) {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidArgument, `FrameGraph.use() does not accept option "${key}" for this ${mode} access.`, { phase: 'record', resourceId });
			}
		}
		let range: BufferRange | undefined;
		if (resource.kind === 'buffer' && 'range' in options && options.range !== undefined) {
			if (options.range === null || typeof options.range !== 'object' || Array.isArray(options.range)) {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidArgument, 'FrameGraph.use() buffer range must be an object.', { phase: 'record', resourceId });
			}
			range = { ...options.range };
		}
		if (mode === 'read') {
			return { range };
		}
		if (!('contents' in options) || options.contents === undefined) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidAccess, 'FrameGraph.use() write access requires explicit contents: "overwrite" or "preserve".', { phase: 'record', resourceId });
		}
		const contents = options.contents;
		if (contents !== 'overwrite' && contents !== 'preserve') {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidAccess, `FrameGraph.use() write contents must be "overwrite" or "preserve", received "${String(contents)}".`, { phase: 'record', resourceId });
		}
		return { range, contents };
	}

	private importedTextureDescriptor(
		texture: GPUTexture,
		options: ImportTextureOptions,
	): TextureDesc {
		if ((texture.usage & textureUsageFlag('TRANSIENT_ATTACHMENT')) !== 0) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `Imported texture "${options.label ?? (texture.label || 'unlabeled')}" uses TRANSIENT_ATTACHMENT, which ZenFG does not support because Snapshot 1.2 cannot represent that usage flag.`, { phase: 'record' });
		}
		return {
			label: options.label ?? (texture.label || undefined),
			format: texture.format,
			viewFormats: options.viewFormats ? [...options.viewFormats] : undefined,
			size: [texture.width, texture.height, texture.depthOrArrayLayers],
			dimension: texture.dimension,
			mipLevelCount: texture.mipLevelCount,
			sampleCount: texture.sampleCount,
			usage: options.exposedUsage ?? texture.usage,
		};
	}

	private assertTextureNotImported(
		texture: GPUTexture,
		operation: 'importTexture' | 'importSwapchainTexture',
	): void {
		const existing = this.importedTextures.get(texture);
		if (!existing) {
			return;
		}
		const resource = this.resourceFor(existing);
		const firstOperation = resource.origin === 'swapchain'
			? 'importSwapchainTexture'
			: 'importTexture';
		throw new FrameGraphError(
			FRAME_GRAPH_ERROR_CODES.DuplicateImport,
			`FrameGraph.${operation}() cannot import GPUTexture "${texture.label || 'unlabeled'}" more than once in the same recording. It was already imported by FrameGraph.${firstOperation}() as texture "${existing.label ?? existing.id}". Reuse and pass the existing TextureHandle instead.`,
			{ phase: 'record', resourceId: existing.id, context: { operation, firstOperation } },
		);
	}

	private assertBufferNotImported(buffer: GPUBuffer): void {
		const existing = this.importedBuffers.get(buffer);
		if (!existing) {
			return;
		}
		throw new FrameGraphError(
			FRAME_GRAPH_ERROR_CODES.DuplicateImport,
			`FrameGraph.importBuffer() cannot import GPUBuffer "${buffer.label || 'unlabeled'}" more than once in the same recording. It was already imported as buffer "${existing.label ?? existing.id}". Reuse and pass the existing BufferHandle instead.`,
			{ phase: 'record', resourceId: existing.id, context: { operation: 'importBuffer' } },
		);
	}

	/**
	 * Adds a FrameGraph-owned render pass to the current recording.
	 *
	 * Color and depth attachment accesses are inferred from the attachment
	 * descriptors. Declare only additional graph-visible dependencies in
	 * `desc.uses`. The callback runs synchronously inside an active render
	 * pass during execution.
	 *
	 * @param desc - Render attachments, dependencies, and recording callback.
	 * @throws If the runtime is destroyed, this recorder was consumed, or attachment
	 * metadata or native descriptor extras are invalid.
	 *
	 * @beta
	 */
	render(desc: RenderPassNodeDesc): void {
		this.assertCanMutate('render');
		const webgpuDescriptorEntries = snapshotRenderPassDescriptorExtras(desc.webgpuDescriptor);
		const uses = this.internalUses(desc.uses);
		const accesses: InternalAccess[] = uses.flatMap((use) => use.accesses);
		const colorAttachments = (desc.colorAttachments ?? []).map((attachment, index) => {
			const view = this.resolveTextureViewBinding(attachment.target, 'color-attachment', attachment.depthSlice);
			const resolveView = attachment.resolveTarget
				? this.resolveTextureViewBinding(attachment.resolveTarget, 'resolve-target')
				: undefined;
			return {
				target: view.texture,
				textureView: view.textureView,
				loadOp: attachment.loadOp,
				storeOp: attachment.storeOp,
				clearValue: snapshotColor(
					attachment.clearValue,
					`Render node "${desc.label ?? 'unlabeled'}" color attachment ${index} clearValue`,
				),
				depthSlice: attachment.depthSlice,
				targetViewDescriptor: view.descriptor,
				textureRegion: view.region,
				...(resolveView ? {
					resolveTarget: resolveView.texture,
					resolveTextureView: resolveView.textureView,
					resolveTargetViewDescriptor: resolveView.descriptor,
					resolveTextureRegion: resolveView.region,
				} : {}),
			};
		});
		const depthStencilAttachment = desc.depthStencilAttachment
			? (() => {
				const view = this.resolveTextureViewBinding(desc.depthStencilAttachment.target, 'depth-attachment');
				return {
					target: view.texture,
					textureView: view.textureView,
					depthClearValue: desc.depthStencilAttachment.depthClearValue,
					depthLoadOp: desc.depthStencilAttachment.depthLoadOp,
					depthStoreOp: desc.depthStencilAttachment.depthStoreOp,
					depthReadOnly: desc.depthStencilAttachment.depthReadOnly,
					targetViewDescriptor: view.descriptor,
					textureRegion: view.region,
				};
			})()
			: undefined;

		for (const attachment of colorAttachments) {
			const region = attachment.textureRegion;
			accesses.push(this.createTextureAccess(
				attachment.target,
				TextureAccess.ColorAttachmentWrite,
				region,
				attachment.textureView,
				attachment.targetViewDescriptor,
				attachment.storeOp === 'store',
				attachment.loadOp === 'load' ? 'preserve' : 'overwrite',
			));
			if (attachment.resolveTarget) {
				accesses.push(this.createTextureAccess(
					attachment.resolveTarget,
					TextureAccess.ColorAttachmentWrite,
					attachment.resolveTextureRegion!,
					attachment.resolveTextureView,
					attachment.resolveTargetViewDescriptor,
					undefined,
					'overwrite',
				));
			}
		}

		const depth = depthStencilAttachment;
		if (depth) {
			const region = depth.textureRegion;
			if (depth.depthReadOnly) {
				accesses.push(this.createTextureAccess(
					depth.target,
					TextureAccess.DepthRead,
					region,
					depth.textureView,
					depth.targetViewDescriptor,
				));
			}
			else {
				accesses.push(this.createTextureAccess(
					depth.target,
					TextureAccess.DepthWrite,
					region,
					depth.textureView,
					depth.targetViewDescriptor,
					depth.depthStoreOp !== 'discard',
					depth.depthLoadOp === 'load' ? 'preserve' : 'overwrite',
				));
			}
		}

		this.addNode({
			kind: 'render',
			label: desc.label,
			accesses,
			uses,
			sideEffect: desc.sideEffect ?? false,
			renderPass: {
				colorAttachments,
				depthStencilAttachment,
				webgpuDescriptorEntries,
			},
			renderEncode: desc.encode,
		});
	}

	/**
	 * Adds a FrameGraph-owned compute pass to the current recording.
	 *
	 * The callback runs synchronously inside an active compute pass during
	 * execution. Every graph-visible resource it resolves or uses must be
	 * declared in `desc.uses`.
	 *
	 * @param desc - Compute dependencies and recording callback.
	 * @throws If the runtime has been destroyed or this recorder was consumed.
	 *
	 * @beta
	 */
	compute(desc: ComputePassNodeDesc): void {
		this.assertCanMutate('compute');
		const uses = this.internalUses(desc.uses);
		this.addNode({
			kind: 'compute',
			label: desc.label,
			accesses: uses.flatMap((use) => use.accesses),
			uses,
			sideEffect: desc.sideEffect ?? false,
			computeEncode: desc.encode,
		});
	}

	/**
	 * Adds declarative WebGPU copy commands to the current recording.
	 *
	 * Dependencies and exact ranges are derived from snapshots of the operations.
	 * Retained zero-sized copies remain executable for native validation but have
	 * no graph read or write effect.
	 * Non-empty buffer-texture copies require a known format footprint for buffer
	 * dependency tracking. Iterable texture extents and origins are materialized
	 * when this method is called.
	 * Texture-to-buffer copies preserve row/image padding in their buffer range;
	 * initialize undefined padding before copying when that range is observed.
	 *
	 * @param desc - Ordered copy operations.
	 * @throws If the runtime is destroyed, this recorder was consumed, a copy range
	 * is invalid, or a non-empty buffer-texture copy format has no known footprint.
	 *
	 * @beta
	 */
	copy(desc: CopyNodeDesc): void {
		this.assertCanMutate('copy');
		const resourceFor = (handle: ResourceHandle) => this.resourceFor(handle);
		const accesses: InternalAccess[] = [];
		const operations = desc.operations.map((operation, index) => snapshotCopyOperation(operation, index, resourceFor));
		const bufferCopyFootprints = operations.map((operation) => {
			switch (operation.type) {
				case 'buffer-to-texture':
					return bufferTextureCopyFootprint(resourceFor, operation.destination, operation.sourceLayout, operation.copySize);
				case 'texture-to-buffer':
					return bufferTextureCopyFootprint(resourceFor, operation.source, operation.destinationLayout, operation.copySize);
				default:
					return undefined;
			}
		});
		for (const [operationIndex, operation] of operations.entries()) {
			const graphEffect = operation.type === 'buffer-to-buffer'
				? operation.size !== 0
				: !textureCopyIsEmpty(operation.copySize);
			const textureCopyAccess = (
				handle: TextureHandle,
				access: TextureAccess,
				copySize: GPUExtent3D,
				mipLevel: number | undefined,
				origin: GPUOrigin3D | undefined,
				aspect: GPUTextureAspect | undefined,
				producesValue: boolean,
				contents?: WriteContents,
			) => this.createTextureAccess(
				handle,
				access,
				graphEffect ? textureCopyRange(resourceFor, handle, mipLevel, origin, copySize, aspect) : undefined,
				undefined,
				undefined,
				producesValue,
				contents,
				graphEffect,
			);
			switch (operation.type) {
				case 'texture-to-texture': {
					const contents = graphEffect && textureCopyOverwritesSubresource(resourceFor, operation.destination, operation.destinationMipLevel, operation.destinationOrigin, operation.copySize)
						? 'overwrite'
						: 'preserve';
					accesses.push(textureCopyAccess(operation.source, TextureAccess.CopySrc, operation.copySize, operation.sourceMipLevel, operation.sourceOrigin, operation.sourceAspect, false));
					accesses.push(textureCopyAccess(operation.destination, TextureAccess.CopyDst, operation.copySize, operation.destinationMipLevel, operation.destinationOrigin, operation.destinationAspect, graphEffect, contents));
					break;
				}
				case 'buffer-to-buffer':
					accesses.push(this.createAccess(
						{ resource: operation.source, access: BufferAccess.CopySrc, bufferRange: { offset: operation.sourceOffset ?? 0, size: operation.size } },
						false,
						graphEffect,
					));
					accesses.push(this.createAccess(
						{ resource: operation.destination, access: BufferAccess.CopyDst, bufferRange: { offset: operation.destinationOffset ?? 0, size: operation.size }, contents: 'overwrite' },
						undefined,
						graphEffect,
					));
					break;
				case 'buffer-to-texture': {
					const contents = graphEffect && textureCopyOverwritesSubresource(resourceFor, operation.destination, operation.destinationMipLevel, operation.destinationOrigin, operation.copySize)
						? 'overwrite'
						: 'preserve';
					accesses.push(this.createAccess(
						{ resource: operation.source, access: BufferAccess.CopySrc, bufferRange: bufferCopyFootprints[operationIndex]!.range },
						false,
						graphEffect,
					));
					accesses.push(textureCopyAccess(operation.destination, TextureAccess.CopyDst, operation.copySize, operation.destinationMipLevel, operation.destinationOrigin, operation.destinationAspect, graphEffect, contents));
					break;
				}
				case 'texture-to-buffer': {
					accesses.push(textureCopyAccess(operation.source, TextureAccess.CopySrc, operation.copySize, operation.sourceMipLevel, operation.sourceOrigin, operation.sourceAspect, false));
					accesses.push(this.createAccess(
						{ resource: operation.destination, access: BufferAccess.CopyDst, bufferRange: bufferCopyFootprints[operationIndex]!.range, contents: bufferCopyFootprints[operationIndex]!.tightlyPacked ? 'overwrite' : 'preserve' },
						undefined,
						graphEffect,
					));
					break;
				}
			}
		}
		this.addNode({
			kind: 'copy',
			label: desc.label,
			accesses,
			uses: [],
			sideEffect: desc.sideEffect ?? false,
			copyOperations: operations,
		});
	}

	/**
	 * Adds declarative buffer clear commands to the current recording.
	 *
	 * Clear operations derive `COPY_DST` accesses for their exact byte ranges.
	 * Operations are snapshotted when this method is called.
	 *
	 * @param desc - Ordered clear operations.
	 * @throws If the runtime is destroyed, this recorder was consumed, or a clear range
	 * is invalid.
	 *
	 * @beta
	 */
	clearBuffer(desc: ClearBufferNodeDesc): void {
		this.assertCanMutate('clearBuffer');
		const operations: InternalClearBufferOperation[] = [];
		const accesses: InternalAccess[] = [];
		for (const operation of desc.operations) {
			const range = this.bufferClearRange(operation.target, operation.offset ?? 0, operation.size);
			const snapshot: InternalClearBufferOperation = {
				target: operation.target,
				offset: range.offset,
				size: range.size!,
			};
			operations.push(snapshot);
			accesses.push(this.createAccess({
				resource: snapshot.target,
				access: BufferAccess.CopyDst,
				bufferRange: range,
				contents: 'overwrite',
			}));
		}
		this.addNode({
			kind: 'clear-buffer',
			label: desc.label,
			accesses,
			uses: [],
			sideEffect: desc.sideEffect ?? false,
			clearBufferOperations: operations,
		});
	}

	/**
	 * Adds caller-defined commands to a FrameGraph-owned command segment.
	 *
	 * Command nodes default to `sideEffect: true` because their behavior is
	 * opaque to the compiler. The callback is synchronous and receives the
	 * segment's FrameGraph-owned command encoder.
	 *
	 * @param desc - Declared dependencies and synchronous callback.
	 * @throws If the runtime has been destroyed or this recorder was consumed.
	 *
	 * @beta
	 */
	command(desc: CommandNodeDesc): void {
		this.assertCanMutate('command');
		const uses = this.internalUses(desc.uses);
		this.addNode({
			kind: 'command',
			label: desc.label,
			accesses: uses.flatMap((use) => use.accesses),
			uses,
			sideEffect: desc.sideEffect ?? true,
			commandEncode: desc.encode,
		});
	}

	/**
	 * Adds an opaque caller-owned queue submission node.
	 *
	 * When retained, FrameGraph submits preceding retained graph work before
	 * invoking the callback and records following work into a later command
	 * segment. This orders submissions without waiting for GPU completion. The
	 * callback must completely declare and synchronously enqueue all graph-visible
	 * work, including access to imported resources through external-owner
	 * references, and must not retain resolved transient resources. Opacity does
	 * not imply retention; external submissions independently default to a side
	 * effect.
	 *
	 * @param desc - Declared dependencies and caller-owned submission callback.
	 * @throws If the runtime has been destroyed or this recorder was consumed.
	 *
	 * @beta
	 */
	externalSubmission(desc: ExternalSubmissionNodeDesc): void {
		this.assertCanMutate('externalSubmission');
		const uses = this.internalUses(desc.uses);
		this.addNode({
			kind: 'external-submission',
			label: desc.label,
			accesses: uses.flatMap((use) => use.accesses),
			uses,
			sideEffect: desc.sideEffect ?? true,
			externalSubmit: desc.submit,
		});
	}

	/**
	 * Retains the final producer visible for an imported swapchain texture at the
	 * end of recording.
	 *
	 * The marker does not present the surface or add WebGPU usage flags.
	 *
	 * @param resource - Handle returned by `importSwapchainTexture()`.
	 *
	 * @throws If the runtime is destroyed or this recorder was consumed, the handle is
	 * unknown, or the texture was not imported as a swapchain texture.
	 *
	 * @beta
	 */
	markPresent(resource: TextureHandle): void {
		this.assertCanMutate('markPresent');
		const internal = this.resourceFor(resource);
		if (internal.origin !== 'swapchain') {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidRoot, 'Present can only be marked on a swapchain texture.', { phase: 'record', resourceId: resource.id });
		}
		this.addRootResource(resource, 'present');
	}

	/**
	 * Marks the final logical value visible for a resource at the end of recording
	 * as a required graph output.
	 *
	 * This marker only retains the value's visible producers. It does not return,
	 * unwrap, transfer ownership of, or extend the execution lifetime of a
	 * transient physical resource. Post-execution access requires caller-owned
	 * imported storage.
	 *
	 * @param resource - Current-recording texture or buffer handle.
	 *
	 * @throws If the runtime is destroyed or this recorder was consumed, or the handle is
	 * unknown.
	 *
	 * @beta
	 */
	markOutput(resource: ResourceHandle | TextureViewHandle): void;
	markOutput(buffer: BufferHandle, range: BufferRange): void;
	markOutput(resource: ResourceHandle | TextureViewHandle, range?: BufferRange): void {
		this.assertCanMutate('markOutput');
		this.addRootResource(resource, 'output', range);
	}

	/**
	 * Retains the final producer of imported state that remains observable after
	 * this frame, for example temporal history consumed by a later recording.
	 *
	 * @throws If the resource is not caller-owned imported storage.
	 *
	 * @beta
	 */
	markPersistentState(resource: ResourceHandle | TextureViewHandle): void;
	markPersistentState(buffer: BufferHandle, range: BufferRange): void;
	markPersistentState(resource: ResourceHandle | TextureViewHandle, range?: BufferRange): void {
		this.assertCanMutate('markPersistentState');
		const internal = this.resourceFor(resource.kind === 'texture-view' ? this.textureViewFor(resource).texture : resource);
		if (internal.origin !== 'imported') {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidRoot, 'Persistent state can only be marked on an imported resource.', { phase: 'record', resourceId: internal.handle.id });
		}
		this.addRootResource(resource, 'persistent-state', range);
	}

	/**
	 * Retains the final producer visible for a caller-owned, map-readable staging
	 * buffer at the end of recording.
	 *
	 * The buffer must be registered with `importBuffer()` and expose exactly
	 * `COPY_DST | MAP_READ`. FrameGraph records and submits graph work but does
	 * not map the buffer, wait for GPU completion, or manage reuse while mapping;
	 * readback consumption and lifetime remain caller-owned after submission.
	 *
	 * @param resource - Caller-owned imported staging-buffer handle.
	 *
	 * @throws If the runtime is destroyed or this recorder was consumed, the handle is
	 * unknown, the buffer is transient, or its exposed usage does not satisfy the
	 * readback contract.
	 *
	 * @beta
	 */
	markReadback(resource: BufferHandle, range?: BufferRange): void {
		this.assertCanMutate('markReadback');
		const internal = this.resourceFor(resource);
		validateReadbackBuffer(internal);
		this.addRootResource(resource, 'readback', range);
	}

	/**
	 * Retains the final resource producer visible at the end of recording for
	 * external GPU debugging or capture.
	 *
	 * This marker does not copy, map, or otherwise expose the physical resource.
	 *
	 * @param resource - Current-recording texture or buffer handle.
	 *
	 * @throws If the runtime is destroyed or this recorder was consumed, or the handle is
	 * unknown.
	 *
	 * @beta
	 */
	markDebugCapture(resource: ResourceHandle | TextureViewHandle): void;
	markDebugCapture(buffer: BufferHandle, range: BufferRange): void;
	markDebugCapture(resource: ResourceHandle | TextureViewHandle, range?: BufferRange): void {
		this.assertCanMutate('markDebugCapture');
		this.addRootResource(resource, 'debug-capture', range);
	}

	/**
	 * Validates and compiles the current recording without executing GPU work.
	 *
	 * Compilation culls unreachable work, preserves recording order among retained
	 * nodes, derives usage flags, calculates lifetimes, and plans transient aliasing.
	 * It atomically consumes this recorder whether compilation succeeds or fails.
	 *
	 * Node recording order determines logical resource value visibility. Handles
	 * identify stable logical resources rather than value versions. A
	 * transient read or preserving write must be fully covered by producing
	 * writes recorded before that node; compilation does not bind it to a later
	 * write. Imported resources begin with their caller-owned external value.
	 *
	 * The public diagnostic report projection is built only when `report: true`
	 * is requested.
	 *
	 * @throws If declarations violate FrameGraph graph, usage-contract, format-category,
	 * range, or texture-version constraints, if the runtime was destroyed, or if this
	 * recorder was already consumed. Native WebGPU descriptor and command validation
	 * remains the responsibility of the WebGPU implementation.
	 *
	 * @beta
	 */
	compile(): CompiledFrame;
	compile(options: { readonly report?: false }): CompiledFrame;
	compile(options: { readonly report: true }): CompiledFrameWithReport;
	compile(options: { readonly report?: boolean } = {}): CompiledFrame | CompiledFrameWithReport {
		this.assertCanMutate('compile');
		this.isConsumed = true;
		try {
			if (this.debugGroupStack.length > 0) {
				const groupId = this.debugGroupStack.at(-1)!;
				const group = this.debugGroups.find((candidate) => candidate.id === groupId);
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.UnclosedDebugGroup, `FrameGraph cannot compile with unclosed debug group "${group?.label ?? groupId}".`, { phase: 'compile', context: { groupId } });
			}
			const { plan, report } = compileFrameGraph({
				nodes: this.nodes,
				resources: this.resources,
				textureViews: this.textureViews,
				rootResources: this.rootResources,
				debugGroups: this.debugGroups,
				nodeDebugGroupIds: this.nodeDebugGroupIds,
				resourceDebugGroupIds: this.resourceDebugGroupIds,
				report: options.report === true,
			});
			return report
				? new ReportedCompiledFrameImpl(this.runtime, plan, report)
				: new CompiledFrameImpl(this.runtime, plan);
		}
		finally {
			this.releaseRecordingState();
		}
	}

	private releaseRecordingState(): void {
		this.resources.clear();
		this.textureViews.clear();
		this.importedTextures = new WeakMap<GPUTexture, TextureHandle>();
		this.importedBuffers = new WeakMap<GPUBuffer, BufferHandle>();
		this.nodes.length = 0;
		this.rootResources.clear();
		this.debugGroups.length = 0;
		this.debugGroupStack.length = 0;
		this.nodeDebugGroupIds.clear();
		this.resourceDebugGroupIds.clear();
	}

	private addNode(desc: InternalNodeDesc): void {
		for (const access of desc.accesses) this.resourceFor(access.resource);
		const id = this.nextNodeId++;
		const debugGroupId = this.debugGroupStack.at(-1);
		if (debugGroupId !== undefined) this.nodeDebugGroupIds.set(id, debugGroupId);
		// Keep report order stable. Dependency analysis resolves all consumers before writes.
		const accesses = [
			...desc.accesses.filter((access) => access.mode === 'read'),
			...desc.accesses.filter((access) => access.mode === 'write'),
		];
		this.nodes.push({ ...desc, id, accesses });
	}

	private internalUses(uses: readonly ResourceUse[] | undefined): InternalUse[] {
		const result = (uses ?? []).map((use) => use as unknown as InternalUse);
		for (let index = 0; index < result.length; index++) {
			const use = result[index];
			if (use.owner !== this.recordingOwner || !Array.isArray(use.accesses)) {
				throw new FrameGraphError(
					FRAME_GRAPH_ERROR_CODES.ForeignHandle,
					'Resource use does not belong to the current FrameGraph recording.',
					{ phase: 'record', context: { resourceKind: use.kind } },
				);
			}
			if (result.indexOf(use) !== index) {
				throw new FrameGraphError(
					FRAME_GRAPH_ERROR_CODES.DuplicateResourceUse,
					'A node cannot declare the same resource use token more than once.',
					{ phase: 'record', context: { resourceKind: use.kind } },
				);
			}
		}
		return result;
	}

	private createAccess(access: ResourceAccess, producesValue?: boolean, graphEffect = true): InternalAccess {
		const mode = this.accessMode(access);
		const contents = mode === 'write' ? access.contents : undefined;
		if (mode === 'write' && contents === undefined) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.Internal, 'Internal FrameGraph write access requires explicit contents.', { phase: 'record' });
		}
		if (access.resource.kind === 'texture-view') {
			if (access.access === TextureAccess.CopySrc || access.access === TextureAccess.CopyDst) {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidAccess, 'Texture views cannot be used for copy access.', { phase: 'record', resourceId: this.textureViewFor(access.resource as unknown as TextureViewHandle).texture.id });
			}
			const view = this.textureViewFor(access.resource);
			return this.createTextureAccess(
				view.texture,
				access.access as TextureAccess,
				view.region,
				view.handle,
				view.descriptor,
				producesValue,
				access.contents,
				graphEffect,
			);
		}
		if (access.resource.kind === 'texture') {
			if (access.access === TextureAccess.CopySrc || access.access === TextureAccess.CopyDst) {
				return this.createTextureAccess(
					access.resource,
					access.access,
					fullTextureRegion(this.resourceFor(access.resource).desc as TextureDesc, access.access),
					undefined,
					undefined,
					producesValue,
					access.contents,
					graphEffect,
				);
			}
			const textureAccess = access.access as TextureAccess;
			const view = this.resolveTextureViewBinding(access.resource, defaultViewRole(textureAccess));
			return this.createTextureAccess(
				access.resource,
				textureAccess,
				view.region,
				undefined,
				view.descriptor,
				producesValue,
				access.contents,
			);
		}
		return {
			resource: access.resource as BufferHandle,
			access: access.access as BufferAccess,
			bufferRange: 'bufferRange' in access ? access.bufferRange : undefined,
			mode,
			consumesPreviousValue: graphEffect && (mode === 'read' || contents === 'preserve'),
			producesValue: graphEffect && (producesValue ?? mode === 'write'),
			graphEffect,
			contents,
		};
	}

	private createAccesses(access: ResourceAccess, producesValue?: boolean): InternalAccess[] {
		const internal = this.createAccess(access, producesValue);
		if (
			internal.resource.kind !== 'texture'
			|| !internal.textureRegion
			|| internal.textureRegion.mipLevelCount === 1
		) {
			return [internal];
		}
		const desc = this.resourceFor(internal.resource).desc as TextureDesc;
		const { baseMipLevel, mipLevelCount } = internal.textureRegion;
		// Invalid views are diagnosed by compile-time validation before range expansion.
		if (desc.dimension !== '3d' || !Number.isInteger(mipLevelCount) || mipLevelCount < 1
			|| !Number.isInteger(baseMipLevel) || baseMipLevel < 0 || baseMipLevel + mipLevelCount > (desc.mipLevelCount ?? 1)) {
			return [internal];
		}
		const [, , baseDepth] = textureSizeTuple(desc.size);
		return Array.from({ length: mipLevelCount }, (_, offset) => {
			const mipLevel = baseMipLevel + offset;
			return {
				...internal,
				textureRegion: {
					...internal.textureRegion!,
					baseMipLevel: mipLevel,
					mipLevelCount: 1,
					baseDepthSlice: 0,
					depthSliceCount: textureMipExtent(baseDepth, mipLevel),
				},
			};
		});
	}

	private createTextureAccess(
		resource: TextureHandle,
		access: TextureAccess,
		textureRegion: InternalTextureRegion | undefined,
		textureView?: TextureViewHandle,
		textureViewDescriptor?: GPUTextureViewDescriptor,
		producesValue?: boolean,
		contents?: WriteContents,
		graphEffect = true,
	): InternalAccess {
		const mode = textureAccessMode(access);
		const normalizedContents = mode === 'write' ? contents : undefined;
		if (mode === 'write' && normalizedContents === undefined) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.Internal, 'Internal FrameGraph texture write access requires explicit contents.', { phase: 'record' });
		}
		return {
			resource,
			access,
			mode,
			consumesPreviousValue: graphEffect && (mode === 'read' || normalizedContents === 'preserve'),
			producesValue: graphEffect && (producesValue ?? mode === 'write'),
			graphEffect,
			contents: normalizedContents,
			textureView,
			textureViewDescriptor,
			textureRegion,
		};
	}

	private accessMode(access: ResourceAccess): InternalAccess['mode'] {
		if (access.resource.kind === 'texture' || access.resource.kind === 'texture-view') {
			if (!textureAccessValues.has(access.access)) {
				throw new FrameGraphError(
					FRAME_GRAPH_ERROR_CODES.InvalidAccess,
					`Texture cannot use BufferAccess. Resource "${access.resource.label ?? access.resource.id}" declares invalid texture access "${access.access}".`,
					{ phase: 'record', resourceId: access.resource.kind === 'texture-view' ? this.textureViewFor(access.resource).texture.id : access.resource.id, context: { access: access.access, resourceKind: access.resource.kind } },
				);
			}
			return textureAccessMode(access.access as TextureAccess);
		}
		if (!bufferAccessValues.has(access.access)) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.InvalidAccess,
				`Buffer resources cannot use TextureAccess. Resource "${access.resource.label ?? access.resource.id}" declares invalid buffer access "${access.access}".`,
				{ phase: 'record', resourceId: access.resource.id, context: { access: access.access, resourceKind: access.resource.kind } },
			);
		}
		return bufferAccessMode(access.access as BufferAccess);
	}

	private resolveTextureViewBinding(
		handle: TextureHandle | TextureViewHandle,
		role: TextureViewDefaultRole,
		depthSlice?: number,
	): NormalizedTextureView & { readonly texture: TextureHandle; readonly textureView?: TextureViewHandle } {
		const resolved = handle.kind === 'texture-view'
			? (() => {
				const view = this.textureViewFor(handle);
				return {
					desc: view.desc,
					descriptor: view.descriptor,
					region: view.region,
					texture: view.texture,
					textureView: view.handle,
				};
			})()
			: {
				...normalizeTextureView(handle, this.resourceFor(handle).desc as TextureDesc, undefined, role),
				texture: handle,
			};
		if (resolved.desc.dimension !== '3d' || depthSlice === undefined) {
			return resolved;
		}
		return {
			...resolved,
			region: {
				...resolved.region,
				baseDepthSlice: depthSlice,
				depthSliceCount: 1,
			},
		};
	}

	private textureViewFor(handle: TextureViewHandle): InternalTextureView {
		if (!isHandleOwnedBy(handle, this.recordingOwner)) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.ForeignHandle,
				`Texture view handle "${handle.label ?? handle.id}" does not belong to the current FrameGraph recording.`,
				{ phase: 'record', context: { resourceKind: 'texture-view', handleId: handle.id } },
			);
		}
		const view = this.textureViews.get(handle.id);
		if (!view) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.InvalidTextureView,
				`Unknown texture view "${handle.label ?? handle.id}".`,
				{ phase: 'record', context: { resourceKind: 'texture-view', handleId: handle.id } },
			);
		}
		if (view.handle !== handle) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.ForeignHandle,
				`Texture view handle "${handle.label ?? handle.id}" does not belong to the current FrameGraph recording.`,
				{ phase: 'record', context: { resourceKind: 'texture-view', handleId: handle.id } },
			);
		}
		return view;
	}

	private bufferClearRange(handle: BufferHandle, offset: GPUSize64, size: GPUSize64 | undefined): BufferRange {
		const desc = this.resourceFor(handle).desc as BufferDesc;
		return {
			offset,
			size: size ?? desc.size - Number(offset),
		};
	}

	private resourceFor(handle: ResourceHandle): InternalResource {
		if (!isHandleOwnedBy(handle, this.recordingOwner)) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.ForeignHandle,
				`${handle.kind === 'texture' ? 'Texture' : 'Buffer'} handle "${handle.label ?? handle.id}" does not belong to the current FrameGraph recording.`,
				{ phase: 'record', resourceId: handle.id, context: { resourceKind: handle.kind } },
			);
		}
		const resource = this.resources.get(handle.id);
		if (!resource) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.UnknownHandle,
				`Unknown ${handle.kind} resource "${handle.label ?? handle.id}".`,
				{ phase: 'record', resourceId: handle.id, context: { resourceKind: handle.kind } },
			);
		}
		if (resource.handle !== handle) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.ForeignHandle,
				`${handle.kind === 'texture' ? 'Texture' : 'Buffer'} handle "${handle.label ?? handle.id}" does not belong to the current FrameGraph recording.`,
				{ phase: 'record', resourceId: handle.id, context: { resourceKind: handle.kind } },
			);
		}
		return resource;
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

	private assertCanMutate(operation: string): void {
		this.assertNotDestroyed('record');
		if (this.isConsumed) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.RecorderConsumed,
				`FrameGraphRecorder.${operation}() cannot be called after compile() consumed the recording.`,
				{ phase: 'record', context: { operation } },
			);
		}
	}

	private addRootResource(target: ResourceHandle | TextureViewHandle, reason: Exclude<GraphRootReason, 'side-effect'>, bufferRange?: BufferRange): void {
		const view = target.kind === 'texture-view' ? this.textureViewFor(target) : undefined;
		const handle = view?.texture ?? target as ResourceHandle;
		const resource = this.resourceFor(handle);
		let range: ResourceRootDeclaration['range'];
		if (handle.kind === 'buffer') {
			const resolved = resolveBufferRange((value) => this.resourceFor(value), handle, bufferRange);
			const size = (resource.desc as BufferDesc).size;
			if (!Number.isSafeInteger(resolved.offset) || !Number.isSafeInteger(resolved.size) || resolved.offset < 0 || resolved.size <= 0 || resolved.offset + resolved.size > size) {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidBufferRange, 'Root buffer range must be non-empty and within the resource.', { phase: 'record', resourceId: handle.id, context: { range: resolved } });
			}
			range = { kind: 'buffer', ...resolved };
		} else {
			if (bufferRange !== undefined) throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidRoot, 'Buffer ranges cannot select texture roots.', { phase: 'record', resourceId: handle.id });
			if (view) {
				validateTextureRegion(resource.desc as TextureDesc, view.texture, view.region);
				validateTextureViewDescriptor(resource.desc as TextureDesc, view.texture, view.desc, view.region);
			}
			range = normalizeTextureRootRange(resource.desc as TextureDesc, view?.region);
		}
		const root = { resourceId: handle.id, reason, range };
		this.rootResources.set(JSON.stringify(root), root);
	}

	private recordResourceDebugGroup(resourceId: number): void {
		const debugGroupId = this.debugGroupStack.at(-1);
		if (debugGroupId !== undefined) {
			this.resourceDebugGroupIds.set(resourceId, debugGroupId);
		}
	}
}
