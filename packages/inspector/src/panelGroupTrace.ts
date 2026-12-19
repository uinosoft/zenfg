import type { FrameGraphDebugNode, FrameGraphDebugViewModel } from './debugCaptureModel.ts';
import type { groupRelations } from './debugGroups.ts';
import { labelNode, labelResource } from './panelDomHelpers.ts';
import { traceDisclosure } from './panelResourceTrace.ts';

export function createGroupTrace(
	snapshot: FrameGraphDebugViewModel,
	relations: ReturnType<typeof groupRelations>,
	kind: 'inputs' | 'outputs' | 'declarations' | 'ordering',
	id: string,
	expanded: ReadonlySet<string> | undefined,
	createResource: () => HTMLElement,
	createLink: (node: FrameGraphDebugNode, key: string) => HTMLButtonElement,
): HTMLDetailsElement {
	const key = JSON.stringify([kind, id]);
	const resource = snapshot.resourceById.get(id)!;
	const label = labelResource(resource);
	const count = relations[kind].get(id)!.length;
	const caption = kind === 'ordering' ? `${label} · ${count} ${count === 1 ? 'edge' : 'edges'}` : label;
	const trace = traceDisclosure(key, caption, expanded?.has(key) ?? false, details => {
		details.append(createResource());
		const addRow = () => {
			const row = document.createElement('div');
			row.dataset.kind = kind;
			details.append(row);
			return row;
		};
		const pass = (row: HTMLElement, role: string, nodeId: string, source: string) => {
			const node = snapshot.nodeById.get(nodeId)!;
			const context = node.debugGroupId === undefined ? 'Ungrouped' : snapshot.groupById.get(node.debugGroupId)!.label;
			const description = document.createElement('span');
			description.textContent = `${role} · ${context} · ${nodeId}`;
			const link = createLink(node, JSON.stringify([key, source, role, nodeId]));
			link.title = `${context} / ${labelNode(node)} · ${nodeId}`;
			link.setAttribute('aria-label', `${role} · ${link.title}`);
			row.append(description, link);
		};
		if (kind === 'declarations') {
			const row = addRow();
			const inside = relations.containsResource(id);
			const origin = document.createElement('span');
			origin.textContent = `Declared ${inside ? 'inside' : 'outside'} · ${resource.origin}`;
			row.append(origin);
			for (const access of relations.declarations.get(id)!) {
				pass(row, inside ? 'Accessed outside' : 'Accessed inside', access.nodeId, id);
			}
		} else if (kind === 'ordering') {
			for (const edge of relations.ordering.get(id)!) {
				const row = addRow();
				const outgoing = relations.containsNode(edge.fromNodeId);
				pass(row, outgoing ? 'Before · inside' : 'Before · outside', edge.fromNodeId, edge.toNodeId);
				pass(row, outgoing ? 'After · outside' : 'After · inside', edge.toNodeId, edge.fromNodeId);
			}
		} else {
			// Keep each producer with its actual consumers, even for mixed ranges.
			const rows = new Map<string, HTMLElement>();
			for (const edge of relations[kind].get(id)!) {
				let row = rows.get(edge.fromNodeId);
				if (!row) {
					row = addRow();
					rows.set(edge.fromNodeId, row);
					pass(row, kind === 'inputs' ? 'From outside' : 'Produced inside', edge.fromNodeId, edge.fromNodeId);
				}
				pass(row, kind === 'inputs' ? 'Used inside' : 'Used outside', edge.toNodeId, edge.fromNodeId);
			}
		}
	});
	trace.querySelector('summary')!.title = `${label} · ${id}`;
	return trace;
}
