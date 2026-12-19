import type { FrameGraphSnapshot, FrameGraphSnapshotNodeKind } from '@zenfg/snapshot';
import type {
	FrameGraphDebugAccessEdge,
	FrameGraphDebugEdge,
	FrameGraphDebugGroup,
	FrameGraphDebugRoot,
	FrameGraphDebugViewModel,
} from './debugCaptureModel.ts';

type GroupInput = Pick<FrameGraphDebugViewModel,
	'nodes' | 'culledNodes' | 'resourceById' | 'edges' | 'accessEdges' | 'entrances' | 'roots' | 'executionSegments'> & {
	readonly groups: FrameGraphSnapshot['graph']['groups'];
};

type Identity = readonly [label: string, occurrence: number];

/** Keep capture and selection indexes iterable without storing a serialized
 * root-to-group path for every hidden descendant. */
export class GroupPathMap<T> implements ReadonlyMap<string, T> {
	readonly #keyForId: (id: string) => string;
	readonly #idForKey: (key: string) => string | undefined;
	private readonly byId: ReadonlyMap<string, T>;
	private readonly direct: ReadonlyMap<string, T>;

	constructor(
		byId: ReadonlyMap<string, T>,
		keyForId: (id: string) => string,
		idForKey: (key: string) => string | undefined,
		direct: ReadonlyMap<string, T> = new Map(),
	) {
		this.byId = byId;
		this.direct = direct;
		this.#keyForId = keyForId;
		this.#idForKey = idForKey;
	}

	get size() { return this.direct.size + this.byId.size; }
	get(key: string): T | undefined {
		if (this.direct.has(key)) return this.direct.get(key);
		const id = this.#idForKey(key);
		return id === undefined ? undefined : this.byId.get(id);
	}
	has(key: string): boolean { return this.get(key) !== undefined; }
	*entries(): MapIterator<[string, T]> {
		yield* this.direct;
		for (const [id, value] of this.byId) yield [this.#keyForId(id), value];
	}
	*keys(): MapIterator<string> {
		yield* this.direct.keys();
		for (const id of this.byId.keys()) yield this.#keyForId(id);
	}
	*values(): MapIterator<T> {
		yield* this.direct.values();
		yield* this.byId.values();
	}
	[Symbol.iterator]() { return this.entries(); }
	forEach(callback: (value: T, key: string, map: ReadonlyMap<string, T>) => void, context?: unknown): void {
		for (const [key, value] of this) callback.call(context, value, key, this);
	}
}

type PathNode = {
	readonly id: string;
	readonly parent?: PathNode;
	readonly label: string;
	readonly depth: number;
	readonly identity: Identity;
};

function pathOf<T>(leaf: PathNode, project: (part: PathNode) => T): T[] {
	const path = new Array<T>(leaf.depth + 1);
	for (let part: PathNode | undefined = leaf; part; part = part.parent) path[part.depth] = project(part);
	return path;
}

// Keep the serialized path identity used by selection across captures, but
// materialize it only for groups that are displayed or selected.
function groupPaths(groups: GroupInput['groups']) {
	const paths = new Map<string, PathNode>();
	const children = new Map<string | undefined, Map<string, string[]>>();
	for (const group of groups) {
		if (paths.has(group.id)) throw new Error(`Compilation report contains duplicate debug group id ${group.id}.`);
		const parent = group.parentId === undefined ? undefined : paths.get(group.parentId);
		// Snapshot validation guarantees parent-before-child order.
		if (group.parentId !== undefined && !parent) throw new Error(`Compilation report references unknown debug group ${group.parentId}.`);
		const label = group.label.trim();
		const identity = label || group.id;
		const siblings = children.get(group.parentId) ?? new Map<string, string[]>();
		const occurrences = siblings.get(identity) ?? [];
		paths.set(group.id, {
			id: group.id, parent, depth: parent ? parent.depth + 1 : 0, label: label ? group.label : group.id,
			identity: [identity, occurrences.length],
		});
		occurrences.push(group.id);
		siblings.set(identity, occurrences);
		children.set(group.parentId, siblings);
	}
	function resolve(key: string): string | undefined {
		let path: unknown;
		try { path = JSON.parse(key); } catch { return undefined; }
		if (!Array.isArray(path)) return undefined;
		let id: string | undefined;
		for (const part of path) {
			if (!Array.isArray(part) || part.length !== 2 || typeof part[0] !== 'string' || !Number.isSafeInteger(part[1])) return undefined;
			id = children.get(id)?.get(part[0])?.[part[1]];
			if (id === undefined) return undefined;
		}
		return id !== undefined && JSON.stringify(path) === key ? id : undefined;
	}
	return { paths, resolve };
}

function totals() {
	return {
		retainedNodeCount: 0, culledNodeCount: 0, externalSubmissionCount: 0,
		nodeKindCounts: {} as Partial<Record<FrameGraphSnapshotNodeKind, number>>,
		timingEligibleNodeCount: 0, timedNodeCount: 0, gpuWorkDurationMicros: 0,
		cpuTimedNodeCount: 0, cpuWorkDurationMicros: 0,
		registeredTransientResourceCount: 0,
		orderingDependencyCount: 0,
	};
}

type GroupState = {
	readonly path: PathNode;
	readonly parent?: GroupState;
	readonly counts: ReturnType<typeof totals>;
	readonly valueInputs: Set<string>;
	readonly valueOutputs: Set<string>;
	readonly boundaryResourceIds: Set<string>;
	readonly roots: FrameGraphDebugRoot[];
	accessed: Set<string>;
	allocations: Set<string>;
	segments: Set<number>;
};

// Move the smaller set into the larger one. The child size has already been
// recorded, so ancestors can reuse its storage even for deeply nested chains.
function merge<T>(a: Set<T>, b: Set<T>): Set<T> {
	if (a.size < b.size) [a, b] = [b, a];
	for (const item of b) a.add(item);
	return a;
}

function rollUp(parent: GroupState, group: GroupState): void {
	const p = parent.counts;
	const c = group.counts;
	p.retainedNodeCount += c.retainedNodeCount;
	p.culledNodeCount += c.culledNodeCount;
	p.externalSubmissionCount += c.externalSubmissionCount;
	for (const kind of Object.keys(c.nodeKindCounts) as FrameGraphSnapshotNodeKind[]) {
		p.nodeKindCounts[kind] = (p.nodeKindCounts[kind] ?? 0) + c.nodeKindCounts[kind]!;
	}
	p.timingEligibleNodeCount += c.timingEligibleNodeCount;
	p.timedNodeCount += c.timedNodeCount;
	p.gpuWorkDurationMicros += c.gpuWorkDurationMicros;
	p.cpuTimedNodeCount += c.cpuTimedNodeCount;
	p.cpuWorkDurationMicros += c.cpuWorkDurationMicros;
	p.registeredTransientResourceCount += c.registeredTransientResourceCount;
	parent.accessed = merge(parent.accessed, group.accessed);
	parent.allocations = merge(parent.allocations, group.allocations);
	parent.segments = merge(parent.segments, group.segments);
}

// A dependency crosses only the boundaries below its first common ancestor.
// Without a resource argument this just finds the first shared scope.
function commonScope(from?: GroupState, to?: GroupState, resourceId?: string, kind?: FrameGraphDebugEdge['kind']): GroupState | undefined {
	while (from !== to) {
		const outgoing = from !== undefined && (!to || from.path.depth >= to.path.depth);
		const group = outgoing ? from! : to!;
		if (resourceId !== undefined) {
			group.boundaryResourceIds.add(resourceId);
			if (kind === 'ordering') group.counts.orderingDependencyCount++;
			if (kind === 'value') (outgoing ? group.valueOutputs : group.valueInputs).add(resourceId);
		}
		if (outgoing) from = group.parent;
		else to = group.parent;
	}
	return from;
}

function recordOutput(group: GroupState | undefined, root: FrameGraphDebugRoot): void {
	for (; group && group.roots.at(-1) !== root; group = group.parent) {
		group.boundaryResourceIds.add(root.resource!.id);
		group.roots.push(root);
	}
}

function finishGroup(group: GroupState, resources: GroupInput['resourceById']): FrameGraphDebugGroup {
	const path = group.path;
	let key: string | undefined;
	return {
		id: path.id, parentId: path.parent?.id, label: path.label, depth: path.depth,
		get path() { return pathOf(path, (part) => part.label); },
		get ancestorIds() { return pathOf(path, (part) => part.id); },
		get pathKey() { return key ??= JSON.stringify(pathOf(path, (part) => part.identity)); },
		summary: {
			...group.counts,
			valueInputs: Array.from(group.valueInputs, (id) => resources.get(id)!),
			valueOutputs: Array.from(group.valueOutputs, (id) => resources.get(id)!),
			boundaryResourceIds: [...group.boundaryResourceIds],
			outputRoots: group.roots,
			accessedTransientResourceCount: group.accessed.size,
			physicalAllocationCount: group.allocations.size,
			executionSegmentCount: group.segments.size,
		},
	};
}

export function buildDebugGroups(input: GroupInput): Pick<FrameGraphDebugViewModel, 'debugGroups' | 'groupById' | 'groupByPathKey'> {
	const { paths, resolve } = groupPaths(input.groups);
	const groups = new Map<string, GroupState>();
	for (const path of paths.values()) {
		groups.set(path.id, {
			path, parent: path.parent && groups.get(path.parent.id), counts: totals(),
			valueInputs: new Set(), valueOutputs: new Set(), boundaryResourceIds: new Set(), roots: [],
			accessed: new Set(), allocations: new Set(), segments: new Set(),
		});
	}
	function lookup(id?: string): GroupState | undefined {
		if (id === undefined) return undefined;
		const group = groups.get(id);
		if (!group) throw new Error(`Compilation report references unknown debug group ${id}.`);
		return group;
	}
	const nodeGroups = new Map<string, GroupState>();
	for (const node of input.nodes) {
		const group = lookup(node.debugGroupId);
		if (!group) continue;
		nodeGroups.set(node.id, group);
		const counts = group.counts;
		counts.retainedNodeCount++;
		counts.nodeKindCounts[node.kind] = (counts.nodeKindCounts[node.kind] ?? 0) + 1;
		if (node.kind === 'external-submission') counts.externalSubmissionCount++;
		if (node.kind === 'compute' || node.kind === 'render') {
			counts.timingEligibleNodeCount++;
			if (node.gpuDurationMicros !== undefined) {
				counts.timedNodeCount++;
				counts.gpuWorkDurationMicros += node.gpuDurationMicros;
			}
		}
		if (node.cpuDurationMicros !== undefined) {
			counts.cpuTimedNodeCount++;
			counts.cpuWorkDurationMicros += node.cpuDurationMicros;
		}
	}
	for (const { node } of input.culledNodes) {
		const group = lookup(node.debugGroupId);
		if (!group) continue;
		nodeGroups.set(node.id, group);
		group.counts.culledNodeCount++;
		const kinds = group.counts.nodeKindCounts;
		kinds[node.kind] = (kinds[node.kind] ?? 0) + 1;
	}
	for (const resource of input.resourceById.values()) {
		const group = lookup(resource.debugGroupId);
		if (!group || resource.origin !== 'transient') continue;
		group.counts.registeredTransientResourceCount++;
		if (resource.physicalResourceId !== undefined) group.allocations.add(resource.physicalResourceId);
	}
	if (groups.size) {
		for (const segment of input.executionSegments) {
			for (const id of segment.nodeIds) nodeGroups.get(id)?.segments.add(segment.index);
		}
		for (const edge of input.edges) {
			commonScope(nodeGroups.get(edge.fromNodeId), nodeGroups.get(edge.toNodeId), edge.resource.id, edge.kind);
		}
		for (const access of input.entrances) {
			commonScope(lookup(input.resourceById.get(access.resource.id)?.debugGroupId), nodeGroups.get(access.nodeId), access.resource.id);
		}
		for (const root of input.roots) {
			if (!root.resource || !root.resolution) continue;
			for (const id of root.resolution.producerNodeIds) recordOutput(nodeGroups.get(id), root);
			if (root.resolution.usesInitialContents) recordOutput(lookup(input.resourceById.get(root.resource.id)?.debugGroupId), root);
		}
		for (const access of input.accessEdges) {
			const resource = input.resourceById.get(access.resource.id);
			const user = nodeGroups.get(access.nodeId);
			if (user && resource?.origin === 'transient' && resource.debugGroupId) {
				commonScope(lookup(resource.debugGroupId), user)?.accessed.add(resource.id);
			}
		}
	}
	const debugGroups = new Array<FrameGraphDebugGroup>(groups.size);
	for (let i = input.groups.length - 1; i >= 0; i--) {
		const group = groups.get(input.groups[i].id)!;
		debugGroups[i] = finishGroup(group, input.resourceById);
		if (group.parent) rollUp(group.parent, group);
	}
	const groupById = new Map(debugGroups.map((group) => [group.id, group]));
	const groupByPathKey = new GroupPathMap(groupById, (id) => groupById.get(id)!.pathKey, resolve);
	return { debugGroups, groupById, groupByPathKey };
}

export function groupSubtree(snapshot: FrameGraphDebugViewModel, id: string): ReadonlySet<string> {
	const ids = new Set([id]);
	// Parents precede children, including when siblings are interleaved.
	for (const group of snapshot.debugGroups) {
		if (group.parentId !== undefined && ids.has(group.parentId)) ids.add(group.id);
	}
	return ids;
}

/** Materialize direct relations only for the selected group, never per ancestor. */
export function groupRelations(snapshot: FrameGraphDebugViewModel, group: FrameGraphDebugGroup) {
	const groups = groupSubtree(snapshot, group.id);
	const inside = (id?: string) => id !== undefined && groups.has(id);
	const containsNode = (id: string) => inside(snapshot.nodeById.get(id)?.debugGroupId);
	const containsResource = (id: string) => inside(snapshot.resourceById.get(id)?.debugGroupId);
	const inputs = new Map<string, FrameGraphDebugEdge[]>();
	const outputs = new Map<string, FrameGraphDebugEdge[]>();
	const ordering = new Map<string, FrameGraphDebugEdge[]>();
	const declarations = new Map<string, FrameGraphDebugAccessEdge[]>();
	function append<T>(map: Map<string, T[]>, id: string, entry: T) {
		const entries = map.get(id);
		if (entries) entries.push(entry);
		else map.set(id, [entry]);
	}
	for (const edge of snapshot.edges) {
		const fromInside = containsNode(edge.fromNodeId);
		if (fromInside === containsNode(edge.toNodeId)) continue;
		append(edge.kind === 'ordering' ? ordering : fromInside ? outputs : inputs, edge.resource.id, edge);
	}
	for (const access of snapshot.entrances) {
		if (containsResource(access.resource.id) !== containsNode(access.nodeId)) {
			append(declarations, access.resource.id, access);
		}
	}
	// Side effects are pass roots, so storing them for every ancestor would
	// duplicate the entire subtree for a deep chain of side-effect passes.
	const resourceRoots = new Set(group.summary.outputRoots);
	const roots = snapshot.roots.filter(root => root.reason === 'side-effect' ? containsNode(root.nodeId) : resourceRoots.has(root));
	return { inputs, outputs, ordering, declarations, roots, containsNode, containsResource };
}
