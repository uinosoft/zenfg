//! Fixed workloads for `pnpm run benchmark:compare`. The driver builds this
//! same test against each revision and starts a fresh process per round.
use serde_json::{Value, json};
use std::{hint::black_box, time::Instant};
use zenfg::{
    BufferDesc, BufferRange, CompileOptions, Frame, FrameGraph, RootReason, WriteContents,
};

fn linear(frame: &mut Frame<'_>, count: usize) {
    let buffers: Vec<_> = (0..count)
        .map(|i| {
            frame
                .create_buffer(BufferDesc::new(format!("b{i}"), 64))
                .unwrap()
        })
        .collect();
    for i in 0..count {
        let mut pass = frame.command_pass(format!("p{i}"));
        pass.set_side_effect(false);
        if i > 0 {
            let _ = pass
                .storage_buffer_read(buffers[i - 1], BufferRange::whole())
                .unwrap();
        }
        let write = pass
            .storage_buffer_write(buffers[i], BufferRange::whole(), WriteContents::Overwrite)
            .unwrap();
        pass.finish_command(move |ctx| {
            black_box(ctx.resources.buffer(write)?);
            Ok(())
        })
        .unwrap();
    }
    frame
        .mark_buffer_root(buffers[count - 1], BufferRange::whole(), RootReason::Output)
        .unwrap();
}

// The same 258-node stress case as compile-bench. No full report is built,
// including during validation: that is the path under test.
fn fragmented(frame: &mut Frame<'_>) {
    let b = frame.create_buffer(BufferDesc::new("ranges", 512)).unwrap();
    frame.clear_buffer("init", b, BufferRange::whole()).unwrap();
    for i in 0..256 {
        let range = if i < 128 {
            BufferRange::new(i * 4, 4)
        } else {
            BufferRange::whole()
        };
        let mut pass = frame.compute_pass("read");
        let _ = pass.storage_buffer_read(b, range).unwrap();
        pass.finish().unwrap();
    }
    frame
        .clear_buffer("overwrite", b, BufferRange::whole())
        .unwrap();
    frame
        .mark_buffer_root(b, BufferRange::whole(), RootReason::Output)
        .unwrap();
}

fn pool(frame: &mut Frame<'_>) {
    for i in 0..64 {
        let b = frame
            .create_buffer(BufferDesc::new(format!("scratch{i}"), 4096))
            .unwrap();
        let mut pass = frame.command_pass("use scratch");
        let write = pass
            .storage_buffer_write(b, BufferRange::whole(), WriteContents::Overwrite)
            .unwrap();
        pass.finish_command(move |ctx| {
            black_box(ctx.resources.buffer(write)?);
            Ok(())
        })
        .unwrap();
    }
}

fn run(quick: bool) -> Vec<Value> {
    let (device, queue) = wgpu::Device::noop(&Default::default());
    let mut rows = Vec::new();
    for (scenario, size, mode) in [
        ("linear-chain", 12, "compact"),
        ("linear-chain", 12, "report"),
        ("linear-chain", 64, "compact"),
        ("linear-chain", 64, "report"),
        ("fragmented-reads", 258, "compact"),
        ("pool", 64, "cold"),
        ("pool", 64, "warm"),
    ] {
        let (warmup, samples) = match (quick, scenario) {
            (true, _) => (1, 3),
            (false, "fragmented-reads") => (3, 20),
            _ => (100, 300),
        };
        let mut graph = FrameGraph::with_device(&device);
        let mut recordings = Vec::new();
        let mut compilations = Vec::new();
        let mut executions = Vec::new();
        let mut structure = None;
        let options = if mode == "report" {
            CompileOptions::full_report()
        } else {
            CompileOptions::default()
        };
        for i in 0..(warmup + samples) {
            if mode == "cold" {
                graph.clear_resource_pool();
            }
            let start = Instant::now();
            let mut frame = graph.begin_frame();
            match scenario {
                "linear-chain" => linear(&mut frame, size),
                "fragmented-reads" => fragmented(&mut frame),
                "pool" => pool(&mut frame),
                _ => unreachable!(),
            }
            let recording = start.elapsed();
            let start = Instant::now();
            let compiled = black_box(frame.compile(options).unwrap());
            let compilation = start.elapsed();
            let retained = compiled.retained_node_count();
            let allocations = compiled.allocations().len();
            let segments = compiled.execution_segments().len();
            let dependencies = compiled.report().map(|r| r.summary.dependency_count);
            assert_eq!(
                retained,
                if scenario == "fragmented-reads" {
                    1
                } else {
                    size
                }
            );
            assert_eq!(compiled.report().is_some(), mode == "report");
            assert_eq!(segments, 1);
            let mut execution = None;
            if scenario != "fragmented-reads" {
                let start = Instant::now();
                compiled.execute(&queue).unwrap();
                execution = Some(start.elapsed());
            } else {
                drop(compiled);
            }
            let mut facts = json!({
                "retained": retained, "culled": size - retained,
                "allocations": allocations, "segments": segments, "dependencies": dependencies,
            });
            if scenario == "pool" {
                let stats = graph.resource_pool_stats();
                assert_eq!(allocations, 1);
                assert_eq!(stats.retained_count, 1);
                assert_eq!(
                    stats.created_count,
                    if mode == "cold" { i as u64 + 1 } else { 1 }
                );
                assert_eq!(stats.reuse_count, if mode == "cold" { 0 } else { i as u64 });
                facts["retainedBytes"] = json!(stats.estimated_retained_bytes);
            }
            assert_eq!(structure.get_or_insert_with(|| facts.clone()), &facts);
            if i >= warmup {
                recordings.push(recording.as_secs_f64() * 1e6);
                compilations.push(compilation.as_secs_f64() * 1e6);
                if let Some(elapsed) = execution {
                    executions.push(elapsed.as_secs_f64() * 1e6);
                }
            }
        }
        for (operation, times) in [
            ("record", recordings),
            ("compile", compilations),
            ("execute", executions),
        ] {
            if times.is_empty() || (scenario == "pool" && operation != "execute") {
                continue;
            }
            rows.push(json!({
                "suite": "rust", "scenario": scenario, "size": size, "mode": mode,
                "operation": operation, "structure": structure, "warmup": warmup, "micros": times,
            }));
        }
    }
    rows
}

#[test]
fn workload_contracts() {
    let rows = run(true);
    assert_eq!(rows.len(), 16);
    assert!(
        rows.iter()
            .all(|row| row["micros"].as_array().unwrap().len() == 3)
    );
}

#[test]
#[ignore = "release measurements only, run pnpm run benchmark:compare"]
fn measure() {
    let quick = std::env::var_os("ZENFG_BENCH_QUICK").is_some();
    let rows = run(quick);
    println!("ZENFG_BENCH={}", Value::Array(rows));
}
