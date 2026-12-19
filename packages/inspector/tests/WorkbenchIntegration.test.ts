import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import type { FrameGraphSnapshot } from '@zenfg/snapshot';
import { Window } from 'happy-dom';
import { FrameGraphInspector } from '../src/FrameGraphInspector.ts';
import { DetailLayout } from '../src/panelDetailLayout.ts';

function fixture(name = 'full-webgpu'): FrameGraphSnapshot {
	return JSON.parse(readFileSync(resolve(`packages/snapshot/fixtures/${name}.fgsnapshot.json`), 'utf8')) as FrameGraphSnapshot;
}

function installDom(): Window {
	const window = new Window({ url: 'http://localhost/' });
	Reflect.set(globalThis, 'window', window);
	Reflect.set(globalThis, 'document', window.document);
	Reflect.set(globalThis, 'navigator', window.navigator);
	Reflect.set(globalThis, 'Event', window.Event);
	Reflect.set(globalThis, 'HTMLElement', window.HTMLElement);
	return window;
}

function mount(): FrameGraphInspector {
	const panel = new FrameGraphInspector({ maxGraphElements: 1 });
	document.body.appendChild(panel.dom);
	return panel;
}

function element<T extends HTMLElement = HTMLElement>(root: HTMLElement, selector: string): T {
	const found = root.querySelector<T>(selector);
	assert.ok(found, `Missing ${selector}`);
	return found;
}

function button(root: HTMLElement, text: string): HTMLButtonElement {
	const found = [...root.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === text);
	assert.ok(found, `Missing button ${text}`);
	return found;
}

function tabs(panel: FrameGraphInspector): HTMLElement { return element(panel.dom, '.zenfg-inspector-workbench-tabs'); }
function aside(panel: FrameGraphInspector): HTMLElement { return element(panel.dom, '.zenfg-inspector-inspector'); }

function trackedSnapshot(state: 'retained' | 'culled' | 'missing', reverse = false): FrameGraphSnapshot {
	const source = fixture('minimal');
	const tracked: FrameGraphSnapshot['graph']['nodes'][number] = {
		id: 'node:tracked', recordingOrder: 0, kind: 'compute', label: 'Tracked', sideEffect: false,
		compileState: state === 'retained' ? { status: 'retained', executionOrder: 0 } : { status: 'culled', reason: 'no-longer-reachable' },
	};
	const other: FrameGraphSnapshot['graph']['nodes'][number] = {
		id: 'node:other', recordingOrder: 1, kind: 'compute', label: 'Other', sideEffect: false,
		compileState: { status: 'retained', executionOrder: state === 'retained' ? 1 : 0 },
	};
	const nodes = (state === 'missing' ? [other] : reverse ? [other, tracked] : [tracked, other])
		.map((node, recordingOrder) => ({ ...node, recordingOrder }));
	return { ...source, graph: { ...source.graph, nodes, segments: [{ id: 'segment:work', order: 0, kind: 'frame-graph',
		nodeIds: state === 'retained' ? ['node:tracked', 'node:other'] : ['node:other'],
	}] } };
}

test('Export keyboard navigation and item actions return focus to the visible trigger', async () => {
	const window = installDom();
	const panel = mount();
	let finishCopy: (() => void) | undefined;
	Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
		writeText: () => new Promise<void>(resolve => { finishCopy = resolve; }),
	} });
	try {
		panel.setSnapshot(fixture());
		const trigger = element<HTMLButtonElement>(panel.dom, '.zenfg-inspector-export-action');
		const menu = element(panel.dom, '.zenfg-inspector-export-menu');
		const download = element<HTMLButtonElement>(menu, '.zenfg-inspector-download-action');
		const copy = element<HTMLButtonElement>(menu, '.zenfg-inspector-copy-action');
		trigger.focus(); trigger.click();
		assert.equal(menu.hidden, false);
		assert.equal(document.activeElement === download, true, "Expected focus on download");
		for (const [key, target] of [['ArrowDown', copy], ['ArrowUp', download], ['End', copy], ['Home', download]] as const) {
			const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
			document.activeElement!.dispatchEvent(event as unknown as KeyboardEvent);
			assert.equal(event.defaultPrevented, true);
			assert.equal(document.activeElement === target, true, "Expected focus on target");
		}
		download.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as KeyboardEvent);
		assert.equal(menu.hidden, true);
		assert.equal(document.activeElement === trigger, true, "Expected focus on trigger");
		let downloads = 0;
		panel.downloadSnapshot = () => { downloads++; assert.equal(document.activeElement === trigger, true, "Expected focus on trigger"); };
		trigger.click(); download.click();
		assert.equal(downloads, 1);
		assert.equal(menu.hidden, true);
		assert.equal(document.activeElement === trigger, true, "Expected focus on trigger");
		trigger.click(); copy.focus(); copy.click();
		assert.equal(menu.hidden, true);
		assert.equal(document.activeElement === trigger, true, "Expected focus on trigger");
		assert.equal(copy.disabled, true, 'Copy remains busy after the menu closes');
		assert.equal(copy.getAttribute('aria-busy'), 'true');
	} finally {
		panel.destroy();
		finishCopy?.();
		await Promise.resolve();
		window.close();
	}
});

test('Export dismisses on keyboard focus and outside clicks without stealing the destination focus', () => {
	const window = installDom();
	const panel = mount();
	const outside = document.createElement('button');
	document.body.append(outside);
	try {
		panel.setSnapshot(fixture());
		button(tabs(panel), 'Passes').click();
		const search = element<HTMLInputElement>(panel.dom, 'input[aria-label="Search pass, ID or group"]');
		const trigger = element<HTMLButtonElement>(panel.dom, '.zenfg-inspector-export-action');
		const menu = element(panel.dom, '.zenfg-inspector-export-menu');
		trigger.click();
		element<HTMLButtonElement>(menu, '.zenfg-inspector-copy-action').focus();
		assert.equal(menu.hidden, false, 'Moving between menu items keeps the menu open');
		search.focus();
		assert.equal(menu.hidden, true);
		assert.equal(trigger.getAttribute('aria-expanded'), 'false');
		for (const key of ['End', 'Home', 'ArrowUp', 'ArrowDown']) {
			const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
			search.dispatchEvent(event as unknown as KeyboardEvent);
			assert.equal(event.defaultPrevented, false, `${key} belongs to the focused input`);
			assert.equal(document.activeElement === search, true, "Expected focus on search");
		}
		trigger.click(); outside.focus();
		assert.equal(menu.hidden, true);
		assert.equal(document.activeElement === outside, true, "Expected focus on outside");
		trigger.click(); document.body.click();
		assert.equal(menu.hidden, true, 'Clicks outside the entire embedded Inspector dismiss Export');
	} finally { panel.destroy(); outside.remove(); window.close(); }
});

test('Export listeners isolate embedded instances and are removed on destroy', () => {
	const window = installDom();
	const first = mount();
	const second = mount();
	const outside = document.createElement('button');
	document.body.append(outside);
	try {
		first.setSnapshot(fixture()); second.setSnapshot(fixture());
		const firstTrigger = element<HTMLButtonElement>(first.dom, '.zenfg-inspector-export-action');
		const firstMenu = element(first.dom, '.zenfg-inspector-export-menu');
		const secondTrigger = element<HTMLButtonElement>(second.dom, '.zenfg-inspector-export-action');
		const secondMenu = element(second.dom, '.zenfg-inspector-export-menu');
		firstTrigger.click();
		assert.equal(firstMenu.hidden, false);
		assert.equal(secondMenu.hidden, true);
		secondTrigger.click();
		assert.equal(firstMenu.hidden, true);
		assert.equal(secondMenu.hidden, false);
		first.destroy();
		assert.equal(secondMenu.hidden, false, 'Destroying a peer leaves the active menu alone');
		second.destroy();
		secondMenu.hidden = false;
		outside.focus(); outside.click();
		assert.equal(secondMenu.hidden, false, 'Detached menu is no longer reached by document listeners');
	} finally { first.destroy(); second.destroy(); outside.remove(); window.close(); }
});

test('workbench first snapshot opens Graph with no selection or detail panel', () => {
	const window = installDom();
	const panel = mount();
	try {
		panel.setSnapshot(fixture());
		assert.equal(button(tabs(panel), 'Graph').getAttribute('aria-selected'), 'true');
		assert.equal(aside(panel).hidden, true);
		assert.equal(element(panel.dom, '.zenfg-inspector-workspace').classList.contains('inspector-open'), false);
		assert.equal(element<HTMLButtonElement>(panel.dom, '.zenfg-inspector-open-inspector').hidden, true);
		assert.equal(panel.dom.querySelector('[data-selection].selected'), null);
		assert.equal(panel.dom.querySelector('.zenfg-inspector-capture-context'), null);
		button(tabs(panel), 'Overview').click();
		assert.match(element(panel.dom, '.zenfg-inspector-capture-details').textContent!, /Frame42.*2026-06-15/);
	} finally { panel.destroy(); window.close(); }
});

test('each snapshot clears the selected pass across reused IDs, reordering, compile state changes and removal', () => {
	const window = installDom();
	const panel = mount();
	try {
		panel.setSnapshot(trackedSnapshot('retained'));
		button(tabs(panel), 'Passes').click();
		const passes = element(panel.dom, '.zenfg-inspector-passes-view');
		for (const next of [trackedSnapshot('retained', true), trackedSnapshot('culled', true),
			trackedSnapshot('retained'), trackedSnapshot('missing')]) {
			button(passes, 'Tracked').click();
			assert.equal(aside(panel).hidden, false);
			assert.match(element(aside(panel), 'header strong').textContent!, /^Tracked/);
			panel.setSnapshot(next);
			assert.equal(button(tabs(panel), 'Passes').getAttribute('aria-selected'), 'true');
			assert.equal(aside(panel).hidden, true);
			assert.equal(element(aside(panel), 'header strong').textContent, 'Inspector');
			assert.equal(element(panel.dom, '.zenfg-inspector-open-inspector').hidden, true);
			assert.equal(passes.querySelector('tr.selected'), null);
		}
	} finally { panel.destroy(); window.close(); }
});

test('refresh moves focus from the disappearing Inspector button to the current view tab', () => {
	const window = installDom();
	const panel = mount();
	try {
		const source = fixture();
		panel.setSnapshot(source);
		const tab = button(tabs(panel), 'Passes');
		tab.click();
		button(element(panel.dom, '.zenfg-inspector-passes-view'), 'scene').click();
		element<HTMLButtonElement>(aside(panel), '.zenfg-inspector-inspector-close').click();
		const reopen = element<HTMLButtonElement>(panel.dom, '.zenfg-inspector-open-inspector');
		assert.equal(reopen.hidden, false);
		reopen.focus();
		panel.setSnapshot(source);
		assert.equal(reopen.hidden, true);
		assert.equal(document.activeElement === tab, true);
	} finally { panel.destroy(); window.close(); }
});

test('only successful snapshot replacements clear selection, trace history and the inactive Passes scope', async () => {
	const window = installDom();
	const panel = mount();
	const outside = document.createElement('input');
	document.body.append(outside);
	try {
		const source = fixture();
		const file = (text: string) => new window.File([text], 'frame.json') as unknown as File;
		panel.setSnapshot(source);
		const passes = element(panel.dom, '.zenfg-inspector-passes-view');
		const scope = element(passes, '.zenfg-inspector-pass-scope');
		const traceBack = () => aside(panel).querySelector('.zenfg-inspector-trace-back');
		const traceFromGroup = () => {
			button(tabs(panel), 'Passes').click();
			button(passes, 'Group Hierarchy').click();
			element<HTMLButtonElement>(passes, '[aria-label="View passes in group Main / PostFX"]').click();
			button(passes, 'present').click();
			button(aside(panel), 'Relations').click();
			const trace = element(aside(panel), '.zenfg-inspector-resource-trace');
			element(trace, 'summary').click();
			element<HTMLButtonElement>(trace, 'button').click();
			assert.ok(traceBack());
			assert.equal(scope.hidden, false);
		};
		traceFromGroup();
		assert.throws(() => panel.setSnapshot({} as FrameGraphSnapshot));
		await panel.importSnapshot(file('{'));
		panel.setCaptureSnapshotProvider(() => undefined);
		await panel.captureSnapshot();
		let finish!: (snapshot: FrameGraphSnapshot) => void;
		panel.setCaptureSnapshotProvider(() => new Promise<FrameGraphSnapshot>(resolve => { finish = resolve; }));
		const pending = panel.captureSnapshot();
		panel.setCaptureSnapshotProvider(() => source);
		finish(source);
		await pending;
		assert.equal(aside(panel).hidden, false);
		assert.equal(element(aside(panel), 'header strong').textContent, 'scene');
		assert.ok(traceBack());
		assert.equal(scope.hidden, false);

		const replacements = [
			() => panel.captureSnapshot(),
			() => panel.importSnapshot(file(JSON.stringify(source))),
			() => panel.setSnapshot(source),
		];
		for (const [index, replace] of replacements.entries()) {
			if (index > 0) traceFromGroup();
			button(tabs(panel), 'Resources').click();
			outside.focus();
			await replace();
			assert.equal(document.activeElement === outside, true);
			assert.equal(button(tabs(panel), 'Resources').getAttribute('aria-selected'), 'true');
			assert.equal(aside(panel).hidden, true);
			assert.equal(element(panel.dom, '.zenfg-inspector-open-inspector').hidden, true);
			button(tabs(panel), 'Passes').click();
			assert.equal(scope.hidden, true);
			assert.equal(passes.querySelectorAll('.zenfg-inspector-pass-table tr[data-selection-key]').length, 4);
			button(passes, 'scene').click();
			assert.equal(traceBack(), null);
		}
	} finally { panel.destroy(); outside.remove(); window.close(); }
});

test('Overview uses full width while retaining selection and detail open preference', () => {
	const window = installDom();
	const panel = mount();
	try {
		panel.setSnapshot(fixture());
		button(tabs(panel), 'Passes').click();
		button(element(panel.dom, '.zenfg-inspector-passes-view'), 'scene').click();
		const workspace = element(panel.dom, '.zenfg-inspector-workspace');
		assert.equal(workspace.classList.contains('inspector-open'), true);
		button(tabs(panel), 'Overview').click();
		assert.equal(workspace.classList.contains('inspector-open'), false);
		assert.equal(aside(panel).classList.contains('unavailable'), true);
		button(tabs(panel), 'Passes').click();
		assert.equal(workspace.classList.contains('inspector-open'), true);
		assert.equal(element(aside(panel), 'header strong').textContent, 'scene');
	} finally { panel.destroy(); window.close(); }
});

test('Overview pass shortcuts clear filters, return to the list and preserve pass sorting', () => {
	const window = installDom();
	const panel = mount();
	try {
		panel.setSnapshot(fixture());
		button(tabs(panel), 'Passes').click();
		const passes = element(panel.dom, '.zenfg-inspector-passes-view');
		const search = element<HTMLInputElement>(passes, 'input[aria-label="Search pass, ID or group"]');
		const kind = element<HTMLSelectElement>(passes, 'select[aria-label="Pass kind"]');
		const state = element<HTMLSelectElement>(passes, 'select[aria-label="Pass compile state"]');
		const sort = element<HTMLSelectElement>(passes, 'select[aria-label="Sort passes"]');
		const filterToCulled = () => {
			search.value = 'unused'; search.dispatchEvent(new Event('input'));
			kind.value = 'compute'; kind.dispatchEvent(new Event('change'));
			state.value = 'culled'; state.dispatchEvent(new Event('change'));
		};
		const scopeToPostFX = () => {
			button(passes, 'Group Hierarchy').click();
			element<HTMLButtonElement>(passes, 'button[aria-label="View passes in group Main / PostFX"]').click();
			assert.equal(element(passes, '.zenfg-inspector-pass-scope').hidden, false);
			assert.equal(passes.querySelectorAll('[id$="pass-list-panel"] tbody tr[data-selection-key]').length, 1);
		};
		const assertUnfiltered = () => {
			assert.equal(button(tabs(panel), 'Passes').getAttribute('aria-selected'), 'true');
			assert.equal(button(passes, 'Pass List').getAttribute('aria-selected'), 'true');
			assert.equal(search.value, ''); assert.equal(kind.value, 'all'); assert.equal(state.value, 'all');
			assert.equal(sort.value, 'time');
			assert.equal(element(passes, '.zenfg-inspector-pass-scope').hidden, true);
			assert.equal(passes.querySelectorAll('[id$="pass-list-panel"] tbody tr[data-selection-key]').length, 4);
		};
		button(passes, 'CPU').click();
		sort.value = 'time'; sort.dispatchEvent(new Event('change'));
		scopeToPostFX();
		filterToCulled();
		button(passes, 'Group Hierarchy').click();
		button(tabs(panel), 'Overview').click();
		const overview = element(panel.dom, '.zenfg-inspector-overview-view');
		button(overview, 'View all passes').click();
		assertUnfiltered();
		assert.equal(aside(panel).hidden, true);
		scopeToPostFX();
		filterToCulled();
		button(tabs(panel), 'Overview').click();
		button(overview, 'GPU').click();
		button(overview, 'scene').click();
		assertUnfiltered();
		assert.equal(aside(panel).hidden, false);
		assert.equal(element(aside(panel), 'header strong').textContent, 'scene');
		assert.ok(button(passes, 'scene').closest('tr')?.classList.contains('selected'));
		scopeToPostFX();
		button(tabs(panel), 'Overview').click();
		button(overview, '1 Culled').click();
		assert.equal(element(passes, '.zenfg-inspector-pass-scope').hidden, true);
		assert.equal(state.value, 'culled');
		assert.equal(sort.value, 'time');
		assert.ok(button(passes, 'unused').closest('tr'));
	} finally { panel.destroy(); window.close(); }
});

test('Overview and Passes share timing focus while keeping pass order and filters independent', () => {
	const window = installDom(); const panel = mount();
	try {
		const source = fixture();
		panel.setSnapshot({ ...source, timings: { ...source.timings, cpu: { status: 'available', executionDurationMicros: 1200,
			nodes: [{ nodeId: 'node:scene', durationMicros: 100 }, { nodeId: 'node:external', durationMicros: 800 }, { nodeId: 'node:present', durationMicros: 0 }],
		} } });
		const passes = element(panel.dom, '.zenfg-inspector-passes-view');
		const overview = element(panel.dom, '.zenfg-inspector-overview-view');
		const sourceOf = (root: HTMLElement) => element<HTMLTableElement>(root, '.zenfg-inspector-timing-table').dataset.source;
		assert.equal(passes.querySelector('tbody tr'), null, 'timing choice does not eagerly create inactive lists');
		button(tabs(panel), 'Overview').click(); button(overview, 'CPU').click(); button(overview, 'View all passes').click();
		assert.equal(sourceOf(passes), 'cpu');
		const sort = element<HTMLSelectElement>(passes, '[aria-label="Sort passes"]');
		const passOrder = () => [...passes.querySelectorAll<HTMLElement>('.zenfg-inspector-pass-table tr[data-selection-key]')].map(row => row.dataset.selectionKey);
		sort.value = 'time'; sort.dispatchEvent(new Event('change'));
		assert.equal(passOrder()[0], 'node:node:external');
		button(passes, 'GPU').click(); assert.equal(passOrder()[0], 'node:node:scene');
		sort.value = 'order'; sort.dispatchEvent(new Event('change')); const executionOrder = passOrder();
		button(passes, 'CPU').click(); assert.deepEqual(passOrder(), executionOrder);
		button(passes, 'Group Hierarchy').click();
		element<HTMLButtonElement>(passes, '[aria-label="View passes in group Main / PostFX"]').click();
		const search = element<HTMLInputElement>(passes, '[aria-label="Search pass, ID or group"]');
		search.value = 'present'; search.dispatchEvent(new Event('input'));
		button(tabs(panel), 'Overview').click(); button(overview, 'GPU').click();
		assert.equal(sourceOf(passes), 'cpu', 'inactive list retains its DOM until opened');
		button(tabs(panel), 'Passes').click(); assert.equal(sourceOf(passes), 'gpu');
		assert.equal(search.value, 'present'); assert.equal(sort.value, 'order');
		assert.equal(element(passes, '.zenfg-inspector-pass-scope').hidden, false);
		assert.deepEqual(passOrder(), ['node:node:present']);
	} finally { panel.destroy(); window.close(); }
});

test('explicit timing choices survive lazy capture refreshes and remain isolated per Inspector', () => {
	const window = installDom(); const panel = mount(); const peer = mount();
	try {
		const source = fixture(); panel.setSnapshot(source); peer.setSnapshot(source);
		button(tabs(panel), 'Passes').click(); const passes = element(panel.dom, '.zenfg-inspector-passes-view');
		button(passes, 'CPU').focus(); button(passes, 'CPU').click();
		assert.strictEqual(document.activeElement, button(passes, 'CPU'));
		button(tabs(panel), 'Graph').click(); panel.setSnapshot(source);
		button(tabs(panel), 'Overview').click();
		assert.equal(element<HTMLTableElement>(panel.dom, '.zenfg-inspector-overview-timings').dataset.source, 'cpu');
		assert.match(element(panel.dom, '.zenfg-inspector-overview-coverage').textContent!, /CPU.*Not collected/);
		button(tabs(panel), 'Passes').click();
		assert.equal(element<HTMLTableElement>(passes, '.zenfg-inspector-pass-table').dataset.source, 'cpu');
		assert.equal(passes.querySelector('.zenfg-inspector-timing-bar'), null, 'missing CPU measurements do not acquire GPU bars');
		button(tabs(peer), 'Overview').click();
		assert.equal(element<HTMLTableElement>(peer.dom, '.zenfg-inspector-overview-timings').dataset.source, 'gpu');
	} finally { panel.destroy(); peer.destroy(); window.close(); }
});

test('focused Overview shortcuts move keyboard focus to the visible destination tab', () => {
	const window = installDom();
	const panel = mount();
	try {
		panel.setSnapshot(fixture());
		for (const [label, tab] of [['1 Culled', 'Passes'], ['View all passes', 'Passes'], ['View resources', 'Resources'], ['View memory', 'Memory'], ['View diagnostics', 'Diagnostics']] as const) {
			button(tabs(panel), 'Overview').click();
			const origin = button(element(panel.dom, '.zenfg-inspector-overview-view'), label);
			origin.focus(); origin.click();
			const destination = element<HTMLButtonElement>(tabs(panel), 'button[aria-selected="true"]');
			assert.ok(destination.textContent?.startsWith(tab), `${label} activates ${tab}`);
			assert.strictEqual(document.activeElement, destination, `${label} places focus on ${tab}`);
			assert.equal(destination.getAttribute('aria-selected'), 'true');
			assert.equal(destination.closest('[hidden], [inert]'), null);
		}
	} finally { panel.destroy(); window.close(); }
});

test('same-name Overview pass reveals focus the destination without changing other focus policies', () => {
	const window = installDom();
	const panel = mount();
	try {
		const source = fixture();
		const label = `Long ${'namespace.'.repeat(25)}shadow.depth.1`;
		panel.setSnapshot({ ...source, graph: { ...source.graph,
			nodes: source.graph.nodes.map(node => node.id === 'node:scene' || node.id === 'node:present' ? { ...node, label } : node),
		} });
		const overview = element(panel.dom, '.zenfg-inspector-overview-view');
		for (const width of [1280, 800]) {
			const workspace = element(panel.dom, '.zenfg-inspector-workspace');
			workspace.getBoundingClientRect = () => ({ width, height: 600, x: 0, y: 0, left: 0, right: width, top: 0, bottom: 600, toJSON: () => ({}) });
			button(tabs(panel), 'Overview').click();
			const pass = element<HTMLButtonElement>(overview, 'tr[data-node-id="node:present"] .zenfg-inspector-overview-pass');
			pass.focus(); pass.click();
			assert.strictEqual(document.activeElement, button(tabs(panel), 'Passes'), `${width}px reveal finishes on the destination tab`);
			assert.ok(element(panel.dom, '.zenfg-inspector-passes-view tr[data-selection-key="node:node:present"]').classList.contains('selected'));
			assert.equal(button(tabs(panel), 'Passes').closest('[hidden], [inert]'), null);
			if (width === 800) assert.equal(aside(panel).hidden, true, 'drawer closes before keyboard navigation resumes on Passes');
		}
		// A programmatic activation while focus remains in the command bar must
		// not impose the Overview-to-tab keyboard handoff on that external focus.
		button(tabs(panel), 'Overview').click();
		const exportButton = element<HTMLButtonElement>(panel.dom, '.zenfg-inspector-export-action');
		exportButton.focus();
		button(overview, 'View resources').click();
		assert.strictEqual(document.activeElement, exportButton);
	} finally { panel.destroy(); window.close(); }
});

test('nonactive pages render on demand and retain old DOM until activated after capture', () => {
	const window = installDom();
	const panel = mount();
	try {
		const source = fixture();
		panel.setSnapshot(source);
		const memory = element(panel.dom, '.zenfg-inspector-memory-view');
		assert.equal(memory.querySelector('.zenfg-inspector-memory-resource'), null);
		assert.equal(panel.dom.querySelector('.zenfg-inspector-passes-view tbody tr'), null);
		button(tabs(panel), 'Memory').click();
		const row = element(memory, '.zenfg-inspector-memory-allocation');
		assert.match(row.textContent!, /scene-color/);
		button(tabs(panel), 'Passes').click();
		panel.setSnapshot({ ...source, capture: { ...source.capture, frameIndex: 43 }, graph: { ...source.graph,
			resources: source.graph.resources.map((resource) => resource.id === 'resource:scene-color' ? { ...resource, label: 'Renamed scene buffer' } : resource),
		} });
		assert.strictEqual(memory.querySelector('.zenfg-inspector-memory-allocation'), row);
		assert.doesNotMatch(memory.textContent!, /Renamed scene buffer/);
		button(tabs(panel), 'Memory').click();
		assert.notStrictEqual(memory.querySelector('.zenfg-inspector-memory-resource'), row);
		assert.match(memory.textContent!, /Renamed scene buffer/);
	} finally { panel.destroy(); window.close(); }
});

test('ordinary relation selection preserves list filters, explicit locate clears them and reveals the target', () => {
	const window = installDom();
	const panel = mount();
	try {
		panel.setSnapshot(fixture());
		button(tabs(panel), 'Passes').click();
		const passes = element(panel.dom, '.zenfg-inspector-passes-view');
		const search = element<HTMLInputElement>(passes, 'input[aria-label="Search pass, ID or group"]');
		search.value = 'scene'; search.dispatchEvent(new Event('input', { bubbles: true }));
		button(passes, 'scene').click();
		button(aside(panel), 'Relations').click();
		button(aside(panel), 'present').click();
		assert.equal(search.value, 'scene');
		assert.equal(button(tabs(panel), 'Passes').getAttribute('aria-selected'), 'true');
		assert.equal(element(aside(panel), 'header strong').textContent, 'present');
		assert.equal([...passes.querySelectorAll('tbody button')].some((candidate) => candidate.textContent === 'present'), false);
		button(aside(panel), 'Locate in Passes').click();
		assert.equal(search.value, '');
		assert.ok(button(passes, 'present').closest('tr')?.classList.contains('selected'));
	} finally { panel.destroy(); window.close(); }
});

test('Escape closes the inner export menu before detail and never reaches an outer panel handler', () => {
	const window = installDom();
	const panel = mount();
	try {
		panel.setSnapshot(fixture());
		button(tabs(panel), 'Passes').click();
		button(element(panel.dom, '.zenfg-inspector-passes-view'), 'scene').click();
		const exportButton = element<HTMLButtonElement>(panel.dom, '[aria-haspopup="menu"]');
		exportButton.click();
		const menu = element(panel.dom, '.zenfg-inspector-export-menu');
		assert.equal(menu.hidden, false);
		let escaped = 0;
		panel.dom.addEventListener('keydown', () => { escaped++; });
		const menuEscape = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
		menu.dispatchEvent(menuEscape as unknown as KeyboardEvent);
		assert.equal(menu.hidden, true);
		assert.equal(menuEscape.defaultPrevented, true);
		assert.equal(aside(panel).hidden, false);
		assert.equal(escaped, 0);
		const detailEscape = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
		button(aside(panel), 'Summary').dispatchEvent(detailEscape as unknown as KeyboardEvent);
		assert.equal(aside(panel).hidden, true);
		assert.equal(detailEscape.defaultPrevented, true);
		assert.equal(escaped, 0);
	} finally { panel.destroy(); window.close(); }
});

test('drawer reveal to another page closes onto that page tab instead of a now-hidden original row', () => {
	const window = installDom();
	const panel = mount();
	try {
		const workspace = element(panel.dom, '.zenfg-inspector-workspace');
		workspace.getBoundingClientRect = () => ({ width: 800, height: 600, x: 0, y: 0, left: 0, right: 800, top: 0, bottom: 600, toJSON: () => ({}) });
		panel.setSnapshot(fixture());
		button(tabs(panel), 'Resources').click();
		const original = button(element(panel.dom, '.zenfg-inspector-resources-view'), 'scene-color');
		original.focus(); original.click();
		assert.equal(aside(panel).getAttribute('aria-modal'), 'true');
		assert.equal(element(panel.dom, '.zenfg-inspector-main').inert, true);
		button(aside(panel), 'Locate in Memory').click();
		assert.equal(aside(panel).hidden, true);
		assert.ok(original.closest('[hidden]'));
		assert.strictEqual(document.activeElement, button(tabs(panel), 'Memory'));
		assert.equal(element(panel.dom, '.zenfg-inspector-main').inert, false);
	} finally { panel.destroy(); window.close(); }
});

test('drawer closing and destruction restore an available origin or the current tab', () => {
	const window = installDom();
	try {
		for (const finish of ['close', 'destroy'] as const) {
			for (const originState of ['visible', 'hidden', 'inert', 'removed'] as const) {
				const host = document.createElement('div');
				const chrome = document.createElement('nav');
				const currentTab = document.createElement('button');
				currentTab.setAttribute('role', 'tab'); currentTab.setAttribute('aria-selected', 'true');
				chrome.appendChild(currentTab);
				const workspace = document.createElement('div');
				workspace.getBoundingClientRect = () => ({ width: 800, height: 600, x: 0, y: 0, left: 0, right: 800, top: 0, bottom: 600, toJSON: () => ({}) });
				const main = document.createElement('main');
				const originContainer = document.createElement('div');
				const origin = document.createElement('button');
				originContainer.append(origin); main.append(originContainer);
				const detail = document.createElement('aside');
				const close = document.createElement('button'); detail.append(close);
				workspace.append(main, detail); host.append(chrome, workspace); document.body.append(host);
				const layout = new DetailLayout(workspace, main, detail, chrome, () => layout.update(false));
				origin.focus(); layout.update(true);
				assert.strictEqual(document.activeElement, close);
				if (originState === 'hidden') originContainer.hidden = true;
				else if (originState === 'inert') originContainer.inert = true;
				else if (originState === 'removed') originContainer.remove();
				if (finish === 'close') layout.update(false);
				else layout.destroy();
				assert.strictEqual(document.activeElement, originState === 'visible' ? origin : currentTab, `${finish}: ${originState}`);
				assert.equal(main.inert, false); assert.equal(chrome.inert, false);
				layout.destroy(); host.remove();
			}
		}
	} finally { window.close(); }
});
