import { FRAME_GRAPH_ERROR_CODES, FrameGraphError } from './error.ts';
import { getTextureFormatInfo, hasStencilAspect } from './formatCaps.ts';
import type { InternalNode, InternalResource, InternalTextureRegion } from './internalTypes.ts';
import { assertNonNegativeSafeInteger, assertNonNegativeUint32, assertPositiveUint32 } from './numericValidation.ts';
import { bufferAllocationSize, textureMipExtent, textureSizeTuple } from './resourceDescriptors.ts';
import { TextureAccess, type BufferDesc, type TextureDesc, type TextureHandle } from './types.ts';
import { allBufferUsageFlags, allTextureUsageFlags, bufferUsageFlag, textureUsageFlag } from './usage.ts';

export function formatUsageFlags(flags: number | undefined): string {
	return `0x${(flags ?? 0).toString(16)}`;
}

export function validateTextureDescriptor(desc: TextureDesc): void {
	const prefix = `Texture descriptor "${desc.label ?? 'unlabeled'}"`;
	const [width, height, depthOrArrayLayers] = textureSizeTuple(desc.size);
	assertPositiveUint32(width, `${prefix} size.width`, { code: FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, phase: 'record' });
	assertPositiveUint32(height, `${prefix} size.height`, { code: FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, phase: 'record' });
	assertPositiveUint32(depthOrArrayLayers, `${prefix} size.depthOrArrayLayers`, { code: FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, phase: 'record' });
	const mipLevelCount = desc.mipLevelCount ?? 1;
	assertPositiveUint32(mipLevelCount, `${prefix} mipLevelCount`, { code: FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, phase: 'record' });
	const maximumMipLevelCount = getMaximumMipLevelCount(desc, width, height, depthOrArrayLayers);
	if (mipLevelCount > maximumMipLevelCount) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} mipLevelCount must not exceed ${maximumMipLevelCount} for bounded FrameGraph range planning. Received ${mipLevelCount}.`, { phase: 'record' });
	}
	const sampleCount = desc.sampleCount ?? 1;
	assertPositiveUint32(sampleCount, `${prefix} sampleCount`, { code: FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, phase: 'record' });
	if (sampleCount !== 1 && sampleCount !== 4) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} sampleCount must be either 1 or 4. Received ${sampleCount}.`, { phase: 'record' });
	}
	const dimension = desc.dimension ?? '2d';
	if (dimension !== '1d' && dimension !== '2d' && dimension !== '3d') {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} dimension must be "1d", "2d", or "3d". Received "${String(dimension)}".`, { phase: 'record' });
	}
	const formatKind = getTextureFormatInfo(desc.format).kind;
	if (dimension === '1d') {
		if (height !== 1 || depthOrArrayLayers !== 1 || sampleCount !== 1) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} 1D textures require height 1, depthOrArrayLayers 1, and sampleCount 1.`, { phase: 'record' });
		}
		if (formatKind === 'compressed' || formatKind === 'depth' || formatKind === 'stencil' || formatKind === 'depth-stencil') {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} 1D textures do not support compressed or depth/stencil format "${desc.format}".`, { phase: 'record' });
		}
	}
	if (dimension === '3d' && sampleCount !== 1) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} 3D textures require sampleCount 1.`, { phase: 'record' });
	}
	if (sampleCount > 1 && (mipLevelCount !== 1 || depthOrArrayLayers !== 1)) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} multisampled textures require mipLevelCount 1 and depthOrArrayLayers 1.`, { phase: 'record' });
	}
	if (desc.usage !== undefined) {
		validateUsageFlags(desc.usage, allTextureUsageFlags(), `${prefix} usage`);
		if ((desc.usage & textureUsageFlag('TRANSIENT_ATTACHMENT')) !== 0) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${prefix} uses TRANSIENT_ATTACHMENT, which ZenFG does not support because Snapshot 1.2 cannot represent that usage flag.`, { phase: 'record' });
		}
	}
	if (hasStencilAspect(desc.format)) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `FrameGraph does not support stencil texture format "${desc.format}".`, { phase: 'record' });
	}
	for (const viewFormat of desc.viewFormats ?? []) {
		if (hasStencilAspect(viewFormat)) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `FrameGraph does not support stencil view format "${viewFormat}".`, { phase: 'record' });
		}
		if (!areTextureFormatCategoriesCompatible(desc.format, viewFormat)) {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `Texture view format "${viewFormat}" changes the FrameGraph format category of texture format "${desc.format}".`, { phase: 'record' });
		}
	}
}

function getMaximumMipLevelCount(
	desc: TextureDesc,
	width: number,
	height: number,
	depthOrArrayLayers: number,
): number {
	const dimension = desc.dimension ?? '2d';
	const maximumDimension = dimension === '1d'
		? width
		: dimension === '3d'
			? Math.max(width, height, depthOrArrayLayers)
			: Math.max(width, height);
	return Math.floor(Math.log2(maximumDimension)) + 1;
}

function areTextureFormatCategoriesCompatible(
	textureFormat: GPUTextureFormat,
	viewFormat: GPUTextureFormat,
): boolean {
	return textureFormatCategory(textureFormat) === textureFormatCategory(viewFormat);
}

function textureFormatCategory(format: GPUTextureFormat): 'color' | 'depth' | 'stencil' | 'depth-stencil' {
	switch (getTextureFormatInfo(format).kind) {
		case 'depth':
			return 'depth';
		case 'stencil':
			return 'stencil';
		case 'depth-stencil':
			return 'depth-stencil';
		default:
			return 'color';
	}
}

export function validateBufferDescriptor(desc: BufferDesc, transient: boolean): void {
	const prefix = `Buffer descriptor "${desc.label ?? 'unlabeled'}"`;
	assertNonNegativeSafeInteger(desc.size, `${prefix} size`, { code: FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, phase: 'record' });
	if (desc.usage !== undefined) {
		validateUsageFlags(desc.usage, allBufferUsageFlags(), `${prefix} usage`);
	}
	if (transient) {
		bufferAllocationSize(desc.size, { code: FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, phase: 'record' });
	}
}

function validateUsageFlags(usage: number, allowed: number, field: string): void {
	assertNonNegativeUint32(usage, field, { code: FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, phase: 'record' });
	const unknown = (usage & ~allowed) >>> 0;
	if (unknown !== 0) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, `${field} contains unknown WebGPU usage bits ${formatUsageFlags(unknown)}.`, { phase: 'record', context: { usage, unknownUsage: unknown } });
	}
}

export function validateTextureViewDescriptor(
	desc: TextureDesc,
	handle: TextureHandle,
	descriptor: GPUTextureViewDescriptor,
	region: InternalTextureRegion,
	access?: TextureAccess,
	node?: InternalNode,
): void {
	const format = descriptor.format ?? desc.format;
	if (format !== desc.format && !(desc.viewFormats ?? []).includes(format)) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `Texture view format "${format}" for "${handle.label ?? handle.id}" was not declared in viewFormats.`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
	if (!areTextureFormatCategoriesCompatible(desc.format, format)) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `Texture view format "${format}" changes the FrameGraph format category of texture format "${desc.format}".`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
	const dimension = descriptor.dimension!;
	const textureDimension = desc.dimension ?? '2d';
	const [, , layers] = textureSizeTuple(desc.size);
	const aspect = descriptor.aspect ?? 'all';
	const formatKind = getTextureFormatInfo(format).kind;
	if (
		aspect !== 'all'
		&& aspect !== 'depth-only'
		&& aspect !== 'stencil-only'
	) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `Texture view "${handle.label ?? handle.id}" has invalid aspect "${aspect}".`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
	if (aspect === 'stencil-only') {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `FrameGraph does not support stencil texture view aspects.`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
	if (aspect === 'depth-only' && formatKind !== 'depth') {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `Texture view "${handle.label ?? handle.id}" uses depth-only aspect with non-depth format "${format}".`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
	if (
		(textureDimension === '1d' || textureDimension === '3d')
		&& (
			(descriptor.baseArrayLayer ?? 0) !== 0
			|| (descriptor.arrayLayerCount ?? 1) !== 1
		)
	) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `Texture view "${handle.label ?? handle.id}" for a ${textureDimension} texture must use baseArrayLayer 0 and arrayLayerCount 1.`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
	const validDimension = textureDimension === '1d'
		? dimension === '1d' && region.arrayLayerCount === 1
		: textureDimension === '3d'
			? dimension === '3d' && region.arrayLayerCount === 1
			: (
				(dimension === '2d' && region.arrayLayerCount === 1)
				|| dimension === '2d-array'
				|| (dimension === 'cube' && region.arrayLayerCount === 6)
				|| (dimension === 'cube-array' && region.arrayLayerCount % 6 === 0)
			);
	if (!validDimension) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `${node ? `Node "${node.label ?? node.id}" uses texture` : 'Texture root'} "${handle.label ?? handle.id}" has incompatible view dimension "${dimension}".`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
	if ((dimension === 'cube' || dimension === 'cube-array') && region.baseArrayLayer + region.arrayLayerCount > layers) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `Cube texture view "${handle.label ?? handle.id}" exceeds declared array layers.`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
	const colorAttachmentAccess = access === TextureAccess.ColorAttachmentWrite;
	if (
		colorAttachmentAccess
		&& (
			descriptor.mipLevelCount !== 1
			|| descriptor.arrayLayerCount !== 1
			|| (dimension !== '2d' && dimension !== '2d-array' && dimension !== '3d')
		)
	) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `Color attachment texture view "${handle.label ?? handle.id}" must be single-mip, single-layer, and 2d, 2d-array, or 3d.`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
	const depthAttachmentAccess = access === TextureAccess.DepthRead
		|| access === TextureAccess.DepthWrite;
	if (
		depthAttachmentAccess
		&& (
			descriptor.mipLevelCount !== 1
			|| descriptor.arrayLayerCount !== 1
			|| (dimension !== '2d' && dimension !== '2d-array')
		)
	) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `Depth attachment texture view "${handle.label ?? handle.id}" must be single-mip, single-layer, and 2d or 2d-array.`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
}

export function validateTextureRegion(desc: TextureDesc, handle: TextureHandle, range: InternalTextureRegion, node?: InternalNode): void {
	const [, , depthOrArrayLayers] = textureSizeTuple(desc.size);
	const mipLevelCount = desc.mipLevelCount ?? 1;
	const prefix = `Texture view range for "${handle.label ?? handle.id}"`;
	assertNonNegativeUint32(range.baseMipLevel, `${prefix} baseMipLevel`, { code: FRAME_GRAPH_ERROR_CODES.InvalidTextureView, phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	assertPositiveUint32(range.mipLevelCount, `${prefix} mipLevelCount`, { code: FRAME_GRAPH_ERROR_CODES.InvalidTextureView, phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	if (range.baseMipLevel + range.mipLevelCount > mipLevelCount) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `Texture view range for "${handle.label ?? handle.id}" exceeds declared mip levels.`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
	const dimension = desc.dimension ?? '2d';
	const maxArrayLayers = dimension === '2d' ? depthOrArrayLayers : 1;
	assertNonNegativeUint32(range.baseArrayLayer, `${prefix} baseArrayLayer`, { code: FRAME_GRAPH_ERROR_CODES.InvalidTextureView, phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	assertPositiveUint32(range.arrayLayerCount, `${prefix} arrayLayerCount`, { code: FRAME_GRAPH_ERROR_CODES.InvalidTextureView, phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	if (range.baseArrayLayer + range.arrayLayerCount > maxArrayLayers) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `Texture view range for "${handle.label ?? handle.id}" exceeds declared array layers.`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
	const maxDepth = dimension === '3d'
		? textureMipExtent(depthOrArrayLayers, range.baseMipLevel)
		: 1;
	assertNonNegativeUint32(range.baseDepthSlice, `${prefix} baseDepthSlice`, { code: FRAME_GRAPH_ERROR_CODES.InvalidTextureView, phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	assertPositiveUint32(range.depthSliceCount, `${prefix} depthSliceCount`, { code: FRAME_GRAPH_ERROR_CODES.InvalidTextureView, phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	if (range.baseDepthSlice + range.depthSliceCount > maxDepth) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidTextureView, `Texture view range for "${handle.label ?? handle.id}" exceeds declared depth slices.`, { phase: node ? 'compile' : 'record', nodeId: node?.id, resourceId: handle.id });
	}
}

export function validateReadbackBuffer(resource: InternalResource): void {
	if (resource.handle.kind !== 'buffer') {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidRoot, 'Readback can only be marked on a buffer resource.', { phase: 'record', resourceId: resource.handle.id });
	}
	if (resource.origin !== 'imported') {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidRoot, `Readback buffer "${resource.handle.label ?? resource.handle.id}" must be caller-owned and registered with importBuffer().`, { phase: 'record', resourceId: resource.handle.id });
	}
	const usage = (resource.desc as BufferDesc).usage ?? 0;
	const mapRead = bufferUsageFlag('MAP_READ');
	const copyDst = bufferUsageFlag('COPY_DST');
	if ((usage & mapRead) !== mapRead) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidRoot, `Readback buffer "${resource.handle.label ?? resource.handle.id}" must declare GPUBufferUsage.MAP_READ.`, { phase: 'record', resourceId: resource.handle.id });
	}
	if ((usage & copyDst) !== copyDst) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidRoot, `Readback buffer "${resource.handle.label ?? resource.handle.id}" must declare GPUBufferUsage.COPY_DST.`, { phase: 'record', resourceId: resource.handle.id });
	}
	if ((usage & ~(mapRead | copyDst)) !== 0) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.InvalidRoot, `Readback buffer "${resource.handle.label ?? resource.handle.id}" usage must only combine MAP_READ with COPY_DST.`, { phase: 'record', resourceId: resource.handle.id });
	}
}
