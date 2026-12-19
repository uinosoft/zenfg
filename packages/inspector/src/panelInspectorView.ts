import type {
	FrameGraphDebugAccess,
	FrameGraphDebugAccessEdge,
	FrameGraphDebugNode,
	FrameGraphDebugRoot,
	FrameGraphDebugViewModel,
} from './debugCaptureModel.ts';
import { groupRelations, groupSubtree } from './debugGroups.ts';
import { createGroupTrace } from './panelGroupTrace.ts';
import { labelNode, labelResource } from './panelDomHelpers.ts';
import { createPanelIcon } from './panelIcons.ts';
import { RawDetailView } from './panelRawView.ts';
import { createResourceTrace, passDependencies } from './panelResourceTrace.ts';
import { resolveNodeSelection, resolveSelectedCanonicalDetail } from './panelSelection.ts';
import type { InspectorTab, Selection, WorkbenchTab } from './panelTypes.ts';
import type { ResourceAccessMode } from './panelResourcesView.ts';
import {
	createIconAction,
	createRelationButton,
	createResourceLifetime,
	formatEstimatedBytes,
	formatResourceDescriptor,
	formatMeasuredWork,
	enableTabKeyboard,
	writeClipboardText,
	selectionKey,
	groupPath,
	resourceLabel,
	resourceAccessCounts,
	setObjectName,
	type WorkbenchCallbacks,
} from './panelWorkbenchHelpers.ts';

type DetailRelation = readonly [label: string, selection: Selection, description?: string];
type TraceOrigin = {
	readonly selection: Extract<Selection, { kind: 'node' | 'group' }>;
	readonly focusKey: string;
	readonly scrollTop: number;
	readonly expanded: ReadonlySet<string>;
};

function formatAccessFacts(access: FrameGraphDebugAccess, includeMode = true): string {
	return [
		...(includeMode ? [access.mode] : []), access.access,
		...(access.mode === 'write' ? [access.contents, access.producesValue ? 'produces a value' : 'does not produce a value'] : []),
		...(access.bufferRange ? [`bytes ${access.bufferRange.offset}–${access.bufferRange.size === undefined ? 'end' : access.bufferRange.offset + access.bufferRange.size}`] : []),
		...(access.textureRegion ? [formatTextureRegion(access.textureRegion)] : []),
		...(access.textureViewId ? [`view ${access.textureViewId}`] : []),
	].join(' · ');
}

function formatTextureRegion(region: NonNullable<FrameGraphDebugAccess['textureRegion']>): string {
	const end = (start: number | undefined, count: number | undefined) => start === undefined ? 'unknown' : count === undefined ? `${start}–end` : `${start}–${start + count - 1}`;
	return `mip ${end(region.baseMipLevel, region.mipLevelCount)} · ${region.baseDepthSlice === undefined
		? `layers ${end(region.baseArrayLayer, region.arrayLayerCount)}`
		: `depth ${end(region.baseDepthSlice, region.depthSliceCount)}`} · aspect ${region.aspect}`;
}

function formatRootRange(root: FrameGraphDebugRoot): string {
	if (!root.range) return 'Range unavailable';
	if (root.range.kind === 'buffer') return `bytes ${root.range.offset}–${root.range.offset + root.range.size}`;
	return root.range.regions.map(formatTextureRegion).join('; ');
}

export class InspectorView {
	readonly root = document.createElement('aside');
	private readonly title = document.createElement('strong');
	private readonly tabList = document.createElement('div');
	private readonly content = document.createElement('div');
	private readonly tabs = new Map<InspectorTab, HTMLButtonElement>();
	private snapshot: FrameGraphDebugViewModel | undefined;
	private selected: Selection | undefined;
	private activeTab: InspectorTab = 'summary';
	private resourceAccessMode: ResourceAccessMode = 'all';
	private open = false;
	private hoveredLink: HTMLButtonElement | undefined;
	private rawCache: { readonly snapshot: FrameGraphDebugViewModel; readonly key: string; readonly view: RawDetailView } | undefined;
	private readonly sectionStates = new Map<string, boolean>();
	private readonly traceHistory: TraceOrigin[] = [];
	private traceNavigation: 'forward' | TraceOrigin | undefined;

	constructor(
		private readonly callbacks: WorkbenchCallbacks,
		private readonly onOpenChange: (open: boolean) => void,
		idPrefix: string,
	) {
		this.root.className = 'zenfg-inspector-inspector';
		this.root.setAttribute('aria-label', 'Selection inspector');
		const header = document.createElement('header');
		this.title.textContent = 'Inspector';
		const close = document.createElement('button');
		close.type = 'button';
		close.className = 'zenfg-inspector-inspector-close';
		close.appendChild(createPanelIcon('close'));
		close.title = 'Close inspector';
		close.setAttribute('aria-label', 'Close inspector');
		close.addEventListener('click', () => this.setOpen(false));
		header.append(this.title, close);

		this.tabList.className = 'zenfg-inspector-inspector-tabs';
		this.tabList.setAttribute('role', 'tablist');
		this.tabList.setAttribute('aria-label', 'Inspector views');
		for (const [tab, label] of [['summary', 'Summary'], ['relations', 'Relations'], ['raw', 'Raw']] as const) {
			const button = document.createElement('button');
			button.type = 'button';
			button.id = `${idPrefix}-inspector-${tab}-tab`;
			button.textContent = label;
			button.setAttribute('role', 'tab');
			button.setAttribute('aria-controls', `${idPrefix}-inspector-panel`);
			button.addEventListener('click', () => {
				this.activeTab = tab;
				this.render();
			});
			this.tabs.set(tab, button);
			this.tabList.appendChild(button);
		}
		enableTabKeyboard(this.tabList);
		this.content.id = `${idPrefix}-inspector-panel`;
		this.content.className = 'zenfg-inspector-inspector-content';
		this.content.setAttribute('role', 'tabpanel');
		this.root.append(header, this.tabList, this.content);
		this.updateOpenState();
		this.render();
	}

	setSnapshot(snapshot: FrameGraphDebugViewModel): void {
		if (this.snapshot !== snapshot) {
			this.rawCache = undefined;
			this.traceHistory.length = 0;
		}
		this.snapshot = snapshot;
		this.render();
	}

	setSelection(selected: Selection | undefined, reveal = true): void {
		if (!selected || !this.selected || selectionKey(selected) !== selectionKey(this.selected)) {
			this.rawCache = undefined;
			if (!this.traceNavigation) this.traceHistory.length = 0;
		}
		if (selected?.kind === 'resource'
			&& (this.selected?.kind !== 'resource' || this.selected.id !== selected.id)) {
			this.activeTab = 'summary'; this.resourceAccessMode = 'all';
		}
		this.selected = selected;
		if (!selected) this.setOpen(false);
		else if (reveal && !this.open) {
			this.setOpen(true);
			return;
		}
		this.render();
	}

	setOpen(open: boolean): void {
		if (this.open === open) return;
		if (!open) this.clearLinkHover();
		this.open = open;
		this.updateOpenState();
		if (open) this.render();
		this.onOpenChange(open);
	}

	get isOpen(): boolean {
		return this.open;
	}

	showResourceAccesses(mode: ResourceAccessMode): void {
		if (this.selected?.kind !== 'resource') return;
		this.resourceAccessMode = mode; this.activeTab = 'relations'; this.setOpen(true); this.render();
		this.tabs.get('relations')?.focus({ preventScroll: true });
	}

	private updateOpenState(): void {
		this.root.hidden = !this.open;
		this.root.classList.toggle('open', this.open);
	}

	private render(): void {
		const restoreFocus = this.content.contains(document.activeElement);
		const detailFocus = restoreFocus ? (document.activeElement as HTMLElement).dataset.detailFocus : undefined;
		for (const section of this.content.querySelectorAll<HTMLDetailsElement>('details[data-section-key]')) {
			this.sectionStates.set(section.dataset.sectionKey!, section.open);
		}
		this.clearLinkHover();
		for (const [tab, button] of this.tabs) {
			const active = tab === this.activeTab;
			button.classList.toggle('active', active);
			button.setAttribute('aria-selected', active ? 'true' : 'false');
			button.tabIndex = active ? 0 : -1;
			if (active) this.content.setAttribute('aria-labelledby', button.id);
		}
		const snapshot = this.snapshot;
		const selected = this.selected;
		this.content.replaceChildren();
		if (!snapshot || !selected) {
			this.title.textContent = 'Inspector';
			const empty = document.createElement('p');
			empty.className = 'zenfg-inspector-muted';
			empty.textContent = 'Select a pass, group, resource, allocation, root, culled node, or segment.';
			this.content.appendChild(empty);
			return;
		}
		this.title.textContent = this.selectionTitle(snapshot, selected);
		this.title.title = this.title.textContent;
		if (!this.open) return;
		const previous = this.traceHistory.at(-1);
		if (previous) this.content.appendChild(this.traceBackButton(snapshot, previous));
		if (this.activeTab === 'raw') {
			const key = selectionKey(selected);
			if (this.rawCache?.snapshot !== snapshot || this.rawCache.key !== key) {
				const detail = resolveSelectedCanonicalDetail(snapshot, selected);
				this.rawCache = detail ? { snapshot, key, view: new RawDetailView(detail, Boolean(snapshot.protocol.capture.migration)) } : undefined;
			}
			if (this.rawCache) this.content.appendChild(this.rawCache.view.root);
			else this.content.textContent = 'Canonical object unavailable in this capture.';
		} else if (this.activeTab === 'relations') {
			this.content.append(this.createIdentity(snapshot, selected), this.createRelations(snapshot, selected));
		} else {
			this.content.append(this.createIdentity(snapshot, selected), this.createLocationActions(snapshot, selected), this.createSummary(snapshot, selected));
		}
		// Selecting a relation replaces its button. Keep keyboard focus in the pane.
		if (restoreFocus) {
			const target = detailFocus ? this.focusTarget(detailFocus) : undefined;
			(target ?? this.tabs.get(this.activeTab))?.focus({ preventScroll: true });
		}
	}

	private focusTarget(key: string): HTMLElement | undefined {
		return [...this.content.querySelectorAll<HTMLElement>('[data-detail-focus]')].find(element => element.dataset.detailFocus === key);
	}

	private traceBackButton(snapshot: FrameGraphDebugViewModel, previous: TraceOrigin): HTMLButtonElement {
		const back = document.createElement('button');
		back.type = 'button';
		back.className = 'zenfg-inspector-inline-action zenfg-inspector-trace-back';
		setObjectName(back, `Back to ${this.selectionTitle(snapshot, previous.selection)}`, this.selectionId(snapshot, previous.selection)!);
		back.prepend(createPanelIcon('chevron-right'));
		back.addEventListener('click', () => {
			this.traceHistory.pop();
			this.navigateTrace(previous.selection, previous);
		});
		return back;
	}

	private traceLink(selection: TraceOrigin['selection'], other: FrameGraphDebugNode, focusKey: string): HTMLButtonElement {
		const target = { kind: 'node', id: other.id } as const;
		const link = this.createDetailLink(labelNode(other), target, () => {
			const open = this.content.querySelectorAll<HTMLDetailsElement>('details[data-trace-key][open]');
			this.traceHistory.push({
				selection, focusKey, scrollTop: this.content.scrollTop,
				expanded: new Set([...open].map(trace => trace.dataset.traceKey!)),
			});
			this.navigateTrace(target);
		});
		link.dataset.detailFocus = focusKey;
		return link;
	}

	private navigateTrace(selection: TraceOrigin['selection'], back?: TraceOrigin): void {
		// Selection synchronously renders the destination. Locate would move the graph or reset filters.
		this.traceNavigation = back ?? 'forward';
		this.activeTab = 'relations';
		try {
			this.selectRelated(selection);
		} finally {
			this.traceNavigation = undefined;
		}
		this.content.scrollTop = back?.scrollTop ?? 0;
		const target = back ? this.focusTarget(back.focusKey) : this.content.querySelector<HTMLElement>('.zenfg-inspector-trace-back');
		(target ?? this.tabs.get('relations'))?.focus({ preventScroll: true });
	}

	private selectionTitle(snapshot: FrameGraphDebugViewModel, selection: Selection): string {
		switch (selection.kind) {
			case 'node': {
				const node = snapshot.nodeById.get(selection.id);
				return node ? labelNode(node) : selection.id;
			}
			case 'group': return snapshot.groupByPathKey.get(selection.pathKey)?.label ?? 'Group';
			case 'resource': {
				const resource = snapshot.resourceById.get(selection.id);
				return resource ? labelResource(resource) : selection.id;
			}
			case 'allocation': return /^allocation[:#-]/i.test(selection.id) ? selection.id : `Allocation ${selection.id}`;
			case 'root': return 'Output root';
			case 'culled': return `${snapshot.culledById.get(selection.id)?.node.label ?? selection.id} (culled)`;
			case 'segment': return `Segment #${selection.index}`;
		}
	}

	private createIdentity(snapshot: FrameGraphDebugViewModel, selection: Selection): HTMLElement {
		const identity = document.createElement('div');
		identity.className = 'zenfg-inspector-detail-identity';
		const tags = document.createElement('div');
		tags.className = 'zenfg-inspector-detail-tags';
		const addTag = (label: string, tone?: string, explanation?: string) => {
			const tag = document.createElement('span');
			tag.className = 'zenfg-inspector-detail-tag';
			tag.textContent = label;
			if (tone) tag.dataset.tone = tone;
			if (explanation) tag.title = explanation;
			tags.appendChild(tag);
		};
		if (selection.kind === 'node' || selection.kind === 'culled') {
			const node = snapshot.nodeById.get(selection.id) ?? snapshot.culledById.get(selection.id)?.node;
			if (node) addTag(node.kind);
			addTag(selection.kind === 'culled' ? 'Culled' : 'Retained', selection.kind,
				selection.kind === 'culled' ? 'Excluded by the compiler' : 'Compiler included this pass; execution success is not implied');
		} else if (selection.kind === 'resource') {
			const resource = snapshot.resourceById.get(selection.id);
			if (resource) { addTag(resource.kind); addTag(resource.origin); }
		} else if (selection.kind === 'allocation') {
			addTag('Physical allocation');
			const allocation = snapshot.allocationById.get(selection.id);
			if (allocation) addTag(allocation.kind);
		} else if (selection.kind === 'group') addTag('Group');
		else if (selection.kind === 'root') addTag('Output root');
		else {
			const segment = snapshot.segmentByIndex.get(selection.index);
			addTag(segment?.kind === 'external-submission' ? 'Opaque interval' : 'FrameGraph segment');
		}
		identity.appendChild(tags);
		const id = this.selectionId(snapshot, selection);
		if (id) identity.appendChild(this.copyId(id));
		return identity;
	}

	private createSummary(snapshot: FrameGraphDebugViewModel, selection: Selection): HTMLElement {
		const host = document.createElement('div');
		host.className = 'zenfg-inspector-detail-summary';
		const facts = this.createSummaryFacts(snapshot, selection);
		const rows = new Map<string, readonly [Element, Element]>();
		for (let i = 0; i < facts.children.length; i += 2) {
			const term = facts.children[i]!;
			rows.set(term.textContent!, [term, facts.children[i + 1]!]);
		}
		const takeRows = (labels: readonly string[]): HTMLElement => {
			const list = this.summary([]);
			for (const label of labels) {
				const pair = rows.get(label);
				if (!pair) continue;
				list.append(...pair);
				rows.delete(label);
			}
			return list;
		};
		const layouts: Record<Selection['kind'], { metrics: readonly string[]; primary: readonly string[] }> = {
			node: { metrics: ['GPU duration', 'CPU duration'], primary: ['Execution slot', 'Group', 'Segment', 'Accesses'] },
			group: { metrics: ['GPU pass sum', 'CPU pass sum'], primary: ['Retained', 'Culled', 'Value inputs', 'Value outputs', 'Ordering deps', 'Path'] },
			resource: { metrics: ['Logical estimate'], primary: ['Descriptor', 'Lifetime', 'Accesses', 'Allocation'] },
			allocation: { metrics: ['Physical estimate', 'Logical resources'], primary: ['Alias'] },
			root: { metrics: [], primary: ['Reason', 'Node', 'Resource', 'Range', 'Initial contents', 'Producers'] },
			culled: { metrics: [], primary: ['Reason', 'Group', 'Accesses', 'Execution / segment / CPU / GPU'] },
			segment: { metrics: ['Nodes'], primary: ['Kind', 'Meaning'] },
		};
		const layout = layouts[selection.kind];
		const metrics = document.createElement('div');
		metrics.className = 'zenfg-inspector-detail-metrics';
		for (const label of layout.metrics) {
			const pair = rows.get(label);
			if (!pair) continue;
			const metric = document.createElement('section');
			metric.className = 'zenfg-inspector-detail-metric';
			const heading = document.createElement('span');
			heading.className = 'zenfg-inspector-detail-metric-label';
			heading.textContent = label;
			const value = document.createElement('strong');
			const [main, ...explanation] = pair[1].textContent!.split(' · ');
			const number = /^(\d+(?:\.\d+)?) (ms|B|KiB|MiB|GiB)$/.exec(main!);
			if (number) {
				value.appendChild(document.createTextNode(number[1]!));
				const unit = document.createElement('span');
				unit.className = 'zenfg-inspector-detail-metric-unit';
				unit.textContent = ` ${number[2]}`;
				value.appendChild(unit);
			} else value.textContent = main!;
			if (!number && !/^\d+$/.test(main!)) metric.dataset.state = 'unavailable';
			metric.append(heading, value);
			if (explanation.length) {
				const note = document.createElement('small');
				note.textContent = ` · ${explanation.join(' · ')}`;
				metric.appendChild(note);
			}
			metrics.appendChild(metric);
			rows.delete(label);
		}
		if (metrics.childElementCount) host.appendChild(metrics);
		const primary = takeRows(layout.primary);
		if (primary.childElementCount) host.appendChild(primary);
		const diagnostics = this.createDiagnostics(snapshot, selection);
		if (diagnostics) host.appendChild(diagnostics);
		if (selection.kind === 'node') {
			host.appendChild(this.createSection(selection, 'timing-scope', 'Timing scope', takeRows(['CPU scope', 'GPU scope'])));
		}
		if (rows.size) {
			const title = selection.kind === 'node' || selection.kind === 'culled' ? 'Compilation details'
				: selection.kind === 'resource' ? 'Resource details'
					: selection.kind === 'allocation' ? 'Allocation details' : 'Additional details';
			host.appendChild(this.createSection(selection, 'additional', title, takeRows([...rows.keys()])));
		}
		if (selection.kind === 'node' || selection.kind === 'culled') {
			const node = snapshot.nodeById.get(selection.id) ?? snapshot.culledById.get(selection.id)?.node;
			if (node) host.appendChild(this.createSection(selection, 'accesses', `Access facts · ${node.reads.length + node.writes.length}`,
				this.accessRelations('Reads', node.reads), this.accessRelations('Writes', node.writes)));
		}
		return host;
	}

	private createSection(selection: Selection, key: string, title: string, ...children: HTMLElement[]): HTMLDetailsElement {
		const section = document.createElement('details');
		section.className = 'zenfg-inspector-detail-section';
		const stateKey = `${selectionKey(selection)}:${key}`;
		section.dataset.sectionKey = stateKey;
		section.open = this.sectionStates.get(stateKey) ?? false;
		const heading = document.createElement('summary');
		heading.textContent = title;
		section.append(heading, ...children);
		section.addEventListener('toggle', () => {
			if (section.isConnected) this.sectionStates.set(stateKey, section.open);
		});
		return section;
	}

	private createSummaryFacts(snapshot: FrameGraphDebugViewModel, selection: Selection): HTMLElement {
		switch (selection.kind) {
			case 'node': {
				const node = snapshot.nodeById.get(selection.id);
				if (!node) return this.summary([]);
				const segment = snapshot.segmentByNodeId.get(node.id);
				const roots = snapshot.roots.filter((root) => root.nodeId === node.id || root.resolution?.producerNodeIds.includes(node.id));
				return this.summary([
					['Compile state', 'Retained · compiler included this pass; execution success is not implied'],
					['Retention', roots.length ? roots.map((root) => root.reason).join(', ') : 'No direct output root recorded; inspect dependencies in Relations'],
					['Kind', node.kind],
					['Execution slot', String(node.order)],
					['Group', groupPath(snapshot, node.debugGroupId)],
					['Segment', segment ? `#${segment.index} ${segment.kind}` : '-'],
					['CPU duration', node.cpuDurationMicros === undefined ? 'Not collected' : (node.cpuDurationMicros / 1000).toFixed(3) + ' ms'],
					['CPU scope', 'Synchronous elapsed time; zero may reflect clock precision.' + (node.kind === 'external-submission' ? ' Includes synchronous external submission.' : '')],
					['GPU duration', node.kind === 'external-submission' ? 'Opaque · external work is not measured'
						: node.kind !== 'render' && node.kind !== 'compute' ? 'Not applicable · this pass kind is not timing eligible'
						: node.gpuDurationMicros === undefined ? `Not collected${snapshot.profiling.status === 'unavailable' ? ` · ${snapshot.profiling.reason}` : ''}`
						: `${(node.gpuDurationMicros / 1000).toFixed(3)} ms`],
					['GPU scope', 'GPU timestamp interval for render/compute passes; excludes external work. Zero may reflect timestamp precision.'],
					['Accesses', `${node.reads.length} reads · ${node.writes.length} writes`],
					['Side effect', node.sideEffect ? 'yes' : 'no'],
				]);
			}
			case 'group': {
				const group = snapshot.groupByPathKey.get(selection.pathKey);
				if (!group) return this.summary([]);
				return this.summary([
					['Path', group.path.join(' / ')],
					['Retained', String(group.summary.retainedNodeCount)],
					['Culled', String(group.summary.culledNodeCount)],
					['Value inputs', String(group.summary.valueInputs.length)],
					['Value outputs', String(group.summary.valueOutputs.length)],
					['Ordering deps', String(group.summary.orderingDependencyCount)],
					['CPU pass sum', formatMeasuredWork(group.summary.cpuWorkDurationMicros, group.summary.cpuTimedNodeCount, group.summary.retainedNodeCount)],
					['GPU pass sum', formatMeasuredWork(group.summary.gpuWorkDurationMicros, group.summary.timedNodeCount, group.summary.timingEligibleNodeCount)],
					['Opaque passes', `${group.summary.externalSubmissionCount} · excluded from GPU pass sum`],
					['Allocations', snapshot.protocol.memory.allocationReport.status === 'available' ? String(group.summary.physicalAllocationCount) : 'Unknown · allocation report unavailable'],
					['Segments', String(group.summary.executionSegmentCount)],
				]);
			}
			case 'resource': {
				const resource = snapshot.resourceById.get(selection.id);
				if (!resource) return this.summary([]);
				return this.summary([
					['Group', groupPath(snapshot, resource.debugGroupId)],
					['Descriptor', formatResourceDescriptor(resource)],
					['Logical estimate', `${formatEstimatedBytes(resource.estimatedByteSize)} · snapshot logical resource estimate`],
					['Lifetime', createResourceLifetime(resource, new Map(snapshot.nodes.map(node => [node.order, node])), this.callbacks.onReveal)],
					['Accesses', this.resourceAccessSummary(snapshot, resource.id)],
					['Allocation', resource.physicalResourceId !== undefined
						? this.createDetailLink(resource.physicalResourceId, { kind: 'allocation', id: resource.physicalResourceId })
						: resource.origin !== 'transient' ? 'Not applicable · externally owned resource'
						: snapshot.protocol.memory.allocationReport.status === 'unavailable' ? 'Unavailable · allocation report not captured'
						: 'Unallocated'],
					['Initial contents', resource.initialContents ?? 'Unknown'],
					['Usage', resource.usageFlags.join(', ') || '-'],
				]);
			}
			case 'allocation': {
				const allocation = snapshot.allocationById.get(selection.id);
				if (!allocation) return this.summary([]);
				return this.summary([
					['Kind', allocation.kind],
					['Compatibility class', String(allocation.compatibilityClassId)],
					['Physical estimate', `${formatEstimatedBytes(allocation.estimatedByteSize)} · allocation capacity estimate`],
					['Logical resources', String(allocation.resourceIds.length)],
					['Alias', allocation.resourceIds.length > 1 ? `yes · ×${allocation.resourceIds.length}` : allocation.resourceIds.length === 1 ? 'single' : 'Unreferenced'],
				]);
			}
			case 'root': {
				const root = snapshot.roots.find((root) => root.key === selection.key);
				return this.summary(root ? [
					['Reason', root.reason],
					['Node', root.nodeId === undefined ? 'Not applicable' : this.nodeLink(snapshot, root.nodeId)],
					['Resource', root.resource ? this.viewResourceButton(snapshot, root.resource.id) : '-'],
					...(root.reason === 'side-effect' ? [] : [
						['Range', root.range ? formatRootRange(root) : 'Unavailable in Legacy capture'],
						['Initial contents', root.resolution ? String(root.resolution.usesInitialContents) : 'Unavailable in Legacy capture'],
						['Producers', root.resolution ? root.resolution.producerNodeIds.join(', ') || 'None' : 'Unavailable in Legacy capture'],
					] as [string, string][]),
				] : []);
			}
			case 'culled': {
				const culled = snapshot.culledById.get(selection.id);
				return this.summary(culled ? [
					['Compile state', 'Culled · excluded by the compiler'],
					['Node', labelNode(culled.node)],
					['Kind', culled.node.kind],
					['Group', groupPath(snapshot, culled.node.debugGroupId)],
					['Reason', culled.reason],
					['Execution / segment / CPU / GPU', 'Not applicable · culled passes do not execute'],
					['Accesses', `${culled.node.reads.length} reads · ${culled.node.writes.length} writes`],
				] : []);
			}
			case 'segment': {
				const segment = snapshot.segmentByIndex.get(selection.index);
				return this.summary(segment ? [
					['Kind', segment.kind === 'frame-graph' ? 'FrameGraph command segment' : 'Opaque interval'],
					['Nodes', String(segment.nodeIds.length)],
					['Meaning', segment.kind === 'external-submission'
						? 'Boundary around external work; not an actual third-party submission count.'
						: 'Contiguous FrameGraph-encoded command work.'],
				] : []);
			}
		}
	}

	private createRelations(snapshot: FrameGraphDebugViewModel, selection: Selection): HTMLElement {
		const host = document.createElement('div');
		host.className = 'zenfg-inspector-inspector-relations';
		host.appendChild(this.createLocationActions(snapshot, selection));
		switch (selection.kind) {
			case 'node': {
				const node = snapshot.nodeById.get(selection.id);
				if (node) {
					const dependencies = passDependencies(snapshot, node.id);
					host.append(
						this.passAccesses('Reads', node.id, node.reads, dependencies.byResource),
						this.passAccesses('Writes', node.id, node.writes, dependencies.byResource),
					);
					const segment = snapshot.segmentByNodeId.get(node.id);
					if (segment) host.appendChild(this.relationGroup('Segment', [
						[`#${segment.index} ${segment.kind}`, { kind: 'segment', index: segment.index }],
					]));
					for (const kind of ['value', 'ordering'] as const) {
						const relations: DetailRelation[] = [];
						for (const edge of dependencies.all) {
							if (edge.kind !== kind) continue;
							relations.push([labelNode(edge.other), { kind: 'node', id: edge.other.id },
								`${edge.upstream ? 'Upstream' : 'Downstream'} · ${resourceLabel(snapshot, edge.resourceId)} · ${kind} dependency`]);
						}
						if (relations.length) host.appendChild(this.relationGroup(kind === 'value' ? 'Value dependencies' : 'Ordering dependencies', relations));
					}
				}
				break;
			}
			case 'group': {
				const group = snapshot.groupByPathKey.get(selection.pathKey);
				if (!group) break;
				const relations = groupRelations(snapshot, group);
				for (const [kind, title] of [['inputs', 'Value inputs'], ['outputs', 'Value outputs'],
					['declarations', 'Declarations'], ['ordering', 'Ordering dependencies']] as const) {
					const entries = relations[kind];
					const count = kind === 'ordering' ? group.summary.orderingDependencyCount : entries.size;
					const section = this.relationSection(title, count);
					section.dataset.groupRelation = kind;
					for (const id of entries.keys()) {
						section.append(createGroupTrace(snapshot, relations, kind, id,
							typeof this.traceNavigation === 'object' ? this.traceNavigation.expanded : undefined,
							() => this.relationEntry(id, { kind: 'resource', id }),
							(other, key) => this.traceLink(selection, other, key)));
					}
					host.append(section);
				}
				const roots = this.relationGroup('Output roots', relations.roots.map((root): DetailRelation => {
					const target = { kind: 'root', key: root.key } as const;
					if (root.reason === 'side-effect') return [`${this.accessNodeLabel(snapshot, root.nodeId)} · side-effect`, target, root.nodeId];
					const sources = root.resolution!.producerNodeIds.filter(relations.containsNode).map(id => this.accessNodeLabel(snapshot, id));
					if (root.resolution!.usesInitialContents && relations.containsResource(root.resource!.id)) sources.push('Initial contents');
					return [`${labelResource(root.resource!)} · ${root.reason} · ${formatRootRange(root)}`, target, sources.join(' · ')];
				}));
				roots.dataset.groupRelation = 'roots';
				host.append(roots);
				break;
			}
			case 'resource': {
				const resource = snapshot.resourceById.get(selection.id);
				host.appendChild(this.resourcePassAccesses(snapshot, selection.id));
				const roots = snapshot.roots.filter((root) => root.resource?.id === selection.id);
				if (roots.length) host.appendChild(this.relationGroup('Output roots', roots.map((root) => [
					`${root.reason} · ${formatRootRange(root)}`, { kind: 'root', key: root.key },
				])));
				if (resource?.physicalResourceId !== undefined) host.appendChild(this.relationGroup('Allocation', [
					[resource.physicalResourceId, { kind: 'allocation', id: resource.physicalResourceId }],
				]));
				break;
			}
			case 'allocation': {
				const allocation = snapshot.allocationById.get(selection.id);
				if (allocation) host.appendChild(this.relationGroup('Logical resources', allocation.resourceIds.map((id) => [
					resourceLabel(snapshot, id), { kind: 'resource', id },
				])));
				break;
			}
			case 'root': {
				const root = snapshot.roots.find((root) => root.key === selection.key);
				const relations: Array<readonly [string, Selection]> = [];
				if (root?.nodeId !== undefined && snapshot.nodeById.has(root.nodeId)) relations.push([
					this.accessNodeLabel(snapshot, root.nodeId), { kind: 'node', id: root.nodeId },
				]);
				if (root?.resource) host.appendChild(this.relationGroup('Resource', [[labelResource(root.resource), { kind: 'resource', id: root.resource.id }]]));
				if (root?.resource && root.resolution?.usesInitialContents) relations.push([`Initial contents · ${labelResource(root.resource)}`, { kind: 'resource', id: root.resource.id }]);
				for (const id of root?.resolution?.producerNodeIds ?? []) relations.push([this.accessNodeLabel(snapshot, id), { kind: 'node', id }]);
				host.appendChild(this.relationGroup('Output sources', relations));
				break;
			}
			case 'culled': {
				const culled = snapshot.culledById.get(selection.id);
				if (culled) host.append(
					this.accessRelations('Reads', culled.node.reads),
					this.accessRelations('Writes', culled.node.writes),
				);
				break;
			}
			case 'segment': {
				const segment = snapshot.segmentByIndex.get(selection.index);
				if (segment) host.appendChild(this.relationGroup('Passes', segment.nodeIds.flatMap((id) => {
					const node = snapshot.nodeById.get(id);
					return node ? [[labelNode(node), { kind: 'node', id }] as const] : [];
				})));
				break;
			}
		}
		if (host.childElementCount === 1) {
			const empty = document.createElement('p');
			empty.className = 'zenfg-inspector-muted';
			empty.textContent = 'No related objects.';
			host.appendChild(empty);
		}
		return host;
	}

	private resourceAccessSummary(snapshot: FrameGraphDebugViewModel, resourceId: string): HTMLElement {
		const host = document.createElement('span'); host.className = 'zenfg-inspector-resource-accesses';
		const [reads, writes] = resourceAccessCounts(snapshot, resourceId);
		for (const [mode, count] of [['read', reads], ['write', writes]] as const) {
			const button = document.createElement('button'); button.type = 'button'; button.className = 'zenfg-inspector-resource-access';
			button.dataset.access = mode; button.disabled = count === 0;
			const label = document.createElement('span'); label.textContent = mode === 'read' ? 'Read' : 'Write';
			const number = document.createElement('strong'); number.textContent = String(count); button.append(label, number);
			button.title = `${count} declared ${mode} access records, including repeated accesses and culled passes`;
			button.setAttribute('aria-label', `Inspect ${count} declared ${mode} access records`);
			button.addEventListener('click', () => this.showResourceAccesses(mode)); host.append(button);
		}
		return host;
	}

	private resourcePassAccesses(snapshot: FrameGraphDebugViewModel, resourceId: string): HTMLElement {
		const section = document.createElement('section'); section.className = 'zenfg-inspector-resource-pass-accesses';
		const heading = document.createElement('h3'); heading.textContent = 'Pass accesses'; section.append(heading);
		const all = snapshot.accessesByResourceId.get(resourceId) ?? [];
		const [reads, writes] = resourceAccessCounts(snapshot, resourceId);
		const filters = document.createElement('div'); filters.className = 'zenfg-inspector-resource-access-filters';
		filters.setAttribute('role', 'group'); filters.setAttribute('aria-label', 'Resource access filters');
		for (const [mode, label, count] of [['all', 'All', all.length], ['read', 'Read', reads], ['write', 'Write', writes]] as const) {
			const button = document.createElement('button'); button.type = 'button'; button.className = 'zenfg-inspector-inline-action';
			button.textContent = `${label} ${count}`; button.setAttribute('aria-label', `Filter resource accesses: ${label}`);
			button.dataset.detailFocus = `access-filter:${mode}`; button.setAttribute('aria-pressed', String(this.resourceAccessMode === mode));
			button.addEventListener('click', () => { this.resourceAccessMode = mode; this.render(); }); filters.append(button);
		}
		const visible = all.filter(access => this.resourceAccessMode === 'all' || access.mode === this.resourceAccessMode);
		const byPass = new Map<string, FrameGraphDebugAccessEdge[]>();
		for (const access of visible) {
			const entries = byPass.get(access.nodeId) ?? []; entries.push(access); byPass.set(access.nodeId, entries);
		}
		const culledCount = visible.filter(access => snapshot.culledById.has(access.nodeId)).length;
		const note = document.createElement('p'); note.className = 'zenfg-inspector-muted';
		note.textContent = `${visible.length} declared access ${visible.length === 1 ? 'record' : 'records'} · ${byPass.size} ${byPass.size === 1 ? 'pass' : 'passes'}${culledCount ? ` · ${culledCount} culled ${culledCount === 1 ? 'access' : 'accesses'}` : ''}`;
		note.title = 'Each declared access is preserved, including repeated ranges. Retained is a compiler state, not proof of execution.';
		section.append(filters, note);
		const recordingOrders = new Map(snapshot.protocol.graph.nodes.map((node, index) => [node.id, node.recordingOrder ?? index]));
		const groups = [...byPass].sort(([left], [right]) => {
			const a = snapshot.nodeById.get(left)?.order; const b = snapshot.nodeById.get(right)?.order;
			return a === undefined ? b === undefined ? (recordingOrders.get(left) ?? 0) - (recordingOrders.get(right) ?? 0) : 1 : b === undefined ? -1 : a - b;
		});
		for (const [nodeId, accesses] of groups) {
			const selection = this.accessNodeSelection(snapshot, nodeId);
			const node = snapshot.nodeById.get(nodeId); const culled = snapshot.culledById.get(nodeId);
			const entry = document.createElement('div'); entry.className = 'zenfg-inspector-relation-entry'; entry.dataset.accessNodeId = nodeId;
			const links = document.createElement('div'); links.className = 'zenfg-inspector-relation-links';
			if (selection) {
				const link = this.createDetailLink(this.accessNodeLabel(snapshot, nodeId), selection);
				setObjectName(link, labelNode(node ?? culled!.node), nodeId);
				link.setAttribute('aria-label', this.accessNodeLabel(snapshot, nodeId)); links.append(link);
				if (this.callbacks.onReveal) links.append(this.revealButton(selection, 'passes', true));
			} else links.textContent = nodeId;
			const state = document.createElement('div'); state.className = 'zenfg-inspector-resource-pass-state';
			const compile = document.createElement('span'); compile.dataset.state = culled ? 'culled' : 'retained';
			compile.textContent = node ? `Retained · Order ${node.order}` : culled ? `Culled · not executed · ${culled.reason}` : 'Pass unavailable'; state.append(compile);
			const records = document.createElement('ul'); records.className = 'zenfg-inspector-resource-access-records';
			for (const access of accesses) {
				const record = document.createElement('li'); record.title = access.accessId;
				const mode = document.createElement('span'); mode.className = 'zenfg-inspector-resource-access-mode'; mode.dataset.access = access.mode;
				mode.textContent = access.mode === 'read' ? 'Read' : 'Write';
				record.append(mode, document.createTextNode(` · ${formatAccessFacts(access, false)}`)); records.append(record);
			}
			entry.append(links, state, records); section.append(entry);
		}
		if (groups.length === 0) {
			const empty = document.createElement('p'); empty.className = 'zenfg-inspector-muted'; empty.textContent = 'No declared accesses match this filter.'; section.append(empty);
		}
		return section;
	}

	private passAccesses(
		title: string, nodeId: string, accesses: readonly FrameGraphDebugAccess[],
		dependencies: ReturnType<typeof passDependencies>['byResource'],
	): HTMLElement {
		const section = this.relationSection(title, accesses.length);
		const byResource = new Map<string, FrameGraphDebugAccess[]>();
		for (const access of accesses) {
			const records = byResource.get(access.resource.id) ?? [];
			records.push(access);
			byResource.set(access.resource.id, records);
		}
		for (const [id, records] of byResource) {
			const name = labelResource(records[0].resource);
			const entry = this.relationEntry(name, { kind: 'resource', id });
			for (const record of records) {
				const fact = document.createElement('span');
				fact.className = 'zenfg-inspector-muted';
				fact.title = record.accessId;
				fact.textContent = formatAccessFacts(record);
				entry.append(fact);
			}
			const key = JSON.stringify([records[0].mode, id]);
			const expanded = typeof this.traceNavigation === 'object' && this.traceNavigation.expanded.has(key);
			entry.append(createResourceTrace(dependencies.get(id) ?? [], name, key, expanded,
				(other, focusKey) => this.traceLink({ kind: 'node', id: nodeId }, other, focusKey)));
			section.append(entry);
		}
		return section;
	}

	private accessRelations(title: string, accesses: readonly FrameGraphDebugAccess[]): HTMLElement {
		return this.relationGroup(title, accesses.map((access) => [
			labelResource(access.resource),
			{ kind: 'resource', id: access.resource.id },
			formatAccessFacts(access),
		]));
	}

	private relationSection(title: string, count: number): HTMLElement {
		const section = document.createElement('section');
		const heading = document.createElement('h3');
		heading.textContent = `${title} ${count}`;
		section.appendChild(heading);
		if (!count) {
			const empty = document.createElement('span');
			empty.className = 'zenfg-inspector-muted';
			empty.textContent = 'None';
			section.appendChild(empty);
		}
		return section;
	}

	private relationEntry(label: string, selection: Selection): HTMLElement {
		const entry = document.createElement('div');
		entry.className = 'zenfg-inspector-relation-entry';
		const links = document.createElement('div');
		links.className = 'zenfg-inspector-relation-links';
		links.appendChild(this.createDetailLink(label, selection));
		if (this.callbacks.onReveal) links.appendChild(this.revealButton(selection, this.primaryPage(selection), true));
		entry.appendChild(links);
		return entry;
	}

	private relationGroup(title: string, relations: readonly DetailRelation[]): HTMLElement {
		const section = this.relationSection(title, relations.length);
		for (const [label, selection, description] of relations) {
			const entry = this.relationEntry(label, selection);
			if (description !== undefined) {
				const metadata = document.createElement('span');
				metadata.className = 'zenfg-inspector-muted';
				metadata.textContent = description;
				entry.appendChild(metadata);
			}
			section.appendChild(entry);
		}
		return section;
	}

	private selectRelated(selection: Selection): void {
		this.clearLinkHover();
		this.callbacks.onSelect(selection);
	}

	private viewResourceButton(snapshot: FrameGraphDebugViewModel, resourceId: string): HTMLButtonElement {
		return this.createDetailLink(`View resource · ${resourceLabel(snapshot, resourceId)}`,
			{ kind: 'resource', id: resourceId });
	}

	private createDetailLink(label: string, selection: Selection, onSelect = () => this.selectRelated(selection)): HTMLButtonElement {
		const link = createRelationButton(label, selection, onSelect);
		link.addEventListener('mouseenter', () => {
			this.hoveredLink = link;
			this.callbacks.onHover(selection);
		});
		link.addEventListener('mouseleave', () => {
			if (this.hoveredLink === link) this.clearLinkHover();
		});
		link.addEventListener('focus', () => {
			this.hoveredLink = link;
			this.callbacks.onHover(selection);
		});
		link.addEventListener('blur', () => {
			if (this.hoveredLink === link) this.clearLinkHover();
		});
		return link;
	}

	private clearLinkHover(): void {
		if (!this.hoveredLink) return;
		this.hoveredLink = undefined;
		this.callbacks.onHover(undefined);
	}

	private summary(rows: readonly (readonly [string, string | HTMLElement])[]): HTMLElement {
		const summary = document.createElement('dl');
		summary.className = 'zenfg-inspector-inspector-summary';
		for (const [label, value] of rows) {
			const term = document.createElement('dt');
			term.textContent = label;
			const description = document.createElement('dd');
			if (typeof value === 'string') {
				description.textContent = value;
				description.title = value;
			} else {
				description.appendChild(value);
			}
			summary.append(term, description);
		}
		return summary;
	}

	private accessNodeLabel(snapshot: FrameGraphDebugViewModel, nodeId: string): string {
		const node = snapshot.nodeById.get(nodeId);
		if (node) return labelNode(node);
		const culled = snapshot.culledById.get(nodeId);
		return culled ? `${labelNode(culled.node)} (culled)` : nodeId;
	}

	private accessNodeSelection(snapshot: FrameGraphDebugViewModel, nodeId: string): Selection | undefined {
		return resolveNodeSelection(snapshot, nodeId);
	}

	private nodeLink(snapshot: FrameGraphDebugViewModel, id: string): string | HTMLButtonElement {
		const selected = resolveNodeSelection(snapshot, id);
		return selected ? this.createDetailLink(this.accessNodeLabel(snapshot, id), selected) : id;
	}

	private primaryPage(selection: Selection): WorkbenchTab {
		switch (selection.kind) {
			case 'node': case 'culled': case 'group': return 'passes';
			case 'resource': return 'resources';
			case 'allocation': return 'memory';
			case 'root': case 'segment': return 'diagnostics';
		}
	}

	private revealButton(selection: Selection, page: WorkbenchTab, iconOnly = false): HTMLButtonElement {
		const label = `Locate in ${page[0].toUpperCase()}${page.slice(1)}`;
		const reveal = () => {
			this.clearLinkHover();
			this.callbacks.onReveal?.(selection, page);
		};
		if (iconOnly) {
			const name = this.snapshot ? this.selectionTitle(this.snapshot, selection) : selectionKey(selection);
			return createIconAction('locate', `${label}: ${name}`, reveal);
		}
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'zenfg-inspector-inline-action';
		button.append(createPanelIcon('locate'), document.createTextNode(label));
		button.addEventListener('click', reveal);
		return button;
	}

	private createLocationActions(snapshot: FrameGraphDebugViewModel, selection: Selection): HTMLElement {
		const actions = document.createElement('div');
		actions.className = 'zenfg-inspector-detail-actions';
		if (!this.callbacks.onReveal) return actions;
		actions.appendChild(this.revealButton(selection, this.primaryPage(selection)));
		if (selection.kind === 'node' || selection.kind === 'group' || selection.kind === 'resource' || selection.kind === 'root') {
			actions.appendChild(this.revealButton(selection, 'graph'));
		}
		if (selection.kind === 'resource') {
			const resource = snapshot.resourceById.get(selection.id);
			if (resource && (resource.origin === 'transient' || snapshot.allocationById.has(resource.physicalResourceId ?? ''))) actions.appendChild(this.revealButton(selection, 'memory'));
		}
		if (selection.kind === 'culled') {
			const note = document.createElement('span');
			note.className = 'zenfg-inspector-muted';
			note.textContent = 'Culled passes are absent from Graph. Locate them in Passes.';
			actions.appendChild(note);
		}
		return actions;
	}

	private selectionId(snapshot: FrameGraphDebugViewModel, selection: Selection): string | undefined {
		if ('id' in selection) return selection.id;
		if (selection.kind === 'group') return snapshot.groupByPathKey.get(selection.pathKey)?.id;
		if (selection.kind === 'segment') return snapshot.segmentByIndex.get(selection.index)?.id;
		return undefined;
	}

	private copyId(id: string): HTMLElement {
		const host = document.createElement('span');
		host.className = 'zenfg-inspector-copy-id';
		const code = document.createElement('code');
		code.textContent = id;
		code.title = id;
		const status = document.createElement('span');
		status.className = 'zenfg-inspector-detail-copy-status';
		status.setAttribute('role', 'status');
		const button = createIconAction('copy', 'Copy full object ID', () => {
			void writeClipboardText(id).then(() => { status.textContent = 'Copied'; }, () => { status.textContent = 'Copy failed'; });
		});
		host.append(code, button, status);
		return host;
	}

	private createDiagnostics(snapshot: FrameGraphDebugViewModel, selection: Selection): HTMLElement | undefined {
		let diagnostics: FrameGraphDebugViewModel['protocol']['diagnostics'] = [];
		if (selection.kind === 'node' || selection.kind === 'culled') diagnostics = snapshot.diagnosticsByNodeId.get(selection.id) ?? [];
		else if (selection.kind === 'resource') diagnostics = snapshot.diagnosticsByResourceId.get(selection.id) ?? [];
		else if (selection.kind === 'allocation') {
			const resourceIds = new Set(snapshot.allocationById.get(selection.id)?.resourceIds);
			diagnostics = snapshot.protocol.diagnostics.filter((diagnostic) => diagnostic.resourceId !== undefined && resourceIds.has(diagnostic.resourceId));
		} else if (selection.kind === 'group') {
			const groupId = snapshot.groupByPathKey.get(selection.pathKey)?.id;
			if (groupId === undefined) return undefined;
			const groups = groupSubtree(snapshot, groupId);
			diagnostics = snapshot.protocol.diagnostics.filter((diagnostic) => {
				const nodeGroup = diagnostic.nodeId ? snapshot.canonicalNodeById.get(diagnostic.nodeId)?.groupId : undefined;
				const resourceGroup = diagnostic.resourceId ? snapshot.resourceById.get(diagnostic.resourceId)?.debugGroupId : undefined;
				return (nodeGroup !== undefined && groups.has(nodeGroup)) || (resourceGroup !== undefined && groups.has(resourceGroup));
			});
		}
		if (!diagnostics.length) return undefined;
		const section = document.createElement('section');
		section.className = 'zenfg-inspector-detail-diagnostics';
		const heading = document.createElement('h3');
		heading.textContent = `Related diagnostics ${diagnostics.length}`;
		section.appendChild(heading);
		for (const diagnostic of diagnostics) {
			const entry = document.createElement('article');
			entry.dataset.severity = diagnostic.severity;
			const label = document.createElement('strong');
			label.textContent = `${diagnostic.severity} · ${diagnostic.code}`;
			const message = document.createElement('p');
			message.textContent = diagnostic.message;
			entry.append(label, message);
			if (diagnostic.nodeId) {
				const node = resolveNodeSelection(snapshot, diagnostic.nodeId);
				if (node) entry.appendChild(this.createDetailLink(this.accessNodeLabel(snapshot, diagnostic.nodeId), node));
			}
			if (diagnostic.resourceId) entry.appendChild(this.viewResourceButton(snapshot, diagnostic.resourceId));
			section.appendChild(entry);
		}
		return section;
	}
}
