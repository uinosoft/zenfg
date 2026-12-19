import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { decodeFrameGraphSnapshot, type FrameGraphSnapshot } from '@zenfg/snapshot';
import { createDebugViewModel } from '../src/debugCaptureModel.ts';
import { groupRelations } from '../src/debugGroups.ts';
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
		assert.equal(groupRelations(snapshot, root).roots.length, nodes.length);
		assert.equal(groupRelations(snapshot, leaf).roots.length, 1);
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
	assert.deepEqual(scene.valueOutputs.map((r) => r.id), ['resource:scene-color']);
	assert.deepEqual(post.valueInputs.map((r) => r.id), ['resource:scene-color']);
	assert.deepEqual(post.valueOutputs, []);
	assert.deepEqual(post.boundaryResourceIds, ['resource:scene-color', 'resource:backbuffer']);
	const details = groupRelations(model, model.groupById.get('group:postfx')!);
	assert.deepEqual([...details.declarations.keys()], ['resource:scene-color', 'resource:backbuffer']);
	assert.equal(details.containsResource('resource:scene-color'), true);
	assert.equal(details.containsResource('resource:backbuffer'), false);
	assert.deepEqual(main.outputRoots.map((root) => root.reason), ['present']);
	assert.deepEqual([...model.groupByPathKey.values()], model.debugGroups);
	assert.deepEqual([...model.groupByPathKey.keys()], model.debugGroups.map((group) => group.pathKey));
});

test('counts distinct values in each direction and every ordering edge only below the common scope', () => {
	const source = fixture('full-webgpu');
	const { graph } = source;
	const value = graph.dependencies[0];
	const stage = 'group:postfx';
	const model = createDebugViewModel({ ...source, graph: {
		...graph,
		groups: [...graph.groups, { id: 'sibling', label: 'PostFX', parentId: 'group:main' },
			{ id: 'child', label: 'Child', parentId: stage }],
		nodes: graph.nodes.map(node => node.id === 'node:present' ? { ...node, groupId: 'child' }
			: node.id === 'node:external' ? { ...node, groupId: stage }
			: node.id === 'node:scene' ? { ...node, groupId: 'sibling' } : node)
			.concat([{ ...graph.nodes[0], id: 'outside', groupId: undefined, compileState: { status: 'retained', executionOrder: 3 } }]),
		dependencies: [
			value, { ...value, toNodeId: 'node:external' },
			{ ...value, kind: 'ordering' },
			{ ...value, fromNodeId: 'node:external', kind: 'ordering' },
			{ ...value, fromNodeId: 'node:present', toNodeId: 'outside' },
			{ ...value, fromNodeId: 'node:external', toNodeId: 'outside', kind: 'ordering' },
		],
	} });
	const group = model.groupById.get(stage)!;
	const details = groupRelations(model, group);
	assert.deepEqual(details.inputs.get(value.resourceId)!.map(edge => edge.toNodeId), ['node:present', 'node:external']);
	assert.deepEqual(details.outputs.get(value.resourceId)!.map(edge => edge.toNodeId), ['outside']);
	assert.deepEqual(details.ordering.get(value.resourceId)!.map(edge => edge.fromNodeId), ['node:scene', 'node:external']);
	assert.deepEqual(details.roots.map(root => root.reason), ['present', 'side-effect']);
	assert.deepEqual(model.debugGroups.map(({ summary }) => [
		summary.valueInputs.length, summary.valueOutputs.length, summary.orderingDependencyCount,
	]), [[0, 1, 1], [1, 1, 2], [0, 1, 1], [1, 1, 2]]);
	for (const item of model.debugGroups) {
		const relations = groupRelations(model, item);
		assert.deepEqual([...relations.inputs.keys()], item.summary.valueInputs.map(r => r.id));
		assert.deepEqual([...relations.outputs.keys()], item.summary.valueOutputs.map(r => r.id));
		assert.equal([...relations.ordering.values()].flat().length, item.summary.orderingDependencyCount);
	}
});

test('keeps retained declaration entrances and resolved roots separate from value flow', () => {
	const source = fixture('full-webgpu');
	const { graph } = source;
	const access = graph.accesses[2];
	const root = graph.roots[0];
	assert.ok(root.reason !== 'side-effect');
	const model = createDebugViewModel({ ...source, graph: { ...graph,
		nodes: graph.nodes.map(node => node.id === 'node:unused' ? { ...node, groupId: 'group:postfx' } : node),
		accesses: [...graph.accesses, { ...access, id: 'repeated' }],
		dependencies: graph.dependencies.map(edge => ({ ...edge, kind: 'ordering' })),
		roots: [
			{ ...root, resolution: { producerNodeIds: ['node:scene', 'node:present'], usesInitialContents: false } },
			{ ...root, resourceId: 'resource:scene-color', reason: 'debug-capture', resolution: { producerNodeIds: [], usesInitialContents: true } },
			{ ...root, resolution: undefined },
		],
	} });
	const post = groupRelations(model, model.groupById.get('group:postfx')!);
	assert.equal(post.inputs.size + post.outputs.size, 0);
	assert.deepEqual([...post.declarations.keys()], ['resource:backbuffer']);
	assert.deepEqual(post.declarations.get('resource:backbuffer')!.map(entry => entry.mode), ['write']);
	assert.deepEqual(post.roots, [model.roots[0]]);
	const main = groupRelations(model, model.groupById.get('group:main')!);
	assert.deepEqual(main.roots, model.roots.slice(0, 2), 'deduplicate producers, retain initial contents and skip missing sources');
	assert.equal(main.ordering.size, 0);
});
