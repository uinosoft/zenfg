import { validateCopyNodeDescriptor } from './copyValidation.ts';
import { formatUsageFlags, validateTextureRegion, validateTextureViewDescriptor } from './descriptorValidation.ts';
import { FRAME_GRAPH_ERROR_CODES, FrameGraphError } from './error.ts';
import { getTextureFormatInfo, isDepthFormat } from './formatCaps.ts';
import type { GraphCompilerInput } from './graphCompiler.ts';
import { sameResource } from './handles.ts';
import type {
	CompiledTextureView, InternalAccess, InternalNode, InternalNodeOf, InternalResource, ResourceResolver,
} from './internalTypes.ts';
import { assertNonNegativeSafeInteger } from './numericValidation.ts';
import { bufferPoolKey, texturePoolKey } from './resourceDescriptors.ts';
import { scopedPoolKey } from './resourcePoolScope.ts';
import { resolveBufferRange, resolveTextureAccessRange, textureRegionsOverlap } from './resourceRanges.ts';
import { TextureAccess, type BufferAccess, type BufferDesc, type BufferHandle, type BufferRange, type ResourceHandle, type TextureDesc } from './types.ts';
import { bufferAccessUsage, bufferUsageFlag, textureAccessUsage, textureUsageFlag } from './usage.ts';

/** Validation and inferred usage are scoped to a single compilation. */
export class GraphValidation {
	private readonly requiredUsage = new Map<number, number>();
	readonly retainedViews = new Map<number, CompiledTextureView>();

	constructor(private readonly input: GraphCompilerInput) {}

	readonly resourceFor: ResourceResolver = (handle) => {
		const resource = this.input.resources.get(handle.id);
		if (resource?.handle !== handle) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.ForeignHandle, 'Resource handle does not belong to this recording.', { phase: 'compile', resourceId: handle.id });
		}
		return resource;
	};

	accumulateRetainedUsage(access: InternalAccess): void {
		const id = access.resource.id;
		const usage = access.resource.kind === 'texture'
			? textureAccessUsage(access.access as TextureAccess)
			: bufferAccessUsage(access.access as BufferAccess);
		this.requiredUsage.set(id, (this.requiredUsage.get(id) ?? 0) | usage);
		if (access.textureView) {
			const viewId = access.textureView.id;
			const { texture, descriptor } = this.input.textureViews.get(viewId)!;
			const previous = this.retainedViews.get(viewId)?.requiredUsage ?? 0;
			this.retainedViews.set(viewId, { texture, descriptor, requiredUsage: previous | usage });
		}
	}

	private usageFor(resource: InternalResource): number {
		return this.requiredUsage.get(resource.handle.id) ?? 0;
	}

	validateAccess(access: InternalAccess, node: InternalNode): InternalResource {
		// Compile-time validation covers resource semantics. Access kind was already
		// validated when the internal access edge was recorded.
		const resource = this.resourceFor(access.resource);
		if (access.graphEffect === false) return resource;
		if (access.resource.kind === 'texture') {
			validateTextureRegion(resource.desc as TextureDesc, access.resource, access.textureRegion!, node);
			const textureAccess = access.access as TextureAccess;
			const format = access.textureView
				? this.input.textureViews.get(access.textureView.id)!.desc.format
				: (resource.desc as TextureDesc).format;
			const formatKind = getTextureFormatInfo(format).kind;
			const depthFormat = formatKind === 'depth'
				|| formatKind === 'depth-stencil'
				|| formatKind === 'stencil';
			if ((textureAccess === TextureAccess.DepthRead || textureAccess === TextureAccess.DepthWrite) && !depthFormat) {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.UnsupportedTextureFormatUsage, `Node "${node.label ?? node.id}" declares texture "${access.resource.label ?? access.resource.id}" access "${textureAccess}" with format "${format}". Depth attachment access requires a depth or depth-stencil format.`, { phase: 'compile', nodeId: node.id, resourceId: access.resource.id });
			}
			if (textureAccess === TextureAccess.ColorAttachmentWrite && depthFormat) {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.UnsupportedTextureFormatUsage, `Node "${node.label ?? node.id}" declares texture "${access.resource.label ?? access.resource.id}" access "${textureAccess}" with depth format "${format}". ColorAttachment access requires a color format.`, { phase: 'compile', nodeId: node.id, resourceId: access.resource.id });
			}
			if (access.textureViewDescriptor) {
				validateTextureViewDescriptor(resource.desc as TextureDesc, access.resource, access.textureViewDescriptor, access.textureRegion!, textureAccess, node);
			}
			return resource;
		}
		if (access.bufferRange) {
			this.validateBufferAccessRange(access.resource, access.bufferRange, node);
		}
		return resource;
	}

	validateDeclaredUsage(): void {
		for (const resource of this.input.resources.values()) {
			const declaredUsage = resource.desc.usage;
			const missingUsage = this.usageFor(resource) & ~(declaredUsage ?? 0);
			if (declaredUsage !== undefined && missingUsage !== 0) {
				throw this.missingDeclaredUsageError('Resource', resource, declaredUsage, missingUsage);
			}
			if (resource.origin !== 'transient') {
				this.validateImportedDescriptor(resource);
				if (missingUsage !== 0) {
					throw this.missingDeclaredUsageError('Imported resource', resource, declaredUsage ?? 0, missingUsage);
				}
			}
			else if (this.usageFor(resource) !== 0) {
				this.validateTransientAllocationUsage(resource);
			}
		}
	}

	private validateTransientAllocationUsage(resource: InternalResource): void {
		const usage = this.effectiveResourceUsage(resource);
		const prefix = `${resource.handle.kind === 'texture' ? 'Texture' : 'Buffer'} descriptor "${resource.handle.label ?? resource.handle.id}"`;
		if (resource.handle.kind === 'buffer') {
			const mapRead = bufferUsageFlag('MAP_READ');
			const mapWrite = bufferUsageFlag('MAP_WRITE');
			const copySrc = bufferUsageFlag('COPY_SRC');
			const copyDst = bufferUsageFlag('COPY_DST');
			if ((usage & mapRead) !== 0 && (usage & ~(mapRead | copyDst)) !== 0) {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} usage may only combine MAP_READ with COPY_DST.`, { phase: 'compile', resourceId: resource.handle.id });
			}
			if ((usage & mapWrite) !== 0 && (usage & ~(mapWrite | copySrc)) !== 0) {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} usage may only combine MAP_WRITE with COPY_SRC.`, { phase: 'compile', resourceId: resource.handle.id });
			}
			return;
		}

		const desc = resource.desc as TextureDesc;
		const sampleCount = desc.sampleCount ?? 1;
		const renderAttachment = textureUsageFlag('RENDER_ATTACHMENT');
		const storageBinding = textureUsageFlag('STORAGE_BINDING');
		if ((usage & renderAttachment) !== 0 && (desc.dimension ?? '2d') === '1d') {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} RENDER_ATTACHMENT usage requires a 2D or 3D texture.`, { phase: 'compile', resourceId: resource.handle.id });
		}
		if (sampleCount > 1 && (usage & renderAttachment) === 0) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} multisampled usage must include RENDER_ATTACHMENT.`, { phase: 'compile', resourceId: resource.handle.id });
		}
		if (sampleCount > 1 && (usage & storageBinding) !== 0) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} multisampled usage must not include STORAGE_BINDING.`, { phase: 'compile', resourceId: resource.handle.id });
		}
	}

	private missingDeclaredUsageError(
		resourcePrefix: 'Resource' | 'Imported resource',
		resource: InternalResource,
		declaredUsage: number,
		missingUsage: number,
	): Error {
		return new FrameGraphError(
			FRAME_GRAPH_ERROR_CODES.UsageMismatch,
			`${resourcePrefix} "${resource.handle.label ?? resource.handle.id}" declared usage ${formatUsageFlags(declaredUsage)} is missing required WebGPU usage ${formatUsageFlags(missingUsage)}. Required usage: ${formatUsageFlags(this.usageFor(resource))}.`,
			{
				phase: 'compile',
				resourceId: resource.handle.id,
				context: { declaredUsage, missingUsage, requiredUsage: this.usageFor(resource) },
			},
		);
	}

	private validateImportedDescriptor(resource: InternalResource): void {
		if (resource.handle.kind === 'texture') {
			const texture = resource.physical as GPUTexture | undefined;
			if (!texture) {
				return;
			}
			const desc = resource.desc as TextureDesc;
			const usage = desc.usage ?? 0;
			if ((texture.usage & usage) !== usage) {
				const missingUsage = usage & ~texture.usage;
				throw new FrameGraphError(
					FRAME_GRAPH_ERROR_CODES.NativeDescriptorMismatch,
					this.importedDescriptorMismatch(resource, 'usage', `exposed usage ${formatUsageFlags(usage)}, actual GPU texture usage ${formatUsageFlags(texture.usage)}, missing ${formatUsageFlags(missingUsage)}`),
					{
						phase: 'compile',
						resourceId: resource.handle.id,
						context: { property: 'usage', expectedUsage: usage, actualUsage: texture.usage, missingUsage },
					},
				);
			}
			return;
		}

		const buffer = resource.physical as GPUBuffer | undefined;
		if (!buffer) {
			return;
		}
		const desc = resource.desc as BufferDesc;
		if (buffer.size < desc.size) {
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.NativeDescriptorMismatch,
				this.importedDescriptorMismatch(resource, 'size', `expected at least ${desc.size} bytes, actual GPU buffer size ${buffer.size} bytes`),
				{
					phase: 'compile',
					resourceId: resource.handle.id,
					context: { property: 'size', expectedSize: desc.size, actualSize: buffer.size },
				},
			);
		}
		const usage = desc.usage ?? 0;
		if ((buffer.usage & usage) !== usage) {
			const missingUsage = usage & ~buffer.usage;
			throw new FrameGraphError(
				FRAME_GRAPH_ERROR_CODES.NativeDescriptorMismatch,
				this.importedDescriptorMismatch(resource, 'usage', `exposed usage ${formatUsageFlags(usage)}, actual GPU buffer usage ${formatUsageFlags(buffer.usage)}, missing ${formatUsageFlags(missingUsage)}`),
				{
					phase: 'compile',
					resourceId: resource.handle.id,
					context: { property: 'usage', expectedUsage: usage, actualUsage: buffer.usage, missingUsage },
				},
			);
		}
	}

	private importedDescriptorMismatch(resource: InternalResource, property: string, details: string): string {
		return `Imported ${resource.handle.kind} "${resource.handle.label ?? resource.handle.id}" descriptor mismatch for ${property}: ${details}. ${this.resourceAccessContext(resource.handle)}`;
	}

	private resourceAccessContext(handle: ResourceHandle): string {
		const accesses = this.input.nodes.flatMap((node) => node.accesses
			.filter((access) => sameResource(access.resource, handle))
			.map((access) => `node "${node.label ?? node.id}" ${access.mode} access "${access.access}"`));
		if (accesses.length === 0) {
			return 'No graph node access is declared for this resource.';
		}
		return `Declared accesses: ${accesses.join('; ')}.`;
	}

	validateNodeDescriptor(node: InternalNode): void {
		if (node.kind === 'render') {
			this.validateRenderPassDescriptor(node);
			return;
		}
		if (node.kind === 'copy') {
			validateCopyNodeDescriptor(this.resourceFor, node);
			return;
		}
		if (node.kind === 'clear-buffer') {
			this.validateClearBufferNodeDescriptor(node);
		}
	}

	private validateRenderPassDescriptor(node: InternalNodeOf<'render'>): void {
		for (const attachment of node.renderPass.colorAttachments) {
			const target = this.resourceFor(attachment.target);
			const targetDesc = target.desc as TextureDesc;
			const targetFormat = attachment.targetViewDescriptor.format ?? targetDesc.format;
			if (isDepthFormat(targetFormat)) {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.UnsupportedTextureFormatUsage, `Render node "${node.label ?? node.id}" color attachment "${attachment.target.label ?? attachment.target.id}" requires a color format. Received "${targetFormat}".`, { phase: 'compile', nodeId: node.id, resourceId: attachment.target.id });
			}
			validateTextureRegion(targetDesc, attachment.target, attachment.textureRegion, node);
			this.validateColorAttachmentView(node, attachment);
			if (attachment.resolveTarget) {
				validateTextureRegion(this.resourceFor(attachment.resolveTarget).desc as TextureDesc, attachment.resolveTarget, attachment.resolveTextureRegion!, node);
				this.validateResolveTargetView(node, attachment);
			}
		}

		this.validateRenderPassTextureAccessConflicts(node);

		const depth = node.renderPass.depthStencilAttachment;
		if (depth) {
			const target = this.resourceFor(depth.target);
			const targetDesc = target.desc as TextureDesc;
			if (getTextureFormatInfo(targetDesc.format).kind !== 'depth') {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.UnsupportedTextureFormatUsage, `Render node "${node.label ?? node.id}" depth attachment "${depth.target.label ?? depth.target.id}" has format "${targetDesc.format}". Depth attachment access requires a pure depth format.`, { phase: 'compile', nodeId: node.id, resourceId: depth.target.id });
			}
			this.validateDepthAttachmentOperations(node, depth);
			validateTextureRegion(targetDesc, depth.target, depth.textureRegion, node);
			this.validateDepthAttachmentView(node, depth);
		}
	}

	private validateDepthAttachmentOperations(
		node: InternalNode,
		depth: NonNullable<InternalNodeOf<'render'>['renderPass']['depthStencilAttachment']>,
	): void {
		const nodeLabel = node.label ?? node.id;
		const attachmentLabel = depth.target.label ?? depth.target.id;
		if (depth.depthReadOnly) {
			if (depth.depthLoadOp !== undefined || depth.depthStoreOp !== undefined) {
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidNodeOperation, `Render node "${nodeLabel}" read-only depth attachment "${attachmentLabel}" must not provide depthLoadOp or depthStoreOp.`, { phase: 'compile', nodeId: node.id, resourceId: depth.target.id });
			}
			return;
		}
		if (depth.depthLoadOp === undefined || depth.depthStoreOp === undefined) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidNodeOperation, `Render node "${nodeLabel}" writable depth attachment "${attachmentLabel}" must provide depthLoadOp and depthStoreOp.`, { phase: 'compile', nodeId: node.id, resourceId: depth.target.id });
		}
	}

	private validateColorAttachmentView(
		node: InternalNode,
		attachment: InternalNodeOf<'render'>['renderPass']['colorAttachments'][number],
	): void {
		const dimension = attachment.targetViewDescriptor.dimension;
		if (
			attachment.textureRegion.mipLevelCount !== 1
			|| attachment.textureRegion.arrayLayerCount !== 1
			|| (dimension !== '2d' && dimension !== '2d-array' && dimension !== '3d')
		) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidNodeOperation, `Render node "${node.label ?? node.id}" color attachment "${attachment.target.label ?? attachment.target.id}" must use a single-mip, single-layer 2d, 2d-array, or 3d view.`, { phase: 'compile', nodeId: node.id, resourceId: attachment.target.id });
		}
		if (dimension === '3d' && attachment.depthSlice === undefined) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidNodeOperation, `Render node "${node.label ?? node.id}" 3d color attachment "${attachment.target.label ?? attachment.target.id}" requires depthSlice.`, { phase: 'compile', nodeId: node.id, resourceId: attachment.target.id });
		}
		if (dimension !== '3d' && attachment.depthSlice !== undefined) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidNodeOperation, `Render node "${node.label ?? node.id}" color attachment "${attachment.target.label ?? attachment.target.id}" provides depthSlice for a non-3d view.`, { phase: 'compile', nodeId: node.id, resourceId: attachment.target.id });
		}
	}

	private validateResolveTargetView(
		node: InternalNode,
		attachment: InternalNodeOf<'render'>['renderPass']['colorAttachments'][number],
	): void {
		if (
			attachment.resolveTextureRegion?.mipLevelCount !== 1
			|| attachment.resolveTextureRegion.arrayLayerCount !== 1
		) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidNodeOperation, `Render node "${node.label ?? node.id}" resolve target "${attachment.resolveTarget?.label ?? attachment.resolveTarget?.id}" must select a single mip level and array layer for FrameGraph range tracking.`, { phase: 'compile', nodeId: node.id, resourceId: attachment.resolveTarget?.id });
		}
	}

	private validateDepthAttachmentView(
		node: InternalNode,
		depth: NonNullable<InternalNodeOf<'render'>['renderPass']['depthStencilAttachment']>,
	): void {
		const dimension = depth.targetViewDescriptor.dimension;
		if (
			depth.textureRegion.mipLevelCount !== 1
			|| depth.textureRegion.arrayLayerCount !== 1
			|| (dimension !== '2d' && dimension !== '2d-array')
		) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidNodeOperation, `Render node "${node.label ?? node.id}" depth attachment "${depth.target.label ?? depth.target.id}" must use a single-mip, single-layer 2d or 2d-array view.`, { phase: 'compile', nodeId: node.id, resourceId: depth.target.id });
		}
	}

	private validateRenderPassTextureAccessConflicts(node: InternalNode): void {
		for (let i = 0; i < node.accesses.length; i++) {
			const first = node.accesses[i];
			if (first.resource.kind !== 'texture') {
				continue;
			}
			for (let j = i + 1; j < node.accesses.length; j++) {
				const second = node.accesses[j];
				if (second.resource.kind !== 'texture') {
					continue;
				}
				if (!sameResource(first.resource, second.resource)) {
					continue;
				}
				if (!textureRegionsOverlap(
					resolveTextureAccessRange(this.resourceFor, first),
					resolveTextureAccessRange(this.resourceFor, second),
				)) {
					continue;
				}
				const hasWrite = first.mode === 'write' || second.mode === 'write';
				if (!hasWrite) {
					continue;
				}
				throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.ConflictingAccesses, `Render pass "${node.label ?? node.id}" has overlapping texture accesses for "${first.resource.label ?? first.resource.id}": ${first.access} (${first.mode}) conflicts with ${second.access} (${second.mode}) on overlapping subresources. WebGPU does not allow simultaneous read/write or write/write aliasing within a pass.`, { phase: 'compile', nodeId: node.id, resourceId: first.resource.id });
			}
		}
	}

	private validateClearBufferNodeDescriptor(node: InternalNodeOf<'clear-buffer'>): void {
		for (const operation of node.clearBufferOperations) {
			this.validateBufferClearRange(operation.target, operation.offset ?? 0, operation.size, node);
		}
	}

	private validateBufferClearRange(handle: BufferHandle, offset: GPUSize64, size: GPUSize64 | undefined, node: InternalNode): void {
		const resource = this.resourceFor(handle);
		const desc = resource.desc as BufferDesc;
		const prefix = `Buffer clear range for "${handle.label ?? handle.id}"`;
		assertNonNegativeSafeInteger(offset, `${prefix} offset`, { code: FRAME_GRAPH_ERROR_CODES.InvalidBufferRange, phase: 'compile', nodeId: node.id, resourceId: handle.id });
		if (size !== undefined) {
			assertNonNegativeSafeInteger(size, `${prefix} size`, { code: FRAME_GRAPH_ERROR_CODES.InvalidBufferRange, phase: 'compile', nodeId: node.id, resourceId: handle.id });
		}
		const resolvedSize = size ?? desc.size - offset;
		if (offset > desc.size || resolvedSize > desc.size - offset) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidBufferRange, `Buffer clear range exceeds buffer "${handle.label ?? handle.id}" size.`, { phase: 'compile', nodeId: node.id, resourceId: handle.id });
		}
	}

	private validateBufferAccessRange(handle: BufferHandle, range: BufferRange, node: InternalNode): void {
		const prefix = `Buffer access range for "${handle.label ?? handle.id}"`;
		assertNonNegativeSafeInteger(range.offset, `${prefix} offset`, { code: FRAME_GRAPH_ERROR_CODES.InvalidBufferRange, phase: 'compile', nodeId: node.id, resourceId: handle.id });
		if (range.size !== undefined) {
			assertNonNegativeSafeInteger(range.size, `${prefix} size`, { code: FRAME_GRAPH_ERROR_CODES.InvalidBufferRange, phase: 'compile', nodeId: node.id, resourceId: handle.id });
		}
		const resolved = resolveBufferRange(this.resourceFor, handle, range);
		const descriptorSize = (this.resourceFor(handle).desc as BufferDesc).size;
		if (resolved.offset > descriptorSize || resolved.size > descriptorSize - resolved.offset) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidBufferRange, `Buffer access range exceeds buffer "${handle.label ?? handle.id}" size.`, { phase: 'compile', nodeId: node.id, resourceId: handle.id });
		}
	}

	effectiveResourceUsage(resource: InternalResource): GPUTextureUsageFlags | GPUBufferUsageFlags {
		return resource.desc.usage ?? this.usageFor(resource);
	}

	resourcePoolKey(resource: InternalResource): string {
		if (resource.handle.kind === 'texture') {
			return scopedPoolKey(texturePoolKey(resource.desc as TextureDesc, this.effectiveResourceUsage(resource) as GPUTextureUsageFlags), resource.scope);
		}
		return scopedPoolKey(bufferPoolKey(resource.desc as BufferDesc, this.effectiveResourceUsage(resource) as GPUBufferUsageFlags, { code: FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, phase: 'compile', resourceId: resource.handle.id }), resource.scope);
	}
}
