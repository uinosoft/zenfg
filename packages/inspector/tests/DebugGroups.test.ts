import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { decodeFrameGraphSnapshot, type FrameGraphSnapshot } from '@zenfg/snapshot';
import { createDebugViewModel } from '../src/debugCaptureModel.ts';
import { createGraphScene, graphGroupElementId, selectionKey } from '../src/panelGraphScene.ts';

function fixture(name: string): FrameGraphSnapshot {
	return JSON.parse(readFileSync(`packages/snapshot/fixtures/${name}.fgsnapshot.json`, 'utf8'));
}

test('indexes deep and wide group forests without expanding hidden paths', () => {
	for (const deep of [true, false]) {
		const source = fixture('minimal');
		const groups = Array.from({ length: 10_000 }, (_, i) => ({
			id: `group:${i}`, label: 'Layer',
			...(i === 0 ? {} : { parentId: deep ? `group:${i - 1}` : 'group:0' }),
		}));
		const nodes = groups.map((group, i) => ({
			id: `node:${i}`, groupId: group.id, recordingOrder: i, kind: 'compute', sideEffect: true,
			compileState: { status: 'retained', executionOrder: i },
		}));
		const decoded = decodeFrameGraphSnapshot({ ...source, graph: {
			...source.graph, groups, nodes,
			roots: nodes.map((node) => ({ reason: 'side-effect', nodeId: node.id })),
			segments: [{ id: 'segment:0', kind: 'frame-graph', order: 0, nodeIds: nodes.map((node) => node.id) }],
		} });
		assert.ok(decoded.ok);
		const snapshot = createDebugViewModel(decoded.snapshot);
		const root = snapshot.debugGroups[0]!;
		const leaf = snapshot.debugGroups.at(-1)!;
		assert.equal(root.summary.retainedNodeCount, nodes.length);
		assert.equal(root.summary.executionSegmentCount, 1);
		assert.equal(leaf.summary.retainedNodeCount, 1);
		assert.equal(leaf.depth, deep ? groups.length - 1 : 1);
		assert.equal(leaf.ancestorIds.length, leaf.depth + 1);
		assert.equal(snapshot.groupByPathKey.get(leaf.pathKey), leaf);
		assert.equal(snapshot.groupByPathKey.get('invalid'), undefined);
		const scene = createGraphScene(snapshot, { groupsEnabled: true, expandedGroupPaths: new Set() });
		assert.equal(scene.nodes.length, 1);
		const selection = selectionKey({ kind: 'group', pathKey: leaf.pathKey });
		assert.deepEqual(scene.interaction.primaryElementIdsBySelection.get(selection), [graphGroupElementId(root.pathKey)]);
	}
});

test('combines sibling scopes, shared allocations and outputs in capture order', () => {
	const source = fixture('full-webgpu');
	const { graph } = source;
	const model = createDebugViewModel({ ...source, graph: {
		...graph,
		groups: [
			...graph.groups,
			{ id: 'group:scene', label: 'Scene', parentId: 'group:main' },
		],
		nodes: graph.nodes.map((node) => node.id === 'node:scene' ? { ...node, groupId: 'group:scene' } : node),
		resources: graph.resources.map((resource) => resource.id === 'resource:scene-color'
			? { ...resource, groupId: 'group:postfx' } : resource).concat([{
			id: 'resource:alias', kind: 'texture', origin: 'transient', initialContents: 'undefined',
			usageFlags: [], groupId: 'group:scene', allocationId: 'allocation:texture-0',
		}]),
	} });
	const main = model.groupById.get('group:main')!.summary;
	const scene = model.groupById.get('group:scene')!.summary;
	const post = model.groupById.get('group:postfx')!.summary;
	assert.equal(main.registeredTransientResourceCount, 2);
	assert.equal(main.accessedTransientResourceCount, 1);
	assert.equal(main.physicalAllocationCount, 1);
	assert.equal(main.executionSegmentCount, 2);
	assert.equal(main.gpuWorkDurationMicros, 1591);
	assert.equal(scene.accessedTransientResourceCount, 0);
	assert.deepEqual(scene.outputResources.map((r) => r.id), ['resource:scene-color']);
	assert.deepEqual(post.outputResources.map((r) => r.id), ['resource:scene-color', 'resource:backbuffer']);
	assert.deepEqual(main.outputRoots.map((root) => root.reason), ['present']);
	assert.deepEqual([...model.groupByPathKey.values()], model.debugGroups);
	assert.deepEqual([...model.groupByPathKey.keys()], model.debugGroups.map((group) => group.pathKey));
});
