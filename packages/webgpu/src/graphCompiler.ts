import {
	type BufferDesc,
	type CompiledTextureRegion,
	type FrameGraphCompilationReport,
	type FrameGraphCompilationAccess,
	type FrameGraphCompilationRoot,
	type FrameGraphResourceRange,
	type FrameGraphExecutionSegmentKind,
	type GraphRootReason,
	type ResourceHandle,
	type TextureDesc,
} from './types.ts';
import { FRAME_GRAPH_ERROR_CODES, FrameGraphError } from './error.ts';
import { bufferAllocationSize, estimateTextureByteSize, textureMipExtent, textureSizeTuple } from './resourceDescriptors.ts';
import { getTextureFormatInfo } from './formatCaps.ts';
import type {
	CompiledTextureView,
	ResourceResolver,
	InternalAccess,
	InternalNode,
	InternalResource,
	InternalTextureRegion,
	InternalTextureView,
	PhysicalAllocation,
} from './internalTypes.ts';

import { GraphValidation } from './graphValidation.ts';
import { numericRangesOverlap, resolveBufferRange, resolveTextureAccessRange, type ResolvedBufferRange } from './resourceRanges.ts';

type ReportDependency = FrameGraphCompilationReport['dependencies'][number];

type DependencyAnalysis = {
	readonly roots: readonly FrameGraphCompilationRoot[];
	// Value edges retain the producer selected by ordered logical value history.
	readonly valueReverseEdges: ReadonlyMap<number, ReadonlySet<number>>;
	readonly reportDependencies?: ReadonlyMap<string, ReportDependency>;
};

type MutableDependencyAnalysis = {
	readonly roots: FrameGraphCompilationRoot[];
	readonly valueReverseEdges: Map<number, Set<number>>;
	readonly reportDependencies?: Map<string, ReportDependency>;
};

const TEXTURE_ASPECT_COLOR = 1 << 0;
const TEXTURE_ASPECT_DEPTH = 1 << 1;
const TEXTURE_ASPECT_STENCIL = 1 << 2;

export type ResolvedTextureRange = Omit<InternalTextureRegion, 'aspect'> & {
	readonly aspectMask: number;
};

type TextureAccessStateEntry = {
	readonly nodeId: number;
	readonly range: ResolvedTextureRange;
};

type TextureWriteStateEntry = TextureAccessStateEntry & {
	readonly producesValue: boolean;
};

type TextureAccessState = {
	// Range-partitioned writes that define (or invalidate) the value visible at
	// the current recording position. They create value edges for reads/preserves.
	readonly lastWrites: TextureWriteStateEntry[];
	// Readers since the last overlapping write. They create WAR ordering edges for
	// a later write but never become producers or keep an old value alive directly.
	readonly pendingReaders: TextureAccessStateEntry[];
};

type BufferAccessStateEntry = {
	readonly nodeId: number;
	readonly range: ResolvedBufferRange;
};

type BufferAccessState = {
	// Range-partitioned producers for the value visible at this recording position.
	readonly lastWriters: BufferAccessStateEntry[];
	// Readers waiting only for an overlapping later writer's WAR ordering edge.
	readonly pendingReaders: BufferAccessStateEntry[];
};

type RetentionAnalysis = {
	readonly retained: ReadonlySet<number>;
	readonly roots: readonly InternalGraphRoot[];
};

type InternalGraphRoot = FrameGraphCompilationRoot;

export type ResourceRootDeclaration = {
	readonly resourceId: number;
	readonly reason: Exclude<GraphRootReason, 'side-effect'>;
	readonly range: FrameGraphResourceRange;
};

export type InternalResourceLifetime = {
	readonly resource: ResourceHandle;
	readonly firstUse: number;
	readonly lastUse: number;
};

export type InternalExecutionSegment = {
	readonly index: number;
	readonly kind: FrameGraphExecutionSegmentKind;
	readonly nodes: readonly InternalNode[];
};

type CompileResources = {
	readonly orderedNodes: readonly InternalNode[];
	readonly lifetimes: readonly InternalResourceLifetime[];
	readonly lifetimeByResource: ReadonlyMap<number, InternalResourceLifetime>;
	readonly physicalAllocations: ReadonlyMap<number, PhysicalAllocation>;
};

type AllocationBuilder = {
	readonly id: number;
	readonly kind: PhysicalAllocation['kind'];
	readonly key: string;
	lastUse: number;
	readonly resourceIds: number[];
};

export type CompiledDebugGroup = {
	readonly depth: number;
	readonly label: string;
	readonly parent?: CompiledDebugGroup;
};

export type InternalCompiledPlan = {
	readonly textureViews: ReadonlyMap<number, CompiledTextureView>;
	readonly debugGroupByNodeId?: ReadonlyMap<number, CompiledDebugGroup>;
	readonly frameGraphSegmentCount: number;
	readonly nodes: readonly InternalNode[];
	readonly resources: readonly {
		readonly resource: InternalResource;
		readonly usage: GPUTextureUsageFlags | GPUBufferUsageFlags;
		readonly lifetime?: InternalResourceLifetime;
		readonly physicalAllocationId?: number;
	}[];
	readonly executionSegments: readonly InternalExecutionSegment[];
	readonly physicalAllocations: ReadonlyMap<number, PhysicalAllocation>;
};

export type CompileFrameGraphResult = {
	readonly plan: InternalCompiledPlan;
	readonly report?: FrameGraphCompilationReport;
};

export type GraphCompilerInput = {
	readonly nodes: readonly InternalNode[];
	readonly resources: ReadonlyMap<number, InternalResource>;
	readonly textureViews: ReadonlyMap<number, InternalTextureView>;
	readonly rootResources: ReadonlyMap<string, ResourceRootDeclaration>;
	readonly debugGroups: FrameGraphCompilationReport['debugGroups'];
	readonly nodeDebugGroupIds: ReadonlyMap<number, number>;
	readonly resourceDebugGroupIds: ReadonlyMap<number, number>;
	readonly report: boolean;
};

type Compilation = GraphCompilerInput & {
	readonly validation: GraphValidation;
	readonly resourceFor: ResourceResolver;
};

export function compileFrameGraph(recording: GraphCompilerInput): CompileFrameGraphResult {
	const validation = new GraphValidation(recording);
	const input = { ...recording, validation, resourceFor: validation.resourceFor };
	for (const node of input.nodes) validation.validateNodeDescriptor(node);
	const dependencies = analyzeGraphAccesses(input);
	const retention = collectRetainedNodes(input, dependencies);
	for (const node of input.nodes) {
		if (!retention.retained.has(node.id)) {
			continue;
		}
		for (const access of node.accesses) {
			input.validation.accumulateRetainedUsage(access);
		}
	}
	input.validation.validateDeclaredUsage();
	return buildCompiledPlan(input, dependencies, retention);
}

function analyzeGraphAccesses(input: Compilation): DependencyAnalysis {
	const dependencies: MutableDependencyAnalysis = {
		roots: [],
		valueReverseEdges: new Map(),
		...(input.report ? { reportDependencies: new Map<string, ReportDependency>() } : {}),
	};
	const bufferStates = new Map<number, BufferAccessState>();
	const textureStates = new Map<number, TextureAccessState>();

	for (const node of input.nodes) {
		for (const access of node.accesses) {
			input.validation.validateAccess(access, node);
		}
	}

	for (const node of input.nodes) {
		// Every read and preserve observes the same pre-node history. Resolve all
		// consumers before publishing any overwrite, continuation or discard.
		for (const access of node.accesses) {
			if (access.graphEffect === false || !access.consumesPreviousValue) continue;
			if (access.resource.kind === 'buffer') {
				consumeBufferValue(input.resourceFor, access, node.id, bufferStates, dependencies);
			}
			else {
				consumeTextureValue(input.resourceFor, access, node.id, textureStates, dependencies);
			}
		}
		for (const access of node.accesses) {
			if (access.graphEffect === false || access.mode !== 'write') continue;
			if (access.resource.kind === 'buffer') {
				recordBufferWrite(input.resourceFor, access, node.id, bufferStates, dependencies);
			}
			else {
				recordTextureWrite(input.resourceFor, access, node.id, textureStates, dependencies);
			}
		}
	}

	for (const root of input.rootResources.values()) {
		const resource = input.resources.get(root.resourceId)!;
		const producers = new Set<number>();
		let usesInitialContents = false;
		const undefinedContents = () => {
			throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.RootReferencesUndefinedContents,
				`Root references undefined contents of resource "${resource.handle.label ?? root.resourceId}".`,
				{ phase: 'compile', resourceId: root.resourceId, context: { range: root.range } });
		};
		if (root.range.kind === 'buffer') {
			let uncovered: BufferAccessStateEntry[] = [{ nodeId: -1, range: root.range }];
			for (const writer of bufferStates.get(root.resourceId)?.lastWriters ?? []) {
				if (bufferRangesOverlap(root.range, writer.range)) producers.add(writer.nodeId);
				uncovered = subtractBufferRange(uncovered, writer.range);
			}
			usesInitialContents = uncovered.length > 0;
		} else {
			for (const region of root.range.regions) {
				const range = compiledTextureStateRange(region, resource.desc as TextureDesc);
				const writes = (textureStates.get(root.resourceId)?.lastWrites ?? [])
					.filter((write) => resolvedTextureRangesOverlap(range, write.range));
				for (const write of writes) {
					if (!write.producesValue) undefinedContents();
					producers.add(write.nodeId);
				}
				usesInitialContents ||= subtractResolvedTextureRanges([range], writes.map((write) => write.range)).length > 0;
			}
		}
		if (usesInitialContents && resource.initialContents !== 'defined') undefinedContents();
		dependencies.roots.push({ ...root, resolution: {
			producerNodeIds: input.report
				? input.nodes.filter((node) => producers.has(node.id)).map((node) => node.id)
				: [...producers],
			usesInitialContents,
		} });
	}

	return dependencies;
}

function consumeTextureValue(
	resourceFor: ResourceResolver,
	access: InternalAccess,
	nodeId: number,
	textureStates: Map<number, TextureAccessState>,
	dependencies: MutableDependencyAnalysis,
): void {
	const resource = resourceFor(access.resource);
	const state = textureStates.get(access.resource.id);
	const range = resolveTextureStateRange(resourceFor, access);
	const writes = state?.lastWrites.filter((write) => resolvedTextureRangesOverlap(write.range, range)) ?? [];
	const read = access.mode === 'read';
	if (writes.some((write) => !write.producesValue)) {
		const reason = read ? 'is read' : 'preserves contents';
		throw new FrameGraphError(
			read ? FRAME_GRAPH_ERROR_CODES.ReadAfterDiscard : FRAME_GRAPH_ERROR_CODES.PreserveBeforeWrite,
			`Resource "${access.resource.label ?? access.resource.id}" ${reason} after its value was discarded for the declared range.`,
			{ phase: 'compile', nodeId, resourceId: access.resource.id, context: { range } },
		);
	}
	if (resource.initialContents === 'undefined'
		&& subtractResolvedTextureRanges([range], writes.map((writer) => writer.range)).length > 0) {
		const reason = read ? 'is read' : 'preserves contents';
		throw new FrameGraphError(
			read ? FRAME_GRAPH_ERROR_CODES.ReadBeforeWrite : FRAME_GRAPH_ERROR_CODES.PreserveBeforeWrite,
			`Resource "${access.resource.label ?? access.resource.id}" with undefined initial contents ${reason} before it is produced for the full declared range.`,
			{ phase: 'compile', nodeId, resourceId: access.resource.id, context: { range } },
		);
	}
	for (const writer of writes) {
		addDependencyEdge(dependencies, writer.nodeId, nodeId, access.resource, 'value');
	}
	if (read && dependencies.reportDependencies) {
		if (state) state.pendingReaders.push({ nodeId, range });
		else textureStates.set(access.resource.id, { lastWrites: [], pendingReaders: [{ nodeId, range }] });
	}
}

function recordTextureWrite(
	resourceFor: ResourceResolver,
	access: InternalAccess,
	nodeId: number,
	textureStates: Map<number, TextureAccessState>,
	dependencies: MutableDependencyAnalysis,
): void {
	const state = textureStates.get(access.resource.id);
	const range = resolveTextureStateRange(resourceFor, access);
	if (state && dependencies.reportDependencies) {
		if (!access.consumesPreviousValue) {
			addOrderingEdges(dependencies, nodeId, access.resource, state.lastWrites, range, resolvedTextureRangesOverlap);
		}
		addOrderingEdges(dependencies, nodeId, access.resource, state.pendingReaders, range, resolvedTextureRangesOverlap);
	}
	const lastWrites = state ? subtractTextureAccessStateEntries(state.lastWrites, range) : [];
	lastWrites.push({ nodeId, range, producesValue: access.producesValue });
	textureStates.set(access.resource.id, {
		lastWrites,
		pendingReaders: state?.pendingReaders.length ? subtractTextureAccessStateEntries(state.pendingReaders, range) : [],
	});
}

function consumeBufferValue(
	resourceFor: ResourceResolver,
	access: InternalAccess,
	nodeId: number,
	bufferStates: Map<number, BufferAccessState>,
	dependencies: MutableDependencyAnalysis,
): void {
	const range = resolveBufferAccessRange(resourceFor, access);
	if (range.size === 0) return;
	const resource = resourceFor(access.resource);
	const state = bufferStates.get(access.resource.id);
	const writers = state?.lastWriters.filter((writer) => bufferRangesOverlap(writer.range, range)) ?? [];
	const read = access.mode === 'read';
	if (resource.initialContents === 'undefined' && !bufferRangeCoveredByWriters(range, writers)) {
		const reason = read ? 'is read' : 'preserves contents';
		throw new FrameGraphError(
			read ? FRAME_GRAPH_ERROR_CODES.ReadBeforeWrite : FRAME_GRAPH_ERROR_CODES.PreserveBeforeWrite,
			`Buffer "${access.resource.label ?? access.resource.id}" with undefined initial contents ${reason} before it is produced.`,
			{ phase: 'compile', nodeId, resourceId: access.resource.id, context: { range } },
		);
	}
	for (const writer of writers) {
		addDependencyEdge(dependencies, writer.nodeId, nodeId, access.resource, 'value');
	}
	if (read && dependencies.reportDependencies) {
		if (state) state.pendingReaders.push({ nodeId, range });
		else bufferStates.set(access.resource.id, { lastWriters: [], pendingReaders: [{ nodeId, range }] });
	}
}

function recordBufferWrite(
	resourceFor: ResourceResolver,
	access: InternalAccess,
	nodeId: number,
	bufferStates: Map<number, BufferAccessState>,
	dependencies: MutableDependencyAnalysis,
): void {
	if (!access.producesValue) return;
	const range = resolveBufferAccessRange(resourceFor, access);
	if (range.size === 0) return;
	const state = bufferStates.get(access.resource.id);
	if (state && dependencies.reportDependencies) {
		if (!access.consumesPreviousValue) {
			addOrderingEdges(dependencies, nodeId, access.resource, state.lastWriters, range, bufferRangesOverlap);
		}
		addOrderingEdges(dependencies, nodeId, access.resource, state.pendingReaders, range, bufferRangesOverlap);
	}
	const lastWriters = state ? subtractBufferRange(state.lastWriters, range) : [];
	lastWriters.push({ nodeId, range });
	bufferStates.set(access.resource.id, {
		lastWriters,
		pendingReaders: state?.pendingReaders.length ? subtractBufferRange(state.pendingReaders, range) : [],
	});
}

function collectRetainedNodes(input: Compilation, dependencies: DependencyAnalysis): RetentionAnalysis {
	const retained = new Set<number>();
	const roots: InternalGraphRoot[] = [];
	const visit = (nodeId: number) => {
		const stack = [nodeId];
		while (stack.length > 0) {
			const current = stack.pop()!;
			if (retained.has(current)) continue;
			retained.add(current);
			const predecessors = [...(dependencies.valueReverseEdges.get(current) ?? [])];
			for (let index = predecessors.length - 1; index >= 0; index--) {
				stack.push(predecessors[index]);
			}
		}
	};

	for (const node of input.nodes) {
		if (node.sideEffect) {
			roots.push({ reason: 'side-effect', nodeId: node.id });
			visit(node.id);
		}
	}
	for (const root of dependencies.roots) {
		roots.push(root);
		for (const producer of root.resolution?.producerNodeIds ?? []) {
			visit(producer);
		}
	}

	return { retained, roots };
}

function buildCompiledPlan(
	input: Compilation,
	dependencies: DependencyAnalysis,
	retention: RetentionAnalysis,
): CompileFrameGraphResult {
	const compileResources = buildCompileResources(input, retention.retained);
	const { orderedNodes, lifetimeByResource, physicalAllocations } = compileResources;
	const executionSegments = buildExecutionSegments(orderedNodes);

	const toCompiledResource = (resource: InternalResource) => ({
		resource,
		usage: input.validation.effectiveResourceUsage(resource),
		lifetime: lifetimeByResource.get(resource.handle.id),
		physicalAllocationId: physicalAllocations.get(resource.handle.id)?.id,
	});
	const resources = [...input.resources.values()]
		.filter((resource) => lifetimeByResource.has(resource.handle.id))
		.map(toCompiledResource);

	const plan: InternalCompiledPlan = {
		textureViews: input.validation.retainedViews,
		debugGroupByNodeId: buildDebugGroups(input, orderedNodes),
		frameGraphSegmentCount: executionSegments.filter((segment) => segment.kind === 'frame-graph').length,
		nodes: orderedNodes,
		resources,
		executionSegments,
		physicalAllocations,
	};
	if (!input.report) {
		return { plan };
	}
	// Diagnostics also include culled accesses and initial-only roots. Neither
	// needs an execution lifetime or a resource in the compact plan.
	const reportResourceIds = new Set<number>();
	for (const node of input.nodes) {
		for (const access of node.accesses) reportResourceIds.add(access.resource.id);
	}
	for (const root of retention.roots) {
		if (root.resourceId !== undefined) reportResourceIds.add(root.resourceId);
	}
	const reportResources = [...input.resources.values()]
		.filter((resource) => reportResourceIds.has(resource.handle.id))
		.map(toCompiledResource);
	return {
		plan,
		report: buildCompilationReport(
			input,
			retention,
			dependencies,
			orderedNodes,
			reportResources,
			executionSegments,
			physicalAllocations,
		),
	};
}

function buildCompilationReport(
	input: Compilation,
	retention: RetentionAnalysis,
	dependencies: DependencyAnalysis,
	orderedNodes: readonly InternalNode[],
	resources: InternalCompiledPlan['resources'],
	executionSegments: readonly InternalExecutionSegment[],
	physicalAllocations: ReadonlyMap<number, PhysicalAllocation>,
): FrameGraphCompilationReport {
	const recordingOrderByNodeId = new Map(input.nodes.map((node, order) => [node.id, order]));
	const orderByNodeId = new Map(orderedNodes.map((node, order) => [node.id, order]));
	const referencedViewIds = new Set<number>();
	let nextAccessId = 1;
	const accesses = input.nodes.flatMap((node) => node.accesses
		.filter((access) => access.graphEffect !== false)
		.map((access): FrameGraphCompilationAccess => {
			if (access.textureView) referencedViewIds.add(access.textureView.id);
			const order = orderByNodeId.get(node.id);
			const textureRegion = access.resource.kind === 'texture'
				? toCompiledTextureRegion(
					resolveTextureAccessRange(input.resourceFor, access),
					input.resourceFor(access.resource).desc as TextureDesc,
				)
				: undefined;
			const bufferRange = access.resource.kind === 'buffer'
				? resolveBufferAccessRange(input.resourceFor, access)
				: undefined;
			const common = {
				id: nextAccessId++,
				nodeId: node.id,
				resourceId: access.resource.id,
				access: access.access,
				textureViewId: access.textureView?.id,
				textureRegion,
				bufferRange,
				...(order !== undefined ? { order } : {}),
			};
			return access.mode === 'read'
				? { ...common, mode: 'read', producesValue: false }
				: {
					...common,
					mode: 'write',
					contents: access.contents!,
					producesValue: access.producesValue,
				};
		}));
	const compatibilityClassByKey = new Map<string, number>();
	const uniqueAllocations = new Map<number, PhysicalAllocation>();
	for (const allocation of physicalAllocations.values()) {
		uniqueAllocations.set(allocation.id, allocation);
	}

	return {
		nodes: orderedNodes.map((node) => toReportNode(node, input.nodeDebugGroupIds, recordingOrderByNodeId.get(node.id)!)),
		culledNodes: input.nodes
			.filter((node) => !retention.retained.has(node.id))
			.map((node) => ({
				...toReportNode(node, input.nodeDebugGroupIds, recordingOrderByNodeId.get(node.id)!),
				reason: 'not-reachable-from-root' as const,
			})),
		resources: resources.map(({ resource, usage, lifetime, physicalAllocationId }) => {
			const debugGroupId = input.resourceDebugGroupIds.get(resource.handle.id);
			const common = {
				id: resource.handle.id,
				label: resource.handle.label,
				origin: resource.origin,
				initialContents: resource.initialContents,
				...(debugGroupId !== undefined ? { debugGroupId } : {}),
				usage,
				lifetime: lifetime
					? { firstUse: lifetime.firstUse, lastUse: lifetime.lastUse }
					: undefined,
				physicalAllocationId,
			};
			if (resource.handle.kind === 'texture') {
				const desc = resource.desc as TextureDesc;
				const [width, height, depthOrArrayLayers] = textureSizeTuple(desc.size);
				return {
					...common,
					kind: 'texture' as const,
					descriptor: {
						format: desc.format,
						size: { width, height, depthOrArrayLayers },
						dimension: desc.dimension ?? '2d',
						mipLevelCount: desc.mipLevelCount ?? 1,
						sampleCount: desc.sampleCount ?? 1,
						viewFormats: [...(desc.viewFormats ?? [])],
					},
					estimatedByteSize: estimateTextureByteSize(desc),
				};
			}
			const desc = resource.desc as BufferDesc;
			return {
				...common,
				kind: 'buffer' as const,
				descriptor: { size: desc.size },
				estimatedByteSize: desc.size,
			};
		}),
		textureViews: [...input.textureViews.values()]
			.filter((view) => referencedViewIds.has(view.handle.id))
			.map((view) => ({
				id: view.handle.id,
				resourceId: view.texture.id,
				label: view.desc.label,
				format: view.desc.format,
				dimension: view.desc.dimension,
				aspect: view.desc.aspect,
				baseMipLevel: view.desc.baseMipLevel,
				mipLevelCount: view.desc.mipLevelCount,
				baseArrayLayer: view.desc.baseArrayLayer,
				arrayLayerCount: view.desc.arrayLayerCount,
				swizzle: view.desc.swizzle,
			})),
		debugGroups: input.debugGroups.map((group) => ({ ...group })),
		accesses,
		dependencies: [...(dependencies.reportDependencies?.values() ?? [])]
			.filter((dependency) => retention.retained.has(dependency.fromNodeId) && retention.retained.has(dependency.toNodeId)),
		roots: retention.roots.map((root) => ({ ...root })),
		allocations: [...uniqueAllocations.values()]
			.sort((a, b) => a.id - b.id)
			.map((allocation) => {
				const compatibilityKey = `${allocation.kind}|${allocation.key}`;
				let compatibilityClassId = compatibilityClassByKey.get(compatibilityKey);
				if (compatibilityClassId === undefined) {
					compatibilityClassId = compatibilityClassByKey.size + 1;
					compatibilityClassByKey.set(compatibilityKey, compatibilityClassId);
				}
				return {
					id: allocation.id,
					kind: allocation.kind,
					compatibilityClassId,
					estimatedByteSize: estimateAllocationByteSize(input, allocation),
				};
			}),
		executionSegments: executionSegments.map((segment) => ({
			index: segment.index,
			kind: segment.kind,
			nodeIds: segment.nodes.map((node) => node.id),
		})),
	};
}

function estimateAllocationByteSize(input: Compilation, allocation: PhysicalAllocation): number {
	const resourceId = allocation.resourceIds[0];
	if (resourceId === undefined) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.Internal, 'Physical allocation ' + allocation.id + ' has no logical resources.', { phase: 'compile' });
	}
	const resource = input.resources.get(resourceId);
	if (!resource) {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.Internal, 'Physical allocation ' + allocation.id + ' references unknown resource ' + resourceId + '.', { phase: 'compile', resourceId });
	}
	return allocation.kind === 'texture'
		? estimateTextureByteSize(resource.desc as TextureDesc)
		: bufferAllocationSize((resource.desc as BufferDesc).size, { code: FRAME_GRAPH_ERROR_CODES.InvalidResourceDescriptor, phase: 'compile', resourceId });
}

function toReportNode(
	node: InternalNode,
	debugGroupIds: ReadonlyMap<number, number>,
	recordingOrder: number,
): FrameGraphCompilationReport['nodes'][number] {
	const debugGroupId = debugGroupIds.get(node.id);
	return {
		id: node.id,
		recordingOrder,
		kind: node.kind,
		label: node.label,
		sideEffect: node.sideEffect,
		...(debugGroupId !== undefined ? { debugGroupId } : {}),
	};
}

function buildDebugGroups(
	input: GraphCompilerInput,
	nodes: readonly InternalNode[],
): ReadonlyMap<number, CompiledDebugGroup> | undefined {
	if (!input.nodeDebugGroupIds.size) return undefined;
	// Parents are recorded before their children. Only paths to retained nodes survive compilation.
	const groups = new Map<number, CompiledDebugGroup>();
	for (const group of input.debugGroups) {
		const parent = group.parentId === undefined ? undefined : groups.get(group.parentId);
		groups.set(group.id, { label: group.label, depth: (parent?.depth ?? 0) + 1, parent });
	}
	const byNode = new Map<number, CompiledDebugGroup>();
	for (const node of nodes) {
		const id = input.nodeDebugGroupIds.get(node.id);
		if (id !== undefined) byNode.set(node.id, groups.get(id)!);
	}
	return byNode.size ? byNode : undefined;
}

function buildExecutionSegments(orderedNodes: readonly InternalNode[]): InternalExecutionSegment[] {
	const segments: InternalExecutionSegment[] = [];
	let frameGraphNodes: InternalNode[] = [];
	const flushFrameGraphSegment = () => {
		if (frameGraphNodes.length === 0) {
			return;
		}
		segments.push({
			index: segments.length,
			kind: 'frame-graph',
			nodes: frameGraphNodes,
		});
		frameGraphNodes = [];
	};

	for (const node of orderedNodes) {
		if (node.kind === 'external-submission') {
			flushFrameGraphSegment();
			segments.push({
				index: segments.length,
				kind: 'external-submission',
				nodes: [node],
			});
			continue;
		}
		frameGraphNodes.push(node);
	}
	flushFrameGraphSegment();
	return segments;
}

function buildCompileResources(
	input: Compilation,
	retained: ReadonlySet<number>,
): CompileResources {
	const orderedNodes = input.nodes.filter((node) => retained.has(node.id));
	const orderIndex = new Map(orderedNodes.map((node, index) => [node.id, index]));
	const lifetimes = computeLifetimes(orderedNodes, orderIndex);
	const lifetimeByResource = new Map(lifetimes.map((lifetime) => [lifetime.resource.id, lifetime]));
	const physicalAllocations = buildPhysicalAllocations(input, lifetimes);

	return { orderedNodes, lifetimes, lifetimeByResource, physicalAllocations };
}

function computeLifetimes(nodes: readonly InternalNode[], orderIndex: ReadonlyMap<number, number>): InternalResourceLifetime[] {
	const ranges = new Map<number, { resource: ResourceHandle; firstUse: number; lastUse: number }>();
	for (const node of nodes) {
		const index = orderIndex.get(node.id);
		if (index === undefined) {
			continue;
		}
		for (const access of node.accesses) {
			const current = ranges.get(access.resource.id);
			if (current) {
				current.firstUse = Math.min(current.firstUse, index);
				current.lastUse = Math.max(current.lastUse, index);
			}
			else {
				ranges.set(access.resource.id, {
					resource: access.resource,
					firstUse: index,
					lastUse: index,
				});
			}
		}
	}
	return [...ranges.values()];
}

function buildPhysicalAllocations(
	input: Compilation,
	lifetimes: readonly InternalResourceLifetime[],
): Map<number, PhysicalAllocation> {
	let nextPhysicalId = 1;
	const allocationBuilders: AllocationBuilder[] = [];
	const allocationsByKindAndKey = new Map<PhysicalAllocation['kind'], Map<string, AllocationBuilder[]>>();
	const allocationByResource = new Map<number, PhysicalAllocation>();

	const transientLifetimes = lifetimes
		.filter((lifetime) => input.resourceFor(lifetime.resource).origin === 'transient')
		.sort((a, b) => a.firstUse - b.firstUse || a.lastUse - b.lastUse);

	for (const lifetime of transientLifetimes) {
		const resource = input.resourceFor(lifetime.resource);
		const key = input.validation.resourcePoolKey(resource);
		let allocationsByKey = allocationsByKindAndKey.get(resource.handle.kind);
		if (!allocationsByKey) {
			allocationsByKey = new Map();
			allocationsByKindAndKey.set(resource.handle.kind, allocationsByKey);
		}
		let candidates = allocationsByKey.get(key);
		if (!candidates) {
			candidates = [];
			allocationsByKey.set(key, candidates);
		}

		// Lifetimes are processed by firstUse, so only the latest assigned interval can overlap.
		const existing = candidates.find((allocation) => allocation.lastUse < lifetime.firstUse);

		if (existing) {
			existing.lastUse = lifetime.lastUse;
			existing.resourceIds.push(resource.handle.id);
			continue;
		}

		const allocation: AllocationBuilder = {
			id: nextPhysicalId++,
			kind: resource.handle.kind,
			key,
			lastUse: lifetime.lastUse,
			resourceIds: [resource.handle.id],
		};
		allocationBuilders.push(allocation);
		candidates.push(allocation);
	}

	for (const builder of allocationBuilders) {
		const allocation: PhysicalAllocation = {
			id: builder.id,
			kind: builder.kind,
			key: builder.key,
			resourceIds: [...builder.resourceIds],
		};
		for (const resourceId of allocation.resourceIds) {
			allocationByResource.set(resourceId, allocation);
		}
	}

	return allocationByResource;
}

export function normalizeTextureRootRange(desc: TextureDesc, selected?: InternalTextureRegion): FrameGraphResourceRange {
	const dimension = desc.dimension ?? '2d';
	const depth = textureSizeTuple(desc.size)[2];
	const firstMip = selected?.baseMipLevel ?? 0;
	const mipCount = selected?.mipLevelCount ?? desc.mipLevelCount ?? 1;
	const mask = resolveTextureAspectMask(desc.format, selected?.aspect ?? 'all');
	const aspects: GPUTextureAspect[] = mask === TEXTURE_ASPECT_COLOR ? ['all']
		: [...(mask & TEXTURE_ASPECT_DEPTH ? ['depth-only' as const] : []), ...(mask & TEXTURE_ASPECT_STENCIL ? ['stencil-only' as const] : [])];
	const regions: CompiledTextureRegion[] = [];
	for (let mip = firstMip; mip < firstMip + mipCount; mip++) {
		for (const aspect of aspects) {
			regions.push(toCompiledTextureRegion({
				baseMipLevel: mip, mipLevelCount: 1,
				baseArrayLayer: selected?.baseArrayLayer ?? 0,
				arrayLayerCount: selected?.arrayLayerCount ?? (dimension === '2d' ? depth : 1),
				baseDepthSlice: selected?.baseDepthSlice ?? 0,
				depthSliceCount: dimension === '3d' ? Math.min(selected?.depthSliceCount ?? depth, textureMipExtent(depth, mip) - (selected?.baseDepthSlice ?? 0)) : 1,
				aspect,
			}, desc));
		}
	}
	return { kind: 'texture', regions };
}

function compiledTextureStateRange(region: CompiledTextureRegion, desc: TextureDesc): ResolvedTextureRange {
	return {
		baseMipLevel: region.baseMipLevel, mipLevelCount: region.mipLevelCount,
		baseArrayLayer: region.baseArrayLayer ?? 0, arrayLayerCount: region.arrayLayerCount ?? 1,
		baseDepthSlice: region.baseDepthSlice ?? 0, depthSliceCount: region.depthSliceCount ?? 1,
		aspectMask: resolveTextureAspectMask(desc.format, region.aspect),
	};
}

function toCompiledTextureRegion(range: InternalTextureRegion, desc: TextureDesc): CompiledTextureRegion {
	const dimension = desc.dimension ?? '2d';
	return {
		baseMipLevel: range.baseMipLevel,
		mipLevelCount: range.mipLevelCount,
		...(dimension !== '3d'
			? { baseArrayLayer: range.baseArrayLayer, arrayLayerCount: range.arrayLayerCount }
			: {}),
		...(dimension === '3d'
			? { baseDepthSlice: range.baseDepthSlice, depthSliceCount: range.depthSliceCount }
			: {}),
		aspect: range.aspect,
	};
}

function resolveTextureStateRange(
	resourceFor: ResourceResolver,
	access: InternalAccess,
): ResolvedTextureRange {
	const range = resolveTextureAccessRange(resourceFor, access);
	const resource = resourceFor(access.resource);
	const desc = resource.desc as TextureDesc;
	return {
		baseMipLevel: range.baseMipLevel,
		mipLevelCount: range.mipLevelCount,
		baseArrayLayer: range.baseArrayLayer,
		arrayLayerCount: range.arrayLayerCount,
		baseDepthSlice: range.baseDepthSlice,
		depthSliceCount: range.depthSliceCount,
		aspectMask: resolveTextureAspectMask(desc.format, range.aspect),
	};
}

function resolveTextureAspectMask(format: GPUTextureFormat, aspect: GPUTextureAspect): number {
	if (aspect === 'depth-only') {
		return TEXTURE_ASPECT_DEPTH;
	}
	if (aspect === 'stencil-only') {
		return TEXTURE_ASPECT_STENCIL;
	}
	switch (getTextureFormatInfo(format).kind) {
		case 'depth':
			return TEXTURE_ASPECT_DEPTH;
		case 'stencil':
			return TEXTURE_ASPECT_STENCIL;
		case 'depth-stencil':
			return TEXTURE_ASPECT_DEPTH | TEXTURE_ASPECT_STENCIL;
		default:
			return TEXTURE_ASPECT_COLOR;
	}
}

function resolvedTextureRangesOverlap(a: ResolvedTextureRange, b: ResolvedTextureRange): boolean {
	return numericRangesOverlap(a.baseMipLevel, a.mipLevelCount, b.baseMipLevel, b.mipLevelCount)
		&& numericRangesOverlap(a.baseArrayLayer, a.arrayLayerCount, b.baseArrayLayer, b.arrayLayerCount)
		&& numericRangesOverlap(a.baseDepthSlice, a.depthSliceCount, b.baseDepthSlice, b.depthSliceCount)
		&& (a.aspectMask & b.aspectMask) !== 0;
}

export function intersectResolvedTextureRanges(
	a: ResolvedTextureRange,
	b: ResolvedTextureRange,
): ResolvedTextureRange | undefined {
	if (!resolvedTextureRangesOverlap(a, b)) {
		return undefined;
	}
	const mipStart = Math.max(a.baseMipLevel, b.baseMipLevel);
	const mipEnd = Math.min(
		a.baseMipLevel + a.mipLevelCount,
		b.baseMipLevel + b.mipLevelCount,
	);
	const layerStart = Math.max(a.baseArrayLayer, b.baseArrayLayer);
	const layerEnd = Math.min(
		a.baseArrayLayer + a.arrayLayerCount,
		b.baseArrayLayer + b.arrayLayerCount,
	);
	const depthStart = Math.max(a.baseDepthSlice, b.baseDepthSlice);
	const depthEnd = Math.min(
		a.baseDepthSlice + a.depthSliceCount,
		b.baseDepthSlice + b.depthSliceCount,
	);
	return {
		baseMipLevel: mipStart,
		mipLevelCount: mipEnd - mipStart,
		baseArrayLayer: layerStart,
		arrayLayerCount: layerEnd - layerStart,
		baseDepthSlice: depthStart,
		depthSliceCount: depthEnd - depthStart,
		aspectMask: a.aspectMask & b.aspectMask,
	};
}

function subtractTextureAccessStateEntries<T extends TextureAccessStateEntry>(
	entries: readonly T[],
	coveredRange: ResolvedTextureRange,
): T[] {
	return entries.flatMap((entry) => (
		subtractResolvedTextureRange(entry.range, coveredRange)
			.map((range) => ({ ...entry, range }))
	));
}

export function subtractResolvedTextureRanges(
	ranges: readonly ResolvedTextureRange[],
	coveredRanges: readonly ResolvedTextureRange[],
): ResolvedTextureRange[] {
	let remaining = [...ranges];
	for (const coveredRange of coveredRanges) {
		remaining = remaining.flatMap((range) => subtractResolvedTextureRange(range, coveredRange));
	}
	return remaining;
}

export function subtractResolvedTextureRange(
	range: ResolvedTextureRange,
	coveredRange: ResolvedTextureRange,
): ResolvedTextureRange[] {
	const intersection = intersectResolvedTextureRanges(range, coveredRange);
	if (!intersection) {
		return [range];
	}

	const remaining: ResolvedTextureRange[] = [];
	const unaffectedAspects = range.aspectMask & ~intersection.aspectMask;
	if (unaffectedAspects !== 0) {
		remaining.push({ ...range, aspectMask: unaffectedAspects });
	}

	const affectedAspects = intersection.aspectMask;
	const rangeMipEnd = range.baseMipLevel + range.mipLevelCount;
	const intersectionMipEnd = intersection.baseMipLevel + intersection.mipLevelCount;
	const rangeLayerEnd = range.baseArrayLayer + range.arrayLayerCount;
	const intersectionLayerEnd = intersection.baseArrayLayer + intersection.arrayLayerCount;
	const rangeDepthEnd = range.baseDepthSlice + range.depthSliceCount;
	const intersectionDepthEnd = intersection.baseDepthSlice + intersection.depthSliceCount;

	if (range.baseMipLevel < intersection.baseMipLevel) {
		remaining.push({
			baseMipLevel: range.baseMipLevel,
			mipLevelCount: intersection.baseMipLevel - range.baseMipLevel,
			baseArrayLayer: range.baseArrayLayer,
			arrayLayerCount: range.arrayLayerCount,
			baseDepthSlice: range.baseDepthSlice,
			depthSliceCount: range.depthSliceCount,
			aspectMask: affectedAspects,
		});
	}
	if (intersectionMipEnd < rangeMipEnd) {
		remaining.push({
			baseMipLevel: intersectionMipEnd,
			mipLevelCount: rangeMipEnd - intersectionMipEnd,
			baseArrayLayer: range.baseArrayLayer,
			arrayLayerCount: range.arrayLayerCount,
			baseDepthSlice: range.baseDepthSlice,
			depthSliceCount: range.depthSliceCount,
			aspectMask: affectedAspects,
		});
	}
	if (range.baseArrayLayer < intersection.baseArrayLayer) {
		remaining.push({
			baseMipLevel: intersection.baseMipLevel,
			mipLevelCount: intersection.mipLevelCount,
			baseArrayLayer: range.baseArrayLayer,
			arrayLayerCount: intersection.baseArrayLayer - range.baseArrayLayer,
			baseDepthSlice: range.baseDepthSlice,
			depthSliceCount: range.depthSliceCount,
			aspectMask: affectedAspects,
		});
	}
	if (intersectionLayerEnd < rangeLayerEnd) {
		remaining.push({
			baseMipLevel: intersection.baseMipLevel,
			mipLevelCount: intersection.mipLevelCount,
			baseArrayLayer: intersectionLayerEnd,
			arrayLayerCount: rangeLayerEnd - intersectionLayerEnd,
			baseDepthSlice: range.baseDepthSlice,
			depthSliceCount: range.depthSliceCount,
			aspectMask: affectedAspects,
		});
	}
	if (range.baseDepthSlice < intersection.baseDepthSlice) {
		remaining.push({
			baseMipLevel: intersection.baseMipLevel,
			mipLevelCount: intersection.mipLevelCount,
			baseArrayLayer: intersection.baseArrayLayer,
			arrayLayerCount: intersection.arrayLayerCount,
			baseDepthSlice: range.baseDepthSlice,
			depthSliceCount: intersection.baseDepthSlice - range.baseDepthSlice,
			aspectMask: affectedAspects,
		});
	}
	if (intersectionDepthEnd < rangeDepthEnd) {
		remaining.push({
			baseMipLevel: intersection.baseMipLevel,
			mipLevelCount: intersection.mipLevelCount,
			baseArrayLayer: intersection.baseArrayLayer,
			arrayLayerCount: intersection.arrayLayerCount,
			baseDepthSlice: intersectionDepthEnd,
			depthSliceCount: rangeDepthEnd - intersectionDepthEnd,
			aspectMask: affectedAspects,
		});
	}
	return remaining;
}

function resolveBufferAccessRange(resourceFor: ResourceResolver, access: InternalAccess): ResolvedBufferRange {
	if (access.resource.kind !== 'buffer') {
		throw new FrameGraphError(FRAME_GRAPH_ERROR_CODES.Internal, 'Texture access does not have a buffer range.', { phase: 'compile', resourceId: access.resource.id });
	}
	return resolveBufferRange(resourceFor, access.resource, access.bufferRange);
}

export function bufferRangesOverlap(a: ResolvedBufferRange, b: ResolvedBufferRange): boolean {
	return a.size > 0 && b.size > 0 && numericRangesOverlap(a.offset, a.size, b.offset, b.size);
}

function subtractBufferRange(
	entries: readonly BufferAccessStateEntry[],
	coveredRange: ResolvedBufferRange,
): BufferAccessStateEntry[] {
	const coveredEnd = coveredRange.offset + coveredRange.size;
	const remaining: BufferAccessStateEntry[] = [];
	for (const entry of entries) {
		if (!bufferRangesOverlap(entry.range, coveredRange)) {
			remaining.push(entry);
			continue;
		}

		const entryEnd = entry.range.offset + entry.range.size;
		if (entry.range.offset < coveredRange.offset) {
			remaining.push({
				nodeId: entry.nodeId,
				range: {
					offset: entry.range.offset,
					size: coveredRange.offset - entry.range.offset,
				},
			});
		}
		if (entryEnd > coveredEnd) {
			remaining.push({
				nodeId: entry.nodeId,
				range: {
					offset: coveredEnd,
					size: entryEnd - coveredEnd,
				},
			});
		}
	}
	return remaining;
}

function bufferRangeCoveredByWriters(
	range: ResolvedBufferRange,
	writers: readonly BufferAccessStateEntry[],
): boolean {
	let coveredEnd = range.offset;
	const sortedRanges = writers
		.map((writer) => writer.range)
		.filter((writerRange) => bufferRangesOverlap(writerRange, range))
		.sort((a, b) => a.offset - b.offset);
	for (const writerRange of sortedRanges) {
		if (writerRange.offset > coveredEnd) {
			return false;
		}
		coveredEnd = Math.max(coveredEnd, writerRange.offset + writerRange.size);
		if (coveredEnd >= range.offset + range.size) {
			return true;
		}
	}
	return coveredEnd >= range.offset + range.size;
}

function addOrderingEdges<Range>(
	dependencies: MutableDependencyAnalysis,
	nodeId: number,
	resource: ResourceHandle,
	entries: readonly { readonly nodeId: number; readonly range: Range }[],
	range: Range,
	overlaps: (a: Range, b: Range) => boolean,
): void {
	for (const entry of entries) {
		if (overlaps(entry.range, range)) {
			addDependencyEdge(dependencies, entry.nodeId, nodeId, resource, 'ordering');
		}
	}
}

function addDependencyEdge(
	dependencies: MutableDependencyAnalysis,
	from: number,
	to: number,
	resource: ResourceHandle,
	kind: ReportDependency['kind'],
): void {
	if (from === to) return;
	if (kind === 'value') {
		let producers = dependencies.valueReverseEdges.get(to);
		if (!producers) {
			producers = new Set();
			dependencies.valueReverseEdges.set(to, producers);
		}
		producers.add(from);
	}
	const edges = dependencies.reportDependencies;
	if (!edges) return;
	// One edge per resource and node pair, in first-seen order. A value
	// dependency subsumes ordering hazards on any other overlapping range.
	const key = `${from}:${to}:${resource.id}`;
	const previous = edges.get(key);
	if (previous && (kind === 'ordering' || previous.kind === 'value')) return;
	edges.set(key, { fromNodeId: from, toNodeId: to, resourceId: resource.id, kind });
}
