use zenfg::{
    BufferDesc, BufferRange, CompileOptions, CopyPassBuilder, FrameGraph, FrameGraphError,
    FullCompilationReport, RootReason,
};

fn split_copy_report(commands_only: bool) -> Result<FullCompilationReport, FrameGraphError> {
    let mut graph = FrameGraph::new();
    let mut frame = graph.begin_frame();
    let src = frame.create_buffer(BufferDesc::new("input", 16))?;
    let dst = frame.create_buffer(BufferDesc::new("output", 16))?;
    let init = frame.clear_buffer("initialize", src, BufferRange::whole())?;
    let group = frame.push_debug_group("transfer")?;
    let id = if commands_only {
        let mut copy: CopyPassBuilder<'_, '_> = frame.copy_commands("swap halves");
        let id = copy.id();
        copy.copy_buffer_to_buffer(src, 0, dst, 8, 8)?
            .copy_buffer_to_buffer(src, 8, dst, 0, 8)?;
        assert_eq!(copy.finish()?, id);
        id
    } else {
        let mut copy = frame.copy_pass("swap halves");
        copy.copy_buffer_to_buffer(src, 0, dst, 8, 8)?;
        copy.copy_buffer_to_buffer(src, 8, dst, 0, 8)?;
        copy.finish()?
    };
    frame.pop_debug_group()?;
    frame.mark_buffer_root(dst, BufferRange::whole(), RootReason::Output)?;
    let mut compiled = frame.compile(CompileOptions::full_report())?;
    let report = compiled.take_report().unwrap().full.unwrap();
    assert_eq!(report.nodes.len(), 2);
    assert_eq!(report.nodes[1].debug_group, Some(group));
    assert!(!report.nodes[1].side_effect);
    assert_eq!(report.roots[0].resolution.producer_node_ids, [id]);
    assert_eq!(report.accesses.iter().filter(|a| a.pass == id).count(), 4);
    assert!(
        report
            .dependencies
            .iter()
            .any(|d| d.from == init && d.to == id)
    );
    Ok(report)
}

#[test]
fn both_copy_builders_produce_the_same_full_plan() -> Result<(), FrameGraphError> {
    assert_eq!(split_copy_report(true)?, split_copy_report(false)?);
    Ok(())
}

#[test]
fn empty_finish_preserves_the_error_and_dropping_reports_an_unclosed_pass() {
    let mut graph = FrameGraph::new();
    let mut frame = graph.begin_frame();
    let copy = frame.copy_commands("empty");
    let id = copy.id();
    let error = copy.finish().unwrap_err();
    assert!(matches!(error, FrameGraphError::InvalidNodeOperation { pass, .. } if pass == id));
    assert_eq!(frame.compile(CompileOptions::default()).unwrap_err(), error);

    let mut frame = graph.begin_frame();
    drop(frame.copy_commands("unfinished"));
    assert!(matches!(
        frame.compile(CompileOptions::default()),
        Err(FrameGraphError::UnclosedPass { label, .. }) if label == "unfinished"
    ));
}

#[test]
fn a_zero_sized_command_can_be_retained_without_producing_a_value() -> Result<(), FrameGraphError> {
    let mut graph = FrameGraph::new();
    let mut frame = graph.begin_frame();
    let src = frame.create_buffer(BufferDesc::new("source", 16))?;
    let dst = frame.create_buffer(BufferDesc::new("destination", 16))?;
    let mut copy = frame.copy_commands("empty range");
    copy.set_side_effect(true)
        .copy_buffer_to_buffer(src, 0, dst, 0, 0)?;
    let id = copy.finish()?;
    let compiled = frame.compile(CompileOptions::full_report())?;
    let plan = compiled.report().unwrap().full.as_ref().unwrap();
    assert_eq!(plan.nodes[0].id, id);
    assert!(plan.nodes[0].side_effect);
    assert!(plan.accesses.is_empty());
    assert!(plan.values.is_empty());
    Ok(())
}
