use wgpu::util::DeviceExt;
use zenfg::{
    Buffer, BufferDesc, BufferRange, BufferTextureCopyLocation, CompileOptions, ExecutionOptions,
    Frame, FrameGraph, FrameGraphError, GpuTimingReport, GpuTimingUnavailableReason,
    ImportBufferOptions, ImportTextureOptions, InitialContents, TextureCopyLocation, TextureDesc,
    TimingMode, WriteContents,
};

type Check = fn(&wgpu::Device, &wgpu::Queue) -> Result<(), FrameGraphError>;
pub const BASIC: [(&str, Check); 5] = [
    ("logical buffer clear boundary", clear_boundary),
    ("compute output and split copy", compute_copy),
    ("mixed copy rejected before submission", reject_mixed_copy),
    ("texture row padding", row_padding),
    ("3D mip readback across submissions and pool reuse", volume),
];

const SENTINEL: u8 = 0x5a;

fn staging(device: &wgpu::Device, size: u64) -> wgpu::Buffer {
    let buffer = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("readback"),
        size,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: true,
    });
    buffer
        .slice(..)
        .get_mapped_range_mut()
        .unwrap()
        .copy_from_slice(&vec![SENTINEL; size as usize]);
    buffer.unmap();
    buffer
}

fn bind_output<'a>(
    frame: &mut Frame<'a>,
    native: &wgpu::Buffer,
    size: u64,
) -> Result<Buffer<'a>, FrameGraphError> {
    let buffer = frame.import_buffer(
        BufferDesc::new("output", size),
        ImportBufferOptions {
            initial_contents: InitialContents::Undefined,
            exposed_usage: Some(native.usage()),
        },
    )?;
    frame.bind_imported_buffer(buffer, native)?;
    frame.mark_readback(buffer, BufferRange::whole())?;
    Ok(buffer)
}

fn drain(device: &wgpu::Device) {
    device
        .poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(super::TIMEOUT),
        })
        .expect("GPU work did not complete");
}

fn read(device: &wgpu::Device, buffer: &wgpu::Buffer) -> Vec<u8> {
    let (tx, rx) = std::sync::mpsc::channel();
    buffer
        .slice(..)
        .map_async(wgpu::MapMode::Read, move |result| tx.send(result).unwrap());
    drain(device);
    rx.recv_timeout(super::TIMEOUT)
        .expect("map callback timed out")
        .expect("map failed");
    let bytes = buffer.slice(..).get_mapped_range().unwrap().to_vec();
    buffer.unmap();
    bytes
}

fn clear_boundary(device: &wgpu::Device, queue: &wgpu::Queue) -> Result<(), FrameGraphError> {
    let output = staging(device, 128);
    let mut graph = FrameGraph::with_device(device);
    let mut frame = graph.begin_frame();
    let target = bind_output(&mut frame, &output, 64)?;
    frame.clear_buffer("logical clear", target, BufferRange::whole())?;
    frame.compile(CompileOptions::default())?.execute(queue)?;
    let bytes = read(device, &output);
    assert_eq!(&bytes[..64], &[0; 64]);
    assert_eq!(&bytes[64..], &[SENTINEL; 64]);
    Ok(())
}

fn compute_copy(device: &wgpu::Device, queue: &wgpu::Queue) -> Result<(), FrameGraphError> {
    let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("compute output"),
        source: wgpu::ShaderSource::Wgsl(
            r#"
            @group(0) @binding(0) var<storage, read_write> data: array<u32>;
            @compute @workgroup_size(16)
            fn main(@builtin(global_invocation_id) id: vec3<u32>) {
                data[id.x] = 100u + id.x;
            }
        "#
            .into(),
        ),
    });
    let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: None,
        layout: None,
        module: &shader,
        entry_point: Some("main"),
        compilation_options: Default::default(),
        cache: None,
    });
    let output = staging(device, 64);
    let mut graph = FrameGraph::with_device(device);
    let mut frame = graph.begin_frame();
    let src = frame.create_buffer(BufferDesc::new("scratch", 64))?;
    let dst = bind_output(&mut frame, &output, 64)?;
    let mut compute = frame.compute_pass("produce pattern");
    let write =
        compute.storage_buffer_write(src, BufferRange::whole(), WriteContents::Overwrite)?;
    compute.finish_compute(move |mut ctx| {
        let buf = ctx.resources.buffer(write)?;
        let group = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: buf.as_entire_binding(),
            }],
        });
        ctx.pass.set_pipeline(&pipeline);
        ctx.pass.set_bind_group(0, &group, &[]);
        ctx.pass.dispatch_workgroups(1, 1, 1);
        Ok(())
    })?;
    let mut copy = frame.copy_commands("copy halves");
    copy.copy_buffer_to_buffer(src, 0, dst, 0, 32)?
        .copy_buffer_to_buffer(src, 32, dst, 32, 32)?;
    copy.finish()?;
    frame.compile(CompileOptions::default())?.execute(queue)?;
    let expected: Vec<_> = (100u32..116).flat_map(u32::to_le_bytes).collect();
    assert_eq!(read(device, &output), expected);
    Ok(())
}

fn reject_mixed_copy(device: &wgpu::Device, queue: &wgpu::Queue) -> Result<(), FrameGraphError> {
    let output = staging(device, 64);
    let mut graph = FrameGraph::with_device(device);
    let mut frame = graph.begin_frame();
    let src = frame.create_buffer(BufferDesc::new("scratch", 64))?;
    let dst = bind_output(&mut frame, &output, 64)?;
    frame.clear_buffer("init", src, BufferRange::whole())?;
    frame
        .external_submission("must not run")
        .finish_external(|_| panic!("preflight missed an invalid copy"))?;
    let mut copy = frame.copy_pass("mixed");
    copy.copy_buffer_to_buffer(src, 0, dst, 0, 32)?;
    let _ = copy.buffer_copy_dst(dst, BufferRange::new(32, 32), WriteContents::Overwrite)?;
    copy.finish()?;
    let error = frame
        .compile(CompileOptions::default())?
        .execute(queue)
        .unwrap_err();
    assert_eq!(error.code(), "FG1106");
    assert_eq!(graph.resource_pool_stats().acquire_count, 0);
    assert_eq!(read(device, &output), [SENTINEL; 64]);
    Ok(())
}

fn source_texture(device: &wgpu::Device, desc: &TextureDesc) -> wgpu::Texture {
    device.create_texture(&wgpu::TextureDescriptor {
        label: Some("input"),
        size: desc.size,
        mip_level_count: desc.mip_level_count,
        sample_count: 1,
        dimension: desc.dimension,
        format: desc.format,
        view_formats: &[],
        usage: wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::COPY_DST,
    })
}

fn row_padding(device: &wgpu::Device, queue: &wgpu::Queue) -> Result<(), FrameGraphError> {
    let desc = TextureDesc::new_2d("rows", 1, 2, wgpu::TextureFormat::Rgba8Unorm);
    let extent = desc.size;
    let layout = wgpu::TexelCopyBufferLayout {
        bytes_per_row: Some(256),
        ..Default::default()
    };
    // The upload padding, readback sentinel and cleared bytes must all differ.
    let mut rows = [0xff; 260];
    rows[..4].copy_from_slice(&[1, 2, 3, 4]);
    rows[256..].copy_from_slice(&[5, 6, 7, 8]);
    let input = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("padded upload"),
        contents: &rows,
        usage: wgpu::BufferUsages::COPY_SRC,
    });
    let output = staging(device, 260);
    let mut graph = FrameGraph::with_device(device);
    let mut frame = graph.begin_frame();
    let src = frame.import_buffer(
        BufferDesc::new("upload", input.size()),
        ImportBufferOptions::new(InitialContents::Defined),
    )?;
    frame.bind_imported_buffer(src, &input)?;
    let texture = frame.create_texture(desc)?;
    let mut upload = frame.copy_commands("upload rows");
    upload.copy_buffer_to_texture(
        BufferTextureCopyLocation::new(src, layout),
        TextureCopyLocation::new(texture),
        extent,
    )?;
    upload.finish()?;
    let dst = bind_output(&mut frame, &output, 260)?;
    frame.clear_buffer("initialize padding", dst, BufferRange::whole())?;
    let mut copy = frame.copy_commands("copy rows");
    copy.copy_texture_to_buffer(
        TextureCopyLocation::new(texture),
        BufferTextureCopyLocation::new(dst, layout),
        extent,
    )?;
    copy.finish()?;
    let compiled = frame.compile(CompileOptions::default())?;
    assert_eq!(compiled.retained_node_count(), 3);
    compiled.execute(queue)?;
    let bytes = read(device, &output);
    assert_eq!(&bytes[..4], &[1, 2, 3, 4]);
    assert_eq!(&bytes[4..256], &[0; 252]);
    assert_eq!(&bytes[256..], &[5, 6, 7, 8]);
    Ok(())
}

fn volume(device: &wgpu::Device, queue: &wgpu::Queue) -> Result<(), FrameGraphError> {
    let mut desc = TextureDesc::new_2d("volume", 8, 8, wgpu::TextureFormat::Rgba8Unorm);
    desc.dimension = wgpu::TextureDimension::D3;
    desc.size.depth_or_array_layers = 7;
    desc.mip_level_count = 4;
    let input = source_texture(device, &desc);
    let output = staging(device, 16);
    let mut graph = FrameGraph::with_device(device);
    let last_slice = |level: u32| wgpu::Origin3d {
        x: 0,
        y: 0,
        z: [6, 2, 0, 0][level as usize],
    };
    // Rust consumes the plan on execute. Re-record on the same graph with new
    // values so a stale pooled texture or a missing submission is observable.
    for base in [32u8, 64] {
        let mut frame = graph.begin_frame();
        let src = frame.import_texture(
            desc.clone(),
            ImportTextureOptions::new(InitialContents::Defined),
        )?;
        frame.bind_imported_texture(src, &input)?;
        let volume = frame.create_texture(desc.clone())?;
        let scratch = frame.create_buffer(BufferDesc::new("samples", 16))?;
        let dst = bind_output(&mut frame, &output, 16)?;
        for level in 0..4 {
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    mip_level: level,
                    origin: last_slice(level),
                    ..input.as_image_copy()
                },
                &[base + level as u8; 4],
                Default::default(),
                wgpu::Extent3d::default(),
            );
            let mut copy = frame.copy_commands("copy mip");
            copy.copy_texture_to_texture(
                TextureCopyLocation {
                    mip_level: level,
                    ..TextureCopyLocation::new(src)
                },
                TextureCopyLocation {
                    mip_level: level,
                    ..TextureCopyLocation::new(volume)
                },
                desc.size.mip_level_size(level, desc.dimension),
            )?;
            copy.finish()?;
        }
        let mut external = frame.external_submission("sample last slice of each mip");
        external.set_side_effect(false);
        let source = external.texture_copy_src(volume)?;
        let target =
            external.buffer_copy_dst(scratch, BufferRange::whole(), WriteContents::Overwrite)?;
        external.finish_external(move |ctx| {
            let mut encoder = ctx.device.create_command_encoder(&Default::default());
            let texture = ctx.resources.texture(source)?;
            let buffer = ctx.resources.buffer(target)?;
            for level in 0..4 {
                encoder.copy_texture_to_buffer(
                    wgpu::TexelCopyTextureInfo {
                        mip_level: level,
                        origin: last_slice(level),
                        ..texture.as_image_copy()
                    },
                    wgpu::TexelCopyBufferInfo {
                        buffer,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: u64::from(level) * 4,
                            ..Default::default()
                        },
                    },
                    wgpu::Extent3d::default(),
                );
            }
            ctx.queue.submit([encoder.finish()]);
            Ok(())
        })?;
        let mut copy = frame.copy_commands("read samples");
        copy.copy_buffer_to_buffer(scratch, 0, dst, 0, 16)?;
        copy.finish()?;
        let compiled = frame.compile(CompileOptions::default())?;
        assert_eq!(compiled.execution_segments().len(), 3);
        compiled.execute(queue)?;
        let expected: Vec<_> = (0..4).flat_map(|level| [base + level; 4]).collect();
        assert_eq!(read(device, &output), expected);
    }
    let stats = graph.resource_pool_stats();
    assert_eq!(stats.created_count, 2);
    assert_eq!(stats.reuse_count, 2);
    Ok(())
}

pub fn timing(device: &wgpu::Device, queue: &wgpu::Queue) -> Result<(), FrameGraphError> {
    let mut graph = FrameGraph::with_device(device);
    let output = staging(device, 4);
    let mut frame = graph.begin_frame();
    let dst = bind_output(&mut frame, &output, 4)?;
    frame.clear_buffer("must still submit", dst, BufferRange::whole())?;
    let count = wgpu::QUERY_SET_MAX_QUERIES / 2 + 1;
    for _ in 0..count {
        let mut pass = frame.compute_pass("overflow");
        pass.set_side_effect(true);
        pass.finish_compute(|_| Ok(()))?;
    }
    let timing = frame
        .compile(CompileOptions::default())?
        .execute_with_timing(queue, ExecutionOptions::default(), TimingMode::Both)?;
    assert_eq!(timing.cpu.unwrap().nodes.len(), count as usize + 1);
    assert!(matches!(
        timing.gpu.unwrap().try_take(),
        Some(GpuTimingReport::Unavailable {
            reason: GpuTimingUnavailableReason::TooManyTimedNodes,
            ..
        })
    ));
    assert_eq!(read(device, &output), [0; 4]);

    let mut frame = graph.begin_frame();
    let mut pass = frame.compute_pass("recovery");
    pass.set_side_effect(true);
    let id = pass.finish_compute(|_| Ok(()))?;
    let mut result = frame
        .compile(CompileOptions::default())?
        .execute_with_timing(
            queue,
            ExecutionOptions::default().with_frame_index(42),
            TimingMode::Gpu,
        )?
        .gpu
        .unwrap();
    drain(device);
    let report = result.try_take();
    assert!(
        matches!(&report, Some(GpuTimingReport::Available { frame_index: 42, nodes, .. })
        if nodes.len() == 1 && nodes[0].pass == id),
        "unexpected timing report: {report:?}"
    );
    Ok(())
}
