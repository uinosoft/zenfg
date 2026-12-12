use serde_json::{Value, json};
use zenfg::{
    BufferDesc, BufferRange, CompileOptions, FrameGraph, ImportBufferOptions, InitialContents,
    RootReason, WriteContents,
};

// The TypeScript runner uses the same inputs and compares the original reports,
// before any Snapshot conversion or normalization of platform-specific IDs.
#[test]
fn shared_buffer_recordings() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/buffer-recordings.json")).unwrap();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let expected = &case["expected"];
        for options in [
            CompileOptions::default(),
            CompileOptions::summary_report(),
            CompileOptions::full_report(),
        ] {
            let mut graph = FrameGraph::new();
            let mut frame = graph.begin_frame();
            let desc = BufferDesc::new("data", case["size"].as_u64().unwrap());
            let data = match case["initial"].as_str().unwrap() {
                "defined" => frame
                    .import_buffer(desc, ImportBufferOptions::new(InitialContents::Defined))
                    .unwrap(),
                "undefined" => frame.create_buffer(desc).unwrap(),
                _ => panic!("{name}: invalid initial contents"),
            };
            let nodes: Vec<Vec<(String, u64, u64)>> =
                serde_json::from_value(case["nodes"].clone()).unwrap();
            for (index, accesses) in nodes.into_iter().enumerate() {
                let mut pass = frame.command_pass(index.to_string());
                pass.set_side_effect(false);
                for (mode, offset, size) in accesses {
                    let range = BufferRange::new(offset, size);
                    if mode == "read" {
                        let _ = pass.storage_buffer_read(data, range).unwrap();
                    } else {
                        let contents = match mode.as_str() {
                            "overwrite" => WriteContents::Overwrite,
                            "preserve" => WriteContents::Preserve,
                            _ => panic!("{name}: invalid mode {mode}"),
                        };
                        let _ = pass.storage_buffer_write(data, range, contents).unwrap();
                    }
                }
                pass.finish().unwrap();
            }
            let [offset, size]: [u64; 2] = serde_json::from_value(case["output"].clone()).unwrap();
            frame
                .mark_buffer_root(data, BufferRange::new(offset, size), RootReason::Output)
                .unwrap();
            let result = frame.compile(options);
            if let Some(code) = expected["error"].as_str() {
                assert_eq!(result.unwrap_err().code(), code, "{name}");
                continue;
            }
            let compiled = result.unwrap();
            assert_eq!(
                compiled.retained_node_count(),
                expected["retained"].as_array().unwrap().len(),
                "{name}"
            );
            if let Some(report) = compiled.report().and_then(|r| r.full.as_ref()) {
                assert_eq!(report.roots.len(), 1, "{name}");
                let resolution = &report.roots[0].resolution;
                let order = |id| {
                    report
                        .nodes
                        .iter()
                        .find(|n| n.id == id)
                        .unwrap()
                        .recording_order
                };
                let actual = json!({
                    "retained": report.nodes.iter().map(|n| n.recording_order).collect::<Vec<_>>(),
                    "producers": resolution.producer_node_ids.iter().copied().map(order).collect::<Vec<_>>(),
                    "initial": resolution.uses_initial_contents,
                });
                assert_eq!(&actual, expected, "{name}");
            }
        }
    }
}
