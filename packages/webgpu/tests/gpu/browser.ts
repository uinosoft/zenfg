import { BufferAccess, FrameGraph, TextureAccess } from '@zenfg/webgpu';

interface GpuAcceptanceResult {
	readonly ok: boolean;
	readonly passed: readonly string[];
	readonly skipped: readonly string[];
	readonly adapter?: Pick<GPUAdapterInfo, 'vendor' | 'architecture' | 'description' | 'isFallbackAdapter'>
		& { readonly timestampQuery: boolean };
	readonly error?: string;
}

declare global {
	var __zenfgRuntimeGpuResult: GpuAcceptanceResult | undefined;
}

function check(condition: boolean, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function readBytes(buffer: GPUBuffer): Promise<Uint8Array> {
	await buffer.mapAsync(GPUMapMode.READ);
	const bytes = new Uint8Array(buffer.getMappedRange().slice(0));
	buffer.unmap();
	return bytes;
}

async function checkVolumeReadback(graph: FrameGraph, device: GPUDevice, readback: GPUBuffer): Promise<void> {
	const depths = [7, 3, 1, 1];
	const desc = {
		dimension: '3d', format: 'rgba8unorm', mipLevelCount: depths.length,
		size: { width: 8, height: 8, depthOrArrayLayers: depths[0] },
	} as const;
	const native = device.createTexture({ ...desc, usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
	try {
		const frame = graph.beginFrame();
		const source = frame.importTexture(native);
		const volume = frame.createTexture(desc);
		const scratch = frame.createBuffer({ size: 16 });
		const output = frame.importBuffer(readback, { initialContents: 'undefined' });
		for (const [level, depth] of depths.entries()) {
			frame.copy({ operations: [{
				type: 'texture-to-texture', source, destination: volume,
				sourceMipLevel: level, destinationMipLevel: level, copySize: [8 >> level, 8 >> level, depth],
			}] });
		}
		const input = frame.use(volume, TextureAccess.CopySrc);
		const samples = frame.use(scratch, BufferAccess.CopyDst, { contents: 'overwrite' });
		frame.externalSubmission({
			uses: [input, samples], sideEffect: false,
			submit({ device, unwrap }) {
				const encoder = device.createCommandEncoder();
				for (const [level, depth] of depths.entries()) {
					encoder.copyTextureToBuffer(
						{ texture: unwrap(input), mipLevel: level, origin: [0, 0, depth - 1] },
						{ buffer: unwrap(samples), offset: 4 * level }, [1, 1, 1],
					);
				}
				device.queue.submit([encoder.finish()]);
			},
		});
		frame.copy({ operations: [{ type: 'buffer-to-buffer', source: scratch, destination: output, size: 16 }] });
		frame.markReadback(output);
		const compiled = frame.compile();
		for (const base of [32, 64]) {
			for (const [level, depth] of depths.entries()) {
				device.queue.writeTexture(
					{ texture: native, mipLevel: level, origin: [0, 0, depth - 1] },
					new Uint8Array(4).fill(base + level), {}, [1, 1, 1],
				);
			}
			compiled.execute();
			const bytes = await readBytes(readback);
			check(bytes.every((byte, i) => byte === base + Math.floor(i / 4)), '3D mip or submission order mismatch.');
		}
	} finally {
		native.destroy();
	}
}

async function run(): Promise<GpuAcceptanceResult> {
	const passed: string[] = [];
	const skipped: string[] = [];
	const buffers: GPUBuffer[] = [];
	let device: GPUDevice | undefined;
	let adapterInfo: GpuAcceptanceResult['adapter'];
	let graph: FrameGraph | undefined;
	let texture: GPUTexture | undefined;
	try {
		const adapter = await navigator.gpu?.requestAdapter();
		check(!!adapter, 'A WebGPU adapter is required.');
		const { vendor, architecture, description, isFallbackAdapter } = adapter.info;
		const timestampQuery = adapter.features.has('timestamp-query');
		adapterInfo = { vendor, architecture, description, isFallbackAdapter, timestampQuery };
		check(isFallbackAdapter === false, 'Hardware acceptance requires a non-fallback WebGPU adapter.');
		device = await adapter.requestDevice({ requiredFeatures: timestampQuery ? ['timestamp-query'] : [] });
		const errors: string[] = [];
		device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
		graph = new FrameGraph(device);
		const staging = (size: number): GPUBuffer => {
			const buffer = device!.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
			buffers.push(buffer);
			device!.queue.writeBuffer(buffer, 0, new Uint8Array(size).fill(127));
			return buffer;
		};
		const finishCase = async (label: string): Promise<void> => {
			const error = await device!.popErrorScope();
			check(!error, `${label}: ${error?.message}`);
			check(errors.length === 0, errors.join('\n'));
			passed.push(label);
		};

		device.pushErrorScope('validation');
		const nativeClear = staging(128);
		const clearFrame = graph.beginFrame();
		const clearTarget = clearFrame.importBuffer(nativeClear, { exposedSize: 64 });
		clearFrame.clearBuffer({ label: 'clear-logical-range', operations: [{ target: clearTarget }] });
		clearFrame.markReadback(clearTarget);
		clearFrame.compile().execute();
		const clearBytes = await readBytes(nativeClear);
		check(clearBytes.slice(0, 64).every((byte) => byte === 0), 'Logical range was not cleared.');
		check(clearBytes.slice(64).every((byte) => byte === 127), 'Clear changed bytes outside the logical range.');
		await finishCase('clear logical boundary');

		device.pushErrorScope('validation');
		texture = device.createTexture({ size: [1, 2], format: 'rgba8unorm', usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
		device.queue.writeTexture({ texture }, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { bytesPerRow: 4 }, [1, 2]);
		const nativePadding = staging(260);
		const paddingFrame = graph.beginFrame();
		const source = paddingFrame.importTexture(texture);
		const destination = paddingFrame.importBuffer(nativePadding, { initialContents: 'undefined' });
		paddingFrame.clearBuffer({ label: 'initialize-padding', operations: [{ target: destination }] });
		paddingFrame.copy({ label: 'read-texture', operations: [{ type: 'texture-to-buffer', source, destination, destinationLayout: { bytesPerRow: 256 }, copySize: [1, 2] }] });
		paddingFrame.markReadback(destination);
		const paddingCompiled = paddingFrame.compile({ report: true });
		check(paddingCompiled.compilationReport.nodes.some((node) => node.label === 'initialize-padding'), 'Padding initialization was culled.');
		paddingCompiled.execute();
		const paddingBytes = await readBytes(nativePadding);
		check(paddingBytes.slice(0, 4).every((byte, index) => byte === index + 1), 'First row differs.');
		check(paddingBytes.slice(256).every((byte, index) => byte === index + 5), 'Second row differs.');
		check(paddingBytes.slice(4, 256).every((byte) => byte === 0), 'Copy padding was not initialized.');
		await finishCase('texture copy preserves initialized padding');

		device.pushErrorScope('validation');
		await checkVolumeReadback(graph, device, staging(16));
		await finishCase('3D mip readback across external submission and repeated execution');

		if (!timestampQuery) {
			skipped.push('timing overflow and recovery (timestamp-query unavailable)');
			return { ok: true, passed, skipped, adapter: adapterInfo };
		}

		device.pushErrorScope('validation');
		const nativeTiming = staging(4);
		const timingFrame = graph.beginFrame();
		const timingTarget = timingFrame.importBuffer(nativeTiming);
		timingFrame.clearBuffer({ operations: [{ target: timingTarget }] });
		for (let index = 0; index < 2049; index++) timingFrame.compute({ label: `timed-${index}`, sideEffect: true });
		timingFrame.markReadback(timingTarget);
		const timing = timingFrame.compile().executeWithTiming({ timing: 'both' });
		const gpu = await timing.gpu!;
		check(gpu.status === 'unavailable' && gpu.reason === 'too-many-timed-nodes', 'Timing overflow did not return its unavailable reason.');
		check(timing.cpu?.nodes.length === 2050, 'Overflow lost CPU timing samples.');
		check((await readBytes(nativeTiming)).every((byte) => byte === 0), 'Overflow prevented graph submission.');
		const small = graph.beginFrame();
		small.compute({ label: 'small', sideEffect: true });
		check((await small.compile().executeWithTiming({ timing: 'gpu' }).gpu!).status === 'available', 'Small graph timing failed after overflow.');
		await finishCase('timing overflow executes and permits subsequent timing');
		return { ok: true, passed, skipped, adapter: adapterInfo };
	} catch (error) {
		return { ok: false, passed, skipped, adapter: adapterInfo, error: error instanceof Error ? error.stack ?? error.message : String(error) };
	} finally {
		graph?.destroy();
		for (const buffer of buffers) buffer.destroy();
		texture?.destroy();
		device?.destroy();
	}
}

globalThis.__zenfgRuntimeGpuResult = await run();
document.querySelector('#result')!.textContent = JSON.stringify(globalThis.__zenfgRuntimeGpuResult, null, 2);
