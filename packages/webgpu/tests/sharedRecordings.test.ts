import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { BufferAccess, FrameGraph, FrameGraphError } from '../src/index.ts';
import { buffer, bufferUsage, mockDevice } from './testUtils.ts';

// Also executed by crates/zenfg/tests/shared_recordings.rs. Compare recording
// indices so native pass IDs and diagnostic projection never enter the fixture.
type Access = ['overwrite' | 'preserve' | 'read', number, number];
type Recording = {
	name: string;
	size: number;
	initial: 'defined' | 'undefined';
	nodes: Access[][];
	output: [number, number];
	expected: { retained: number[]; producers: number[]; initial: boolean } | { error: string };
};
const cases: Recording[] = JSON.parse(readFileSync('crates/zenfg/tests/fixtures/buffer-recordings.json', 'utf8'));

for (const { name, size, initial, nodes, output, expected } of cases) {
	test(`shared recording: ${name}`, () => {
		for (const report of [false, true]) {
			const frame = new FrameGraph(mockDevice()).beginFrame();
			const data = initial === 'defined'
				? frame.importBuffer(buffer('data', bufferUsage.STORAGE, size))
				: frame.createBuffer({ size });
			const executed: number[] = [];
			for (const [index, accesses] of nodes.entries()) {
				const uses = accesses.map(([mode, offset, size]) => {
					const range = { offset, size };
					return mode === 'read'
						? frame.use(data, BufferAccess.StorageRead, { range })
						: frame.use(data, BufferAccess.StorageWrite, { contents: mode, range });
				});
				frame.command({ sideEffect: false, uses, encode() { executed.push(index); } });
			}
			frame.markOutput(data, { offset: output[0], size: output[1] });
			if ('error' in expected) {
				assert.throws(() => report ? frame.compile({ report: true }) : frame.compile(),
					(error) => error instanceof FrameGraphError && error.code === expected.error);
			} else if (report) {
				const { nodes, roots } = frame.compile({ report: true }).compilationReport;
				const order = new Map(nodes.map((node) => [node.id, node.recordingOrder]));
				assert.equal(roots.length, 1);
				assert.ok(roots[0]?.resolution);
				const { producerNodeIds, usesInitialContents } = roots[0].resolution;
				assert.deepEqual({
					retained: nodes.map((node) => node.recordingOrder),
					producers: producerNodeIds.map((id) => order.get(id)),
					initial: usesInitialContents,
				}, expected);
			} else {
				frame.compile().execute();
				assert.deepEqual(executed, expected.retained);
			}
		}
	});
}
