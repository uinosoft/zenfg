import type { FrameGraphDebugEdge, FrameGraphDebugNode, FrameGraphDebugViewModel } from './debugCaptureModel.ts';
import { labelNode } from './panelDomHelpers.ts';

type Dependency = {
	readonly kind: FrameGraphDebugEdge['kind'];
	readonly upstream: boolean;
	readonly other: FrameGraphDebugNode;
	readonly resourceId: string;
};

/** Dependencies belong to a pass and a logical resource. A preserving write can also have producers. */
export function passDependencies(snapshot: FrameGraphDebugViewModel, nodeId: string) {
	const byResource = new Map<string, Dependency[]>();
	const all: Dependency[] = [];
	for (const edge of snapshot.edges) {
		const upstream = edge.toNodeId === nodeId;
		if (!upstream && edge.fromNodeId !== nodeId) continue;
		const other = snapshot.nodeById.get(upstream ? edge.fromNodeId : edge.toNodeId);
		if (!other) continue;
		const resourceId = edge.resource.id;
		const dependency = { kind: edge.kind, upstream, other, resourceId };
		all.push(dependency);
		const group = byResource.get(resourceId) ?? [];
		group.push(dependency);
		byResource.set(resourceId, group);
	}
	return { all, byResource };
}

// Delay pass controls until a trace opens. A resource can have many consumers.
export function traceDisclosure(key: string, caption: string, expanded: boolean, fill: (details: HTMLDetailsElement) => void) {
	const details = document.createElement('details');
	details.className = 'zenfg-inspector-resource-trace';
	details.dataset.traceKey = key;
	const summary = document.createElement('summary');
	summary.textContent = caption;
	details.append(summary);
	const populate = () => {
		if (details.open && details.childElementCount === 1) fill(details);
	};
	details.open = expanded;
	details.addEventListener('toggle', populate);
	populate();
	return details;
}

export function createResourceTrace(
	dependencies: readonly Dependency[],
	resourceLabel: string,
	key: string,
	expanded: boolean,
	createLink: (node: FrameGraphDebugNode, focusKey: string) => HTMLButtonElement,
): HTMLElement {
	if (!dependencies.length) {
		const empty = document.createElement('span');
		empty.className = 'zenfg-inspector-muted';
		empty.textContent = 'No direct dependencies recorded';
		return empty;
	}
	const producers = dependencies.filter(edge => edge.kind === 'value' && edge.upstream);
	const consumers = dependencies.filter(edge => edge.kind === 'value' && !edge.upstream);
	const ordering = dependencies.filter(edge => edge.kind === 'ordering');
	const counts = [[producers, 'producer'], [consumers, 'consumer'], [ordering, 'ordering edge']] as const;
	const caption = counts.filter(([group]) => group.length)
		.map(([group, label]) => `${group.length} ${label}${group.length === 1 ? '' : 's'}`).join(' · ');
	const trace = traceDisclosure(key, `Trace · ${caption}`, expanded, details => {
		const scope = document.createElement('span');
		scope.className = 'zenfg-inspector-muted';
		scope.textContent = `${dependencies[0].resourceId} · All accesses in this pass`;
		details.append(scope);
		for (const dependency of [...producers, ...consumers, ...ordering]) {
			const { other, kind, upstream } = dependency;
			const role = kind === 'value' ? upstream ? 'Producer' : 'Consumer'
				: upstream ? 'Ordering · upstream' : 'Ordering · downstream';
			const row = document.createElement('div');
			row.dataset.kind = kind;
			const label = document.createElement('span');
			label.textContent = `${role} · ${other.id}`;
			const link = createLink(other, JSON.stringify([key, kind, upstream, other.id]));
			link.setAttribute('aria-label', `${role} · ${labelNode(other)} · ${other.id}`);
			row.append(label, link);
			details.append(row);
		}
	});
	trace.querySelector('summary')!.setAttribute('aria-label', `Trace ${resourceLabel} · ${caption}`);
	return trace;
}
