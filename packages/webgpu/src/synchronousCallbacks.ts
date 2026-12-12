import { FRAME_GRAPH_ERROR_CODES, FrameGraphError } from './error.ts';

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return value !== null
		&& (typeof value === 'object' || typeof value === 'function')
		&& typeof (value as { readonly then?: unknown }).then === 'function';
}

export function assertSynchronousCallbackResult(
	name: string,
	result: unknown,
	phase: 'record' | 'execute',
	nodeId?: number,
): void {
	if (!isPromiseLike(result)) {
		return;
	}
	// Consume a later rejection while preserving the synchronous contract error.
	void Promise.resolve(result).catch(() => undefined);
	throw new FrameGraphError(
		FRAME_GRAPH_ERROR_CODES.SynchronousCallback,
		`${name} callback must complete synchronously.`,
		{ phase, nodeId },
	);
}

export function invokeSynchronousCallback<TContext>(
	name: string,
	callback: ((context: TContext) => unknown) | undefined,
	context: TContext,
	nodeId?: number,
): void {
	if (!callback) {
		return;
	}
	assertSynchronousCallbackResult(name, callback(context), 'execute', nodeId);
}
