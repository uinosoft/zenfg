import { FRAME_GRAPH_ERROR_CODES, FrameGraphError } from './error.ts';
import type { InternalAccess, InternalTextureRegion, ResourceResolver } from './internalTypes.ts';
import { textureSizeTuple } from './resourceDescriptors.ts';
import { TextureAccess, type BufferDesc, type BufferHandle, type BufferRange, type TextureDesc } from './types.ts';

export type ResolvedBufferRange = {
	readonly offset: number;
	readonly size: number;
};

export function resolveTextureAccessRange(
	resourceFor: ResourceResolver,
	access: InternalAccess,
): InternalTextureRegion {
	if (access.resource.kind !== 'texture') {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.Internal, 'Buffer access does not have a texture subresource range.', { phase: 'compile', resourceId: access.resource.id });
	}
	if (access.textureRegion) {
		return access.textureRegion;
	}
	return fullTextureRegion(resourceFor(access.resource).desc as TextureDesc, access.access as TextureAccess);
}

export function fullTextureRegion(desc: TextureDesc, access: TextureAccess): InternalTextureRegion {
	const [, , depthOrArrayLayers] = textureSizeTuple(desc.size);
	const dimension = desc.dimension ?? '2d';
	return {
		baseMipLevel: 0,
		mipLevelCount: desc.mipLevelCount ?? 1,
		baseArrayLayer: 0,
		arrayLayerCount: dimension === '2d' ? depthOrArrayLayers : 1,
		baseDepthSlice: 0,
		depthSliceCount: dimension === '3d' ? depthOrArrayLayers : 1,
		aspect: (access === TextureAccess.DepthRead || access === TextureAccess.DepthWrite) ? 'depth-only' : 'all',
	};
}

export function resolveBufferRange(
	resourceFor: ResourceResolver,
	handle: BufferHandle,
	range: BufferRange | undefined,
): ResolvedBufferRange {
	const desc = resourceFor(handle).desc as BufferDesc;
	const offset = Number(range?.offset ?? 0);
	const size = range?.size === undefined ? desc.size - offset : Number(range.size);
	return { offset, size };
}

export function textureRegionsOverlap(a: InternalTextureRegion, b: InternalTextureRegion): boolean {
	return numericRangesOverlap(a.baseMipLevel, a.mipLevelCount, b.baseMipLevel, b.mipLevelCount)
		&& numericRangesOverlap(a.baseArrayLayer, a.arrayLayerCount, b.baseArrayLayer, b.arrayLayerCount)
		&& numericRangesOverlap(a.baseDepthSlice, a.depthSliceCount, b.baseDepthSlice, b.depthSliceCount)
		&& textureAspectsOverlap(a.aspect, b.aspect);
}

export function numericRangesOverlap(aBase: number, aCount: number, bBase: number, bCount: number): boolean {
	return aBase < bBase + bCount && bBase < aBase + aCount;
}

function textureAspectsOverlap(a: GPUTextureAspect, b: GPUTextureAspect): boolean {
	return a === 'all' || b === 'all' || a === b;
}
