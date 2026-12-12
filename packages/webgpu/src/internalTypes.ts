import type { GpuProfilerState } from './gpuProfiler.ts';
import type { ResourcePool } from './resourcePool.ts';
import type {
	BufferAccess,
	BufferDesc,
	BufferRange,
	BufferHandle,
	CommandEncodeContext,
	ComputeEncodeContext,
	CopyOperation,
	ExternalSubmissionContext,
	RenderEncodeContext,
	ResourceAccess,
	ResourceAccessMode,
	ResourceHandle,
	ResourceKind,
	ResourceOrigin,
	ResourcePoolScope,
	SynchronousCallback,
	InitialContents,
	TextureDesc,
	TextureAccess,
	TextureHandle,
	TextureViewAccess,
	TextureViewHandle,
	NormalizedTextureViewDesc,
	WriteContents,
} from './types.ts';

type MaterializedTextureCopyFields = {
	readonly copySize: GPUExtent3D;
	readonly sourceOrigin?: GPUOrigin3D;
	readonly destinationOrigin?: GPUOrigin3D;
};

/** A copy operation whose iterable inputs have been materialized at recording time. */
export type InternalCopyOperation =
	| (
		Omit<Extract<CopyOperation, { type: 'texture-to-texture' }>, keyof MaterializedTextureCopyFields>
		& MaterializedTextureCopyFields
	)
	| Extract<CopyOperation, { type: 'buffer-to-buffer' }>
	| (
		Omit<Extract<CopyOperation, { type: 'buffer-to-texture' }>, 'copySize' | 'destinationOrigin'>
		& Pick<MaterializedTextureCopyFields, 'copySize' | 'destinationOrigin'>
	)
	| (
		Omit<Extract<CopyOperation, { type: 'texture-to-buffer' }>, 'copySize' | 'sourceOrigin'>
		& Pick<MaterializedTextureCopyFields, 'copySize' | 'sourceOrigin'>
	);

type InternalUseBase = {
	readonly owner: object;
	readonly accesses: readonly InternalAccess[];
};

export type InternalUse = InternalUseBase & (
	| {
		readonly kind: 'texture-use';
		readonly access: TextureAccess;
		readonly handle: TextureHandle;
	}
	| {
		readonly kind: 'texture-view-use';
		readonly access: TextureViewAccess;
		readonly handle: TextureViewHandle;
	}
	| {
		readonly kind: 'buffer-use';
		readonly access: BufferAccess;
		readonly handle: BufferHandle;
	}
);

export type InternalTextureRegion = {
	readonly baseMipLevel: number;
	readonly mipLevelCount: number;
	readonly baseArrayLayer: number;
	readonly arrayLayerCount: number;
	readonly baseDepthSlice: number;
	readonly depthSliceCount: number;
	readonly aspect: GPUTextureAspect;
};

export type InternalTextureView = {
	readonly handle: TextureViewHandle;
	readonly texture: TextureHandle;
	readonly desc: NormalizedTextureViewDesc;
	readonly descriptor: GPUTextureViewDescriptor;
	readonly region: InternalTextureRegion;
};

export type InternalResource =
	| {
		readonly handle: TextureHandle;
		readonly origin: ResourceOrigin;
		readonly scope?: ResourcePoolScope;
		readonly initialContents: InitialContents;
		readonly desc: TextureDesc;
		readonly physical?: GPUTexture;
	}
	| {
		readonly handle: BufferHandle;
		readonly origin: ResourceOrigin;
		readonly scope?: ResourcePoolScope;
		readonly initialContents: InitialContents;
		readonly desc: BufferDesc;
		readonly physical?: GPUBuffer;
	};

export type InternalAccess = {
	readonly resource: ResourceHandle;
	readonly access: ResourceAccess['access'];
	readonly mode: ResourceAccessMode;
	readonly graphEffect?: boolean;
	readonly consumesPreviousValue: boolean;
	readonly producesValue: boolean;
	readonly contents?: WriteContents;
	readonly textureView?: TextureViewHandle;
	readonly textureViewDescriptor?: GPUTextureViewDescriptor;
	readonly textureRegion?: InternalTextureRegion;
	readonly bufferRange?: BufferRange;
};

export type InternalRenderColorAttachment = {
	readonly target: TextureHandle;
	readonly textureView?: TextureViewHandle;
	readonly loadOp: GPULoadOp;
	readonly storeOp: GPUStoreOp;
	readonly clearValue?: GPUColorDict;
	readonly resolveTarget?: TextureHandle;
	readonly resolveTextureView?: TextureViewHandle;
	readonly depthSlice?: number;
	readonly targetViewDescriptor: GPUTextureViewDescriptor;
	readonly textureRegion: InternalTextureRegion;
	readonly resolveTargetViewDescriptor?: GPUTextureViewDescriptor;
	readonly resolveTextureRegion?: InternalTextureRegion;
};

export type InternalRenderDepthStencilAttachment = {
	readonly target: TextureHandle;
	readonly textureView?: TextureViewHandle;
	readonly depthClearValue?: number;
	readonly depthLoadOp?: GPULoadOp;
	readonly depthStoreOp?: GPUStoreOp;
	readonly depthReadOnly?: boolean;
	readonly targetViewDescriptor: GPUTextureViewDescriptor;
	readonly textureRegion: InternalTextureRegion;
};

export type InternalClearBufferOperation = {
	readonly target: BufferHandle;
	readonly offset: GPUSize64;
	readonly size: GPUSize64;
};

export type FrameGraphRuntimeState = {
	readonly device: GPUDevice;
	readonly pool: ResourcePool;
	readonly gpuProfiler: GpuProfilerState;
	readonly scopeOwner: object;
	nextScopeIndex: number;
	isMaintainingPool: boolean;
	isExecuting: boolean;
	isDestroyed: boolean;
};

export type InternalNodeDesc = {
	readonly label?: string;
	readonly accesses: readonly InternalAccess[];
	readonly uses: readonly InternalUse[];
	readonly sideEffect: boolean;
} & (
	| {
		readonly kind: 'render';
		readonly renderPass: {
			readonly colorAttachments: readonly InternalRenderColorAttachment[];
			readonly depthStencilAttachment?: InternalRenderDepthStencilAttachment;
			readonly webgpuDescriptorEntries?: readonly (readonly [string, unknown])[];
		};
		readonly renderEncode?: SynchronousCallback<RenderEncodeContext>;
	}
	| { readonly kind: 'compute'; readonly computeEncode?: SynchronousCallback<ComputeEncodeContext> }
	| { readonly kind: 'copy'; readonly copyOperations: readonly InternalCopyOperation[] }
	| { readonly kind: 'clear-buffer'; readonly clearBufferOperations: readonly InternalClearBufferOperation[] }
	| { readonly kind: 'command'; readonly commandEncode?: SynchronousCallback<CommandEncodeContext> }
	| { readonly kind: 'external-submission'; readonly externalSubmit: SynchronousCallback<ExternalSubmissionContext> }
);

export type InternalNode = InternalNodeDesc & { readonly id: number };
export type InternalNodeOf<K extends InternalNode['kind']> = Extract<InternalNode, { kind: K }>;

export type PhysicalAllocation = {
	readonly id: number;
	readonly kind: ResourceKind;
	readonly key: string;
	readonly resourceIds: readonly number[];
};

export type ResourceResolver = (handle: ResourceHandle) => InternalResource;

export type CompiledTextureView = Pick<InternalTextureView, 'texture' | 'descriptor'> & {
	readonly requiredUsage: GPUTextureUsageFlags;
};
