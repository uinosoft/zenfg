use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fmt,
    ops::Range,
    time::Instant,
};

use crate::{
    AccessMode, AccessReport, AccessRole, AllocationId, AllocationReport, CompilationReport,
    CompilationSummary, CompilationTimings, CompileOptions, CulledNodeReason, CulledNodeReport,
    DebugGroupReport, DependencyKind, DependencyReport, ExecutionOptions, ExecutionSegmentKind,
    ExecutionSegmentReport, Frame, FrameGraphError, FullCompilationReport, HazardKind,
    InitialContents, NodeKind, NodeReport, PassId, ReportLevel, ResourceDescriptor, ResourceId,
    ResourceKind, ResourceLifetime, ResourceOrigin, ResourceRange, ResourceReport, ResourceUsage,
    RootReport, TextureSubresourceRange, UndefinedCause, UsagePolicy, ValueId, ValueKind,
    ValueReport, ViewId, ViewReport,
    execution::{ExecutionTextureViewDescriptor, ExecutionViewPlan},
    model::{
        AccessRecord, DebugGroupRecord, NodeRecord, NormalizedRange, ResourceRecord, ViewRecord,
    },
};

#[derive(Clone, Debug)]
pub(crate) struct CompiledPlan {
    pub(crate) retained_nodes: Vec<NodeRecord>,
    pub(crate) usages: HashMap<ResourceId, ResourceUsage>,
    pub(crate) allocations: Vec<AllocationReport>,
    pub(crate) physical_allocations: Vec<PhysicalAllocationPlan>,
    pub(crate) execution_views: Vec<ExecutionViewPlan>,
    pub(crate) execution_segments: Vec<ExecutionSegmentReport>,
    pub(crate) debug_groups: Vec<DebugGroupRecord>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum AllocationKey {
    Buffer {
        size: u64,
        usage: wgpu::BufferUsages,
    },
    Texture {
        format: wgpu::TextureFormat,
        size: (u32, u32, u32),
        dimension: wgpu::TextureDimension,
        mip_level_count: u32,
        sample_count: u32,
        view_formats: Vec<wgpu::TextureFormat>,
        usage: wgpu::TextureUsages,
    },
}

impl AllocationKey {
    pub(crate) fn kind(&self) -> ResourceKind {
        match self {
            Self::Buffer { .. } => ResourceKind::Buffer,
            Self::Texture { .. } => ResourceKind::Texture,
        }
    }

    pub(crate) fn compatibility_key(&self) -> String {
        match self {
            Self::Buffer { size, usage } => format!("buffer|{size}|{}", usage.bits()),
            Self::Texture {
                format,
                size,
                dimension,
                mip_level_count,
                sample_count,
                view_formats,
                usage,
            } => format!(
                "texture|{format:?}|{}x{}x{}|{dimension:?}|{mip_level_count}|{sample_count}|{}|{}",
                size.0,
                size.1,
                size.2,
                view_formats
                    .iter()
                    .map(|format| format!("{format:?}"))
                    .collect::<Vec<_>>()
                    .join(","),
                usage.bits()
            ),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct PhysicalAllocationPlan {
    pub(crate) id: AllocationId,
    pub(crate) key: AllocationKey,
    pub(crate) scope: Option<crate::ResourcePoolScope>,
    pub(crate) resource_ids: Vec<ResourceId>,
    pub(crate) estimated_byte_size: u64,
}

impl PhysicalAllocationPlan {
    fn report(&self, scopes: &mut HashMap<crate::ResourcePoolScope, usize>) -> AllocationReport {
        AllocationReport {
            id: self.id,
            kind: self.key.kind(),
            compatibility_key: match self.scope {
                None => self.key.compatibility_key(),
                Some(scope) => {
                    let next = scopes.len() + 1;
                    let index = scopes.entry(scope).or_insert(next);
                    format!("scope:{index}|{}", self.key.compatibility_key())
                }
            },
            resource_ids: self.resource_ids.clone(),
            estimated_byte_size: self.estimated_byte_size,
        }
    }
}

/// An owned, single-use compilation result.
///
/// The plan holds the exclusive [`FrameGraph`](crate::FrameGraph) borrow and any
/// retained callbacks/native bindings until it is dropped or executed. CPU-only
/// callers may inspect reports and planning facts without executing. Execution
/// consumes the value, performs a complete preflight, encodes retained work, and
/// returns transient allocations to the owning graph's pool.
pub struct CompiledFrame<'frame> {
    pub(crate) owner: u64,
    pub(crate) recording: u64,
    pub(crate) graph: &'frame mut crate::FrameGraph,
    pub(crate) plan: CompiledPlan,
    pub(crate) report: Option<CompilationReport>,
    pub(crate) resources: Vec<ResourceRecord>,
    pub(crate) native_resources: HashMap<ResourceId, crate::execution::NativeResource>,
    pub(crate) executors: HashMap<PassId, crate::execution::NodeExecutor<'frame>>,
}

impl fmt::Debug for CompiledFrame<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CompiledFrame")
            .field("retained_nodes", &self.plan.retained_nodes.len())
            .field("resources", &self.resources.len())
            .field("native_resources", &self.native_resources.len())
            .field("executors", &self.executors.len())
            .field("report", &self.report)
            .finish()
    }
}

impl<'frame> CompiledFrame<'frame> {
    /// Returns the requested compilation report, if reporting was enabled.
    ///
    /// [`CompileOptions::default`] produces no report. Summary and full reports
    /// are selected with [`CompileOptions::summary_report`] and
    /// [`CompileOptions::full_report`].
    pub fn report(&self) -> Option<&CompilationReport> {
        self.report.as_ref()
    }

    /// Takes the optional compilation report without cloning it.
    pub fn take_report(&mut self) -> Option<CompilationReport> {
        self.report.take()
    }

    /// Returns the number of nodes that survived dead-work elimination.
    pub fn retained_node_count(&self) -> usize {
        self.plan.retained_nodes.len()
    }

    /// Returns the wgpu usage inferred for a retained logical resource.
    ///
    /// `None` means the identity is unknown. A known resource with no retained
    /// accesses may report empty inferred usage or its explicit fixed/exposed usage.
    pub fn resource_usage(&self, resource: ResourceId) -> Option<ResourceUsage> {
        self.plan.usages.get(&resource).copied()
    }

    /// Returns the transient physical allocation plan.
    ///
    /// Imported and surface resources do not receive pool allocations.
    pub fn allocations(&self) -> &[AllocationReport] {
        &self.plan.allocations
    }

    /// Returns ordered encoder/submission segments in the retained plan.
    pub fn execution_segments(&self) -> &[ExecutionSegmentReport] {
        &self.plan.execution_segments
    }

    /// Executes once with default execution options.
    ///
    /// The queue must belong to the device passed to
    /// [`FrameGraph::with_device`](crate::FrameGraph::with_device). All failures
    /// are reported before the first command is encoded whenever possible.
    /// Native device-limit and ownership failures may be reported by wgpu.
    pub fn execute(self, queue: &wgpu::Queue) -> Result<(), FrameGraphError> {
        self.execute_with_options(queue, ExecutionOptions::default())
    }

    /// Executes once with caller-selected debug markers and frame identity.
    ///
    /// The queue must belong to the device passed to
    /// [`FrameGraph::with_device`](crate::FrameGraph::with_device).
    pub fn execute_with_options(
        self,
        queue: &wgpu::Queue,
        options: ExecutionOptions,
    ) -> Result<(), FrameGraphError> {
        crate::execution::execute(self, queue, options)
    }

    /// Executes once with immediate CPU timings and/or a non-blocking GPU readback.
    ///
    /// Timing is best-effort: unsupported timestamp queries, a busy prior
    /// readback, readback failure, or too many timed nodes produce an
    /// [`GpuTimingReport::Unavailable`](crate::GpuTimingReport::Unavailable)
    /// result while graph execution still succeeds. GPU timing covers retained
    /// render/compute nodes; CPU elapsed timing covers all executed node kinds.
    /// Execution failure returns no partial CPU report.
    /// The queue must belong to the device passed to
    /// [`FrameGraph::with_device`](crate::FrameGraph::with_device).
    pub fn execute_with_timing(
        self,
        queue: &wgpu::Queue,
        options: ExecutionOptions,
        timing: crate::TimingMode,
    ) -> Result<crate::ExecutionTiming, FrameGraphError> {
        crate::execution::execute_with_timing(self, queue, options, timing)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ContentState {
    Undefined(UndefinedCause),
    Defined {
        value: ValueId,
        producer: Option<PassId>,
    },
}

#[derive(Clone, Debug)]
struct Segment {
    start: u64,
    end: u64,
    content: ContentState,
    readers: BTreeSet<PassId>,
    last_writer: Option<PassId>,
}

#[derive(Clone, Debug, Default)]
struct IntervalState {
    segments: Vec<Segment>,
}

impl IntervalState {
    fn new(end: u64, content: ContentState) -> Self {
        Self {
            segments: if end == 0 {
                Vec::new()
            } else {
                vec![Segment {
                    start: 0,
                    end,
                    content,
                    readers: BTreeSet::new(),
                    last_writer: None,
                }]
            },
        }
    }

    fn split_at(&mut self, point: u64) {
        let Some(index) = self
            .segments
            .iter()
            .position(|segment| segment.start < point && point < segment.end)
        else {
            return;
        };
        let right = Segment {
            start: point,
            ..self.segments[index].clone()
        };
        self.segments[index].end = point;
        self.segments.insert(index + 1, right);
    }

    fn prepare(&mut self, range: Range<u64>) -> Range<usize> {
        self.split_at(range.start);
        self.split_at(range.end);
        let start = self
            .segments
            .iter()
            .position(|segment| segment.start >= range.start && segment.end <= range.end)
            .unwrap_or(self.segments.len());
        let end = self.segments[start..]
            .iter()
            .take_while(|segment| segment.end <= range.end)
            .count()
            + start;
        start..end
    }
}

#[derive(Clone, Debug)]
enum ResourceState {
    Buffer(IntervalState),
    Texture(BTreeMap<(u32, u8), IntervalState>),
}

// One dependency always refers to one interval. Keep this representation inline,
// especially for Summary, which counts distinct edges without building reports.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Piece {
    Buffer(crate::BufferRange),
    Texture(TextureSubresourceRange),
}

impl Piece {
    fn new(region: Option<&TextureSubresourceRange>, start: u64, end: u64) -> Self {
        match region {
            Some(region) => Self::Texture(TextureSubresourceRange {
                base_slice: start as u32,
                slice_count: (end - start) as u32,
                ..*region
            }),
            None => Self::Buffer(crate::BufferRange::new(start, end - start)),
        }
    }

    fn report(self) -> ResourceRange {
        match self {
            Self::Buffer(range) => ResourceRange::Buffer(range),
            Self::Texture(region) => ResourceRange::Texture(vec![region]),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct DependencyKey {
    from: PassId,
    to: PassId,
    resource: ResourceId,
    kind: DependencyKind,
    hazard: HazardKind,
    range: Piece,
    value: Option<ValueId>,
}

struct Analysis {
    level: ReportLevel,
    value_predecessors: BTreeMap<PassId, BTreeSet<PassId>>,
    root_producers: BTreeSet<PassId>,
    value_count: u32,
    dependency_count: usize,
    seen_dependencies: HashSet<DependencyKey>,
    dependencies: Vec<DependencyReport>,
    values: Vec<ValueReport>,
    root_reports: Vec<RootReport>,
}

impl Analysis {
    fn new(level: ReportLevel) -> Self {
        Self {
            level,
            value_predecessors: BTreeMap::new(),
            root_producers: BTreeSet::new(),
            value_count: 0,
            dependency_count: 0,
            seen_dependencies: HashSet::new(),
            dependencies: Vec::new(),
            values: Vec::new(),
            root_reports: Vec::new(),
        }
    }

    fn next_value(&mut self) -> Result<ValueId, FrameGraphError> {
        let id = ValueId::new(self.value_count);
        self.value_count =
            self.value_count
                .checked_add(1)
                .ok_or_else(|| FrameGraphError::Internal {
                    message: "value id overflow".into(),
                })?;
        Ok(id)
    }

    fn record_dependency(&mut self, edge: DependencyKey) {
        if edge.from == edge.to || !self.seen_dependencies.insert(edge) {
            return;
        }
        self.dependency_count += 1;
        if self.level == ReportLevel::Full {
            self.dependencies.push(DependencyReport {
                from: edge.from,
                to: edge.to,
                resource: edge.resource,
                kind: edge.kind,
                hazard: edge.hazard,
                range: edge.range.report(),
                value: edge.value,
            });
        }
    }
}

pub(crate) fn compile<'frame>(
    mut frame: Frame<'frame>,
    options: CompileOptions,
) -> Result<CompiledFrame<'frame>, FrameGraphError> {
    let total_start = Instant::now();
    let mut timings = CompilationTimings::default();

    let validation_start = Instant::now();
    validate_recording(&frame)?;
    timings.validation_ns = elapsed_ns(validation_start);

    let dependency_start = Instant::now();
    let mut analysis = Analysis::new(options.report_level);
    let mut states = initialize_states(&frame.resources, &mut analysis)?;
    analyze_nodes(&mut frame.nodes, &mut states, &mut analysis)?;
    analyze_roots(&frame, &mut states, &mut analysis)?;
    drop(states);
    timings.dependency_ns = elapsed_ns(dependency_start);

    let retention_start = Instant::now();
    let retained = collect_retained(&frame.nodes, &analysis);
    timings.retention_ns = elapsed_ns(retention_start);

    let planning_start = Instant::now();
    let usages = derive_usages(&frame.resources, &frame.nodes, &retained)?;
    let lifetimes = compute_lifetimes(&frame.nodes, &retained);
    let (physical_allocations, allocation_by_resource) =
        build_allocations(&frame.resources, &usages, &lifetimes)?;
    let mut scope_classes = HashMap::new();
    let allocations = physical_allocations
        .iter()
        .map(|allocation| allocation.report(&mut scope_classes))
        .collect::<Vec<_>>();
    let retained_nodes: Vec<_> = frame
        .nodes
        .iter()
        .filter(|node| retained.contains(&node.id))
        .cloned()
        .collect();
    let execution_views =
        build_execution_view_plans(&retained_nodes, &frame.resources, &frame.views)?;
    let execution_segments = build_execution_segments(&retained_nodes);
    let runtime_debug_groups = retained_debug_groups(&frame.debug_groups, &retained_nodes);
    timings.planning_ns = elapsed_ns(planning_start);

    let report = if options.report_level == ReportLevel::None {
        None
    } else {
        let report_start = Instant::now();
        let mut summary = build_summary(
            &frame,
            &retained,
            &analysis,
            &allocations,
            &lifetimes,
            &usages,
            timings,
        );
        let full = if options.report_level == ReportLevel::Full {
            Some(build_full_report(
                &frame,
                &retained,
                analysis,
                &usages,
                &lifetimes,
                &allocations,
                &allocation_by_resource,
                execution_segments.clone(),
            ))
        } else {
            None
        };
        summary.timings.report_ns = elapsed_ns(report_start);
        summary.timings.total_ns = elapsed_ns(total_start);
        Some(CompilationReport { summary, full })
    };

    let plan = CompiledPlan {
        retained_nodes,
        usages,
        allocations,
        physical_allocations,
        execution_views,
        execution_segments,
        debug_groups: runtime_debug_groups,
    };
    let Frame {
        graph,
        owner,
        recording,
        resources,
        views: _,
        native_resources,
        executors,
        ..
    } = frame;
    let mut runtime_resource_ids = plan
        .retained_nodes
        .iter()
        .flat_map(|node| node.accesses.iter().map(|access| access.resource))
        .collect::<BTreeSet<_>>();
    for allocation in &plan.physical_allocations {
        runtime_resource_ids.extend(allocation.resource_ids.iter().copied());
    }
    let resources = resources
        .into_iter()
        .filter(|resource| runtime_resource_ids.contains(&resource.id))
        .collect();
    let mut native_resources = native_resources;
    native_resources.retain(|resource, _| runtime_resource_ids.contains(resource));
    let mut executors = executors;
    executors.retain(|pass, _| retained.contains(pass));

    Ok(CompiledFrame {
        owner,
        recording,
        graph,
        plan,
        report,
        resources,
        native_resources,
        executors,
    })
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum ExecutionViewKey {
    Explicit(ViewId),
    Implicit {
        resource: ResourceId,
        descriptor: ExecutionTextureViewDescriptor,
    },
}

fn build_execution_view_plans(
    nodes: &[NodeRecord],
    resources: &[ResourceRecord],
    views: &[ViewRecord],
) -> Result<Vec<ExecutionViewPlan>, FrameGraphError> {
    let resources = resources
        .iter()
        .map(|resource| (resource.id, resource))
        .collect::<HashMap<_, _>>();
    let views = views
        .iter()
        .map(|view| (view.id, view))
        .collect::<HashMap<_, _>>();
    let mut indices = HashMap::<ExecutionViewKey, usize>::new();
    let mut plans = Vec::<ExecutionViewPlan>::new();

    for access in nodes.iter().flat_map(|node| &node.accesses) {
        let Some(usage) = access.role.texture_usage() else {
            continue;
        };
        if matches!(
            access.role,
            AccessRole::TextureCopySrc | AccessRole::TextureCopyDst
        ) {
            continue;
        }
        let resource =
            resources
                .get(&access.resource)
                .copied()
                .ok_or_else(|| FrameGraphError::Internal {
                    message: format!("unknown texture resource {}", access.resource),
                })?;
        let ResourceDescriptor::Texture(texture) = &resource.descriptor else {
            return Err(FrameGraphError::Internal {
                message: format!("texture access {} references a buffer", access.id),
            });
        };
        let explicit = access.view.and_then(|view| views.get(&view).copied());
        let descriptor = execution_view_descriptor(texture, access, explicit, usage)?;
        let key = match access.view {
            Some(view) => ExecutionViewKey::Explicit(view),
            None => ExecutionViewKey::Implicit {
                resource: access.resource,
                descriptor: descriptor.clone(),
            },
        };
        if let Some(index) = indices.get(&key).copied() {
            let plan = &mut plans[index];
            plan.descriptor.usage |= usage;
            plan.accesses.push(access.id);
        } else {
            let index = plans.len();
            indices.insert(key, index);
            plans.push(ExecutionViewPlan {
                resource: access.resource,
                descriptor,
                accesses: vec![access.id],
            });
        }
    }
    Ok(plans)
}

fn execution_view_descriptor(
    texture: &crate::TextureDesc,
    access: &AccessRecord,
    explicit: Option<&ViewRecord>,
    usage: wgpu::TextureUsages,
) -> Result<ExecutionTextureViewDescriptor, FrameGraphError> {
    let NormalizedRange::Texture(regions) = &access.range else {
        return Err(FrameGraphError::Internal {
            message: format!("texture access {} has a buffer range", access.id),
        });
    };
    let first = regions.first().ok_or_else(|| FrameGraphError::Internal {
        message: format!("texture access {} has an empty range", access.id),
    })?;
    let dimension = explicit
        .and_then(|view| view.descriptor.dimension)
        .unwrap_or_else(|| texture.default_view_dimension());
    let (base_array_layer, array_layer_count) = if texture.dimension == wgpu::TextureDimension::D3 {
        (0, None)
    } else {
        (
            explicit
                .map(|view| view.descriptor.base_array_layer)
                .unwrap_or(first.base_slice),
            Some(
                explicit
                    .and_then(|view| view.descriptor.array_layer_count)
                    .unwrap_or(first.slice_count),
            ),
        )
    };
    Ok(ExecutionTextureViewDescriptor {
        label: explicit
            .map(|view| view.descriptor.label.clone())
            .unwrap_or_default(),
        format: explicit
            .and_then(|view| view.descriptor.format)
            .unwrap_or(texture.format),
        dimension,
        usage,
        aspect: first.aspect,
        base_mip_level: explicit
            .map(|view| view.descriptor.base_mip_level)
            .unwrap_or(first.base_mip_level),
        mip_level_count: explicit
            .and_then(|view| view.descriptor.mip_level_count)
            .unwrap_or(u32::try_from(regions.len()).unwrap_or(u32::MAX)),
        base_array_layer,
        array_layer_count,
    })
}

fn retained_debug_groups(
    groups: &[DebugGroupRecord],
    nodes: &[NodeRecord],
) -> Vec<DebugGroupRecord> {
    let by_id = groups
        .iter()
        .map(|group| (group.id, group))
        .collect::<HashMap<_, _>>();
    let mut retained = BTreeSet::new();
    for node in nodes {
        let mut current = node.debug_group;
        while let Some(group) = current {
            if !retained.insert(group) {
                break;
            }
            current = by_id.get(&group).and_then(|record| record.parent);
        }
    }
    groups
        .iter()
        .filter(|group| retained.contains(&group.id))
        .cloned()
        .collect()
}

fn validate_recording(frame: &Frame<'_>) -> Result<(), FrameGraphError> {
    for node in &frame.nodes {
        for access in &node.accesses {
            let resource = frame.resource(access.resource)?;
            if resource.kind() != access.role.kind() {
                return Err(FrameGraphError::Internal {
                    message: format!(
                        "access {} role {:?} does not match resource kind {:?}",
                        access.id,
                        access.role,
                        resource.kind()
                    ),
                });
            }
            if !role_allowed_in_node(node.kind, access.role) {
                return Err(FrameGraphError::InvalidNodeOperation {
                    pass: node.id,
                    resource: Some(access.resource),
                    message: format!(
                        "access role {:?} is not valid for a {:?} node",
                        access.role, node.kind
                    ),
                });
            }
        }
    }
    Ok(())
}

fn role_allowed_in_node(kind: NodeKind, role: AccessRole) -> bool {
    match kind {
        NodeKind::Render => !matches!(
            role,
            AccessRole::TextureCopySrc
                | AccessRole::TextureCopyDst
                | AccessRole::BufferCopySrc
                | AccessRole::BufferCopyDst
        ),
        NodeKind::Compute => matches!(
            role,
            AccessRole::SampledTexture
                | AccessRole::StorageTextureRead
                | AccessRole::StorageTextureWrite
                | AccessRole::UniformBuffer
                | AccessRole::StorageBufferRead
                | AccessRole::StorageBufferWrite
                | AccessRole::IndirectBuffer
        ),
        NodeKind::Copy => matches!(
            role,
            AccessRole::TextureCopySrc
                | AccessRole::TextureCopyDst
                | AccessRole::BufferCopySrc
                | AccessRole::BufferCopyDst
        ),
        NodeKind::ClearBuffer => role == AccessRole::BufferCopyDst,
        NodeKind::Command | NodeKind::ExternalSubmission => true,
    }
}

fn initialize_states(
    resources: &[ResourceRecord],
    analysis: &mut Analysis,
) -> Result<Vec<ResourceState>, FrameGraphError> {
    let mut states = Vec::with_capacity(resources.len());
    for resource in resources {
        let initial = match resource.initial_contents {
            InitialContents::Defined => {
                let value = analysis.next_value()?;
                if analysis.level == ReportLevel::Full {
                    analysis.values.push(ValueReport {
                        id: value,
                        resource: resource.id,
                        producer: None,
                        kind: ValueKind::External,
                        range: full_resource_range(resource)?,
                    });
                }
                ContentState::Defined {
                    value,
                    producer: None,
                }
            }
            InitialContents::Undefined => ContentState::Undefined(match resource.origin {
                ResourceOrigin::Transient => UndefinedCause::Transient,
                ResourceOrigin::Imported => UndefinedCause::ImportedUndefined,
                ResourceOrigin::Surface => UndefinedCause::Surface,
            }),
        };
        match &resource.descriptor {
            ResourceDescriptor::Buffer(desc) => {
                states.push(ResourceState::Buffer(IntervalState::new(
                    desc.size, initial,
                )));
            }
            ResourceDescriptor::Texture(desc) => {
                let mut subresources = BTreeMap::new();
                for region in crate::graph::full_texture_range(desc) {
                    subresources.insert(
                        (region.base_mip_level, aspect_key(region.aspect)),
                        IntervalState::new(region.slice_count as u64, initial),
                    );
                }
                states.push(ResourceState::Texture(subresources));
            }
        }
    }
    Ok(states)
}

fn analyze_nodes(
    nodes: &mut [NodeRecord],
    states: &mut [ResourceState],
    analysis: &mut Analysis,
) -> Result<(), FrameGraphError> {
    for node in nodes {
        // Every dependency points to the current node. Bound the index by one
        // node's incoming edges and keep the report in first-encounter order.
        analysis.seen_dependencies.clear();
        for access in &mut node.accesses {
            if !access.graph_effect || access.range.is_empty() {
                continue;
            }
            let new_value = if access.mode == AccessMode::Write && access.produces_value {
                let value = analysis.next_value()?;
                if analysis.level == ReportLevel::Full {
                    access.value = Some(value);
                    analysis.values.push(ValueReport {
                        id: value,
                        resource: access.resource,
                        producer: Some(node.id),
                        kind: ValueKind::Write,
                        range: access.range.report(),
                    });
                }
                Some(value)
            } else {
                None
            };
            let state = states
                .get_mut(access.resource.get() as usize)
                .ok_or_else(|| FrameGraphError::Internal {
                    message: format!("missing state for resource {}", access.resource),
                })?;
            match (&access.range, state) {
                (NormalizedRange::Buffer(range), ResourceState::Buffer(state)) => {
                    process_interval(state, range.clone(), None, access, new_value, analysis)?;
                }
                (NormalizedRange::Texture(regions), ResourceState::Texture(states)) => {
                    for region in regions {
                        let state = states
                            .get_mut(&(region.base_mip_level, aspect_key(region.aspect)))
                            .ok_or_else(|| FrameGraphError::Internal {
                                message: format!(
                                    "missing texture state for resource {}, mip {}",
                                    access.resource, region.base_mip_level
                                ),
                            })?;
                        process_interval(
                            state,
                            region.base_slice as u64
                                ..(region.base_slice + region.slice_count) as u64,
                            Some(region),
                            access,
                            new_value,
                            analysis,
                        )?;
                    }
                }
                _ => {
                    return Err(FrameGraphError::Internal {
                        message: format!("range kind mismatch for resource {}", access.resource),
                    });
                }
            }
        }
    }
    Ok(())
}

fn process_interval(
    state: &mut IntervalState,
    range: Range<u64>,
    texture_region: Option<&TextureSubresourceRange>,
    access: &AccessRecord,
    new_value: Option<ValueId>,
    analysis: &mut Analysis,
) -> Result<(), FrameGraphError> {
    if range.is_empty() {
        return Ok(());
    }
    let indices = state.prepare(range);
    for segment in &mut state.segments[indices] {
        let piece = Piece::new(texture_region, segment.start, segment.end);
        let reporting = analysis.level != ReportLevel::None;
        if access.mode == AccessMode::Read || access.consumes_previous {
            let (value, producer) = require_defined(segment.content, access, piece)?;
            if let Some(from) = producer.filter(|&id| id != access.pass) {
                // Retention follows values even when no diagnostic data is requested.
                analysis
                    .value_predecessors
                    .entry(access.pass)
                    .or_default()
                    .insert(from);
                if reporting {
                    analysis.record_dependency(DependencyKey {
                        from,
                        to: access.pass,
                        resource: access.resource,
                        kind: DependencyKind::Value,
                        hazard: if access.mode == AccessMode::Read {
                            HazardKind::Raw
                        } else {
                            HazardKind::Preserve
                        },
                        range: piece,
                        value: Some(value),
                    });
                }
            }
        }

        if access.mode == AccessMode::Read {
            if reporting {
                segment.readers.insert(access.pass);
            }
            continue;
        }
        if reporting {
            let mut ordering = |from, hazard| {
                analysis.record_dependency(DependencyKey {
                    from,
                    to: access.pass,
                    resource: access.resource,
                    kind: DependencyKind::Ordering,
                    hazard,
                    range: piece,
                    value: None,
                });
            };
            for &reader in &segment.readers {
                ordering(reader, HazardKind::War);
            }
            if let Some(writer) = segment.last_writer {
                ordering(writer, HazardKind::Waw);
            }
            segment.last_writer = Some(access.pass);
            segment.readers.clear();
        }
        segment.content = if access.produces_value {
            ContentState::Defined {
                value: new_value.expect("write value"),
                producer: Some(access.pass),
            }
        } else {
            ContentState::Undefined(UndefinedCause::Discarded)
        };
    }
    Ok(())
}

fn require_defined(
    content: ContentState,
    access: &AccessRecord,
    piece: Piece,
) -> Result<(ValueId, Option<PassId>), FrameGraphError> {
    match content {
        ContentState::Defined { value, producer } => Ok((value, producer)),
        ContentState::Undefined(UndefinedCause::Discarded) => {
            Err(FrameGraphError::ReadAfterDiscard {
                pass: access.pass,
                resource: access.resource,
                range: describe_range(&piece.report()),
            })
        }
        ContentState::Undefined(_) if access.mode == AccessMode::Write => {
            Err(FrameGraphError::PreserveBeforeWrite {
                pass: access.pass,
                resource: access.resource,
                range: describe_range(&piece.report()),
            })
        }
        ContentState::Undefined(_) => Err(FrameGraphError::ReadBeforeWrite {
            pass: access.pass,
            resource: access.resource,
            range: describe_range(&piece.report()),
        }),
    }
}

fn analyze_roots(
    frame: &Frame<'_>,
    states: &mut [ResourceState],
    analysis: &mut Analysis,
) -> Result<(), FrameGraphError> {
    for root in &frame.roots {
        let state = states
            .get_mut(root.resource.get() as usize)
            .ok_or_else(|| FrameGraphError::Internal {
                message: format!("missing root state for resource {}", root.resource),
            })?;
        let mut producers = BTreeSet::new();
        let mut uses_initial_contents = false;
        match (&root.range, state) {
            (NormalizedRange::Buffer(range), ResourceState::Buffer(state)) => {
                collect_root_interval(
                    state,
                    range.clone(),
                    None,
                    root.resource,
                    &mut producers,
                    &mut uses_initial_contents,
                )?;
            }
            (NormalizedRange::Texture(regions), ResourceState::Texture(states)) => {
                for region in regions {
                    let state = states
                        .get_mut(&(region.base_mip_level, aspect_key(region.aspect)))
                        .ok_or_else(|| FrameGraphError::Internal {
                            message: "missing texture root state".into(),
                        })?;
                    collect_root_interval(
                        state,
                        region.base_slice as u64..(region.base_slice + region.slice_count) as u64,
                        Some(region),
                        root.resource,
                        &mut producers,
                        &mut uses_initial_contents,
                    )?;
                }
            }
            _ => {
                return Err(FrameGraphError::Internal {
                    message: "root range kind mismatch".into(),
                });
            }
        }
        analysis.root_producers.extend(producers.iter().copied());
        if analysis.level != ReportLevel::Full {
            continue;
        }
        let report = RootReport {
            resource: root.resource,
            reason: root.reason,
            range: root.range.report(),
            resolution: crate::RootResolution {
                producer_node_ids: producers.into_iter().collect(),
                uses_initial_contents,
            },
        };
        if !analysis.root_reports.contains(&report) {
            analysis.root_reports.push(report);
        }
    }
    Ok(())
}

fn collect_root_interval(
    state: &mut IntervalState,
    range: Range<u64>,
    texture_region: Option<&TextureSubresourceRange>,
    resource: ResourceId,
    producers: &mut BTreeSet<PassId>,
    uses_initial_contents: &mut bool,
) -> Result<(), FrameGraphError> {
    if range.is_empty() {
        return Ok(());
    }
    let indices = state.prepare(range);
    for segment in &state.segments[indices] {
        match segment.content {
            ContentState::Defined { producer, .. } => {
                if let Some(producer) = producer {
                    producers.insert(producer);
                } else {
                    *uses_initial_contents = true;
                }
            }
            ContentState::Undefined(_) => {
                let range = Piece::new(texture_region, segment.start, segment.end).report();
                return Err(FrameGraphError::RootReferencesUndefinedContents {
                    resource,
                    range: describe_range(&range),
                });
            }
        }
    }
    Ok(())
}

fn collect_retained(nodes: &[NodeRecord], analysis: &Analysis) -> BTreeSet<PassId> {
    let mut retained = BTreeSet::new();
    let mut stack: Vec<_> = nodes
        .iter()
        .filter(|node| node.side_effect)
        .map(|node| node.id)
        .chain(analysis.root_producers.iter().copied())
        .collect();
    while let Some(node) = stack.pop() {
        if !retained.insert(node) {
            continue;
        }
        if let Some(predecessors) = analysis.value_predecessors.get(&node) {
            stack.extend(predecessors.iter().copied());
        }
    }
    retained
}

fn derive_usages(
    resources: &[ResourceRecord],
    nodes: &[NodeRecord],
    retained: &BTreeSet<PassId>,
) -> Result<HashMap<ResourceId, ResourceUsage>, FrameGraphError> {
    let mut texture_required = HashMap::<ResourceId, wgpu::TextureUsages>::new();
    let mut buffer_required = HashMap::<ResourceId, wgpu::BufferUsages>::new();
    for node in nodes.iter().filter(|node| retained.contains(&node.id)) {
        for access in &node.accesses {
            if let Some(usage) = access.role.texture_usage() {
                *texture_required
                    .entry(access.resource)
                    .or_insert(wgpu::TextureUsages::empty()) |= usage;
            }
            if let Some(usage) = access.role.buffer_usage() {
                *buffer_required
                    .entry(access.resource)
                    .or_insert(wgpu::BufferUsages::empty()) |= usage;
            }
        }
    }
    let mut result = HashMap::with_capacity(resources.len());
    for resource in resources {
        match &resource.descriptor {
            ResourceDescriptor::Texture(desc) => {
                let required = texture_required
                    .get(&resource.id)
                    .copied()
                    .unwrap_or_else(wgpu::TextureUsages::empty);
                let available = match resource.origin {
                    ResourceOrigin::Transient => match desc.usage {
                        UsagePolicy::Infer => required,
                        UsagePolicy::Fixed(value) => value,
                    },
                    ResourceOrigin::Imported | ResourceOrigin::Surface => {
                        resource.exposed_texture_usage.unwrap_or(required)
                    }
                };
                if !available.contains(required) {
                    return Err(FrameGraphError::UsageMismatch {
                        resource: resource.id,
                        required: required.bits() as u64,
                        available: available.bits() as u64,
                    });
                }
                if resource.origin == ResourceOrigin::Transient && !required.is_empty() {
                    validate_transient_texture_usage(desc, available)?;
                }
                result.insert(resource.id, ResourceUsage::Texture(available));
            }
            ResourceDescriptor::Buffer(desc) => {
                let required = buffer_required
                    .get(&resource.id)
                    .copied()
                    .unwrap_or_else(wgpu::BufferUsages::empty);
                let available = match resource.origin {
                    ResourceOrigin::Transient => match desc.usage {
                        UsagePolicy::Infer => required,
                        UsagePolicy::Fixed(value) => value,
                    },
                    ResourceOrigin::Imported | ResourceOrigin::Surface => {
                        resource.exposed_buffer_usage.unwrap_or(required)
                    }
                };
                if !available.contains(required) {
                    return Err(FrameGraphError::UsageMismatch {
                        resource: resource.id,
                        required: required.bits() as u64,
                        available: available.bits() as u64,
                    });
                }
                result.insert(resource.id, ResourceUsage::Buffer(available));
            }
        }
    }
    Ok(result)
}

fn validate_transient_texture_usage(
    desc: &crate::TextureDesc,
    usage: wgpu::TextureUsages,
) -> Result<(), FrameGraphError> {
    if usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT)
        && desc.dimension == wgpu::TextureDimension::D1
    {
        return Err(FrameGraphError::InvalidResourceDescriptor {
            message: format!(
                "texture {} RENDER_ATTACHMENT usage requires a 2D or 3D texture",
                desc.label
            ),
        });
    }
    if desc.sample_count > 1 {
        if !usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT) {
            return Err(FrameGraphError::InvalidResourceDescriptor {
                message: format!(
                    "multisampled texture {} usage must include RENDER_ATTACHMENT",
                    desc.label
                ),
            });
        }
        if usage.contains(wgpu::TextureUsages::STORAGE_BINDING) {
            return Err(FrameGraphError::InvalidResourceDescriptor {
                message: format!(
                    "multisampled texture {} usage must not include STORAGE_BINDING",
                    desc.label
                ),
            });
        }
    }
    Ok(())
}

fn compute_lifetimes(
    nodes: &[NodeRecord],
    retained: &BTreeSet<PassId>,
) -> HashMap<ResourceId, ResourceLifetime> {
    let mut result = HashMap::new();
    for (index, node) in nodes
        .iter()
        .filter(|node| retained.contains(&node.id))
        .enumerate()
    {
        for access in &node.accesses {
            result
                .entry(access.resource)
                .and_modify(|lifetime: &mut ResourceLifetime| {
                    lifetime.first_use = lifetime.first_use.min(index);
                    lifetime.last_use = lifetime.last_use.max(index);
                })
                .or_insert(ResourceLifetime {
                    first_use: index,
                    last_use: index,
                });
        }
    }
    result
}

fn build_allocations(
    resources: &[ResourceRecord],
    usages: &HashMap<ResourceId, ResourceUsage>,
    lifetimes: &HashMap<ResourceId, ResourceLifetime>,
) -> Result<
    (
        Vec<PhysicalAllocationPlan>,
        HashMap<ResourceId, AllocationId>,
    ),
    FrameGraphError,
> {
    #[derive(Debug)]
    struct Builder {
        id: AllocationId,
        key: AllocationKey,
        scope: Option<crate::ResourcePoolScope>,
        last_use: usize,
        resources: Vec<ResourceId>,
        bytes: u64,
    }

    let mut candidates: Vec<_> = resources
        .iter()
        .filter(|resource| resource.origin == ResourceOrigin::Transient)
        .filter_map(|resource| {
            lifetimes
                .get(&resource.id)
                .map(|lifetime| (resource, *lifetime))
        })
        .collect();
    candidates
        .sort_by_key(|(resource, lifetime)| (lifetime.first_use, lifetime.last_use, resource.id));

    let mut builders: Vec<Builder> = Vec::new();
    let mut by_resource = HashMap::new();
    for (resource, lifetime) in candidates {
        let usage = usages
            .get(&resource.id)
            .copied()
            .ok_or_else(|| FrameGraphError::Internal {
                message: format!("missing usage for resource {}", resource.id),
            })?;
        let (key, bytes) = allocation_key_and_bytes(resource, usage)?;
        if let Some(existing) = builders.iter_mut().find(|allocation| {
            allocation.key == key
                && allocation.scope == resource.scope
                && allocation.last_use < lifetime.first_use
        }) {
            existing.last_use = lifetime.last_use;
            existing.resources.push(resource.id);
            by_resource.insert(resource.id, existing.id);
            continue;
        }
        let id = AllocationId::new(u32::try_from(builders.len()).map_err(|_| {
            FrameGraphError::Internal {
                message: "allocation id overflow".into(),
            }
        })?);
        builders.push(Builder {
            id,
            key,
            scope: resource.scope,
            last_use: lifetime.last_use,
            resources: vec![resource.id],
            bytes,
        });
        by_resource.insert(resource.id, id);
    }
    Ok((
        builders
            .into_iter()
            .map(|builder| PhysicalAllocationPlan {
                id: builder.id,
                key: builder.key,
                scope: builder.scope,
                resource_ids: builder.resources,
                estimated_byte_size: builder.bytes,
            })
            .collect(),
        by_resource,
    ))
}

pub(crate) fn allocation_key_and_bytes(
    resource: &ResourceRecord,
    usage: ResourceUsage,
) -> Result<(AllocationKey, u64), FrameGraphError> {
    match (&resource.descriptor, usage) {
        (ResourceDescriptor::Buffer(desc), ResourceUsage::Buffer(usage)) => {
            let size = allocation_buffer_size(desc.size)?;
            Ok((AllocationKey::Buffer { size, usage }, size))
        }
        (ResourceDescriptor::Texture(desc), ResourceUsage::Texture(usage)) => {
            let mut formats = desc.view_formats.clone();
            formats.sort_by_key(|format| format!("{format:?}"));
            formats.dedup();
            Ok((
                AllocationKey::Texture {
                    format: desc.format,
                    size: (
                        desc.size.width,
                        desc.size.height,
                        desc.size.depth_or_array_layers,
                    ),
                    dimension: desc.dimension,
                    mip_level_count: desc.mip_level_count,
                    sample_count: desc.sample_count,
                    view_formats: formats,
                    usage,
                },
                estimate_texture_bytes(desc),
            ))
        }
        _ => Err(FrameGraphError::Internal {
            message: format!("usage kind mismatch for resource {}", resource.id),
        }),
    }
}

fn allocation_buffer_size(size: u64) -> Result<u64, FrameGraphError> {
    size.max(1).checked_next_power_of_two().ok_or_else(|| {
        FrameGraphError::InvalidResourceDescriptor {
            message: format!("buffer size {size} cannot be rounded to a power-of-two bucket"),
        }
    })
}

fn estimate_texture_bytes(desc: &crate::TextureDesc) -> u64 {
    let (block_width, block_height) = desc.format.block_dimensions();
    let aspect = if desc.format.has_depth_aspect() {
        Some(wgpu::TextureAspect::DepthOnly)
    } else {
        None
    };
    // This is a planning estimate only; copy validation uses block_copy_size
    // directly and rejects formats without a buffer-copy footprint.
    let block_bytes = desc.format.block_copy_size(aspect).unwrap_or(4) as u64;
    let mut total = 0u64;
    for mip in 0..desc.mip_level_count {
        let width = (desc.size.width >> mip).max(1) as u64;
        let height = (desc.size.height >> mip).max(1) as u64;
        let depth = if desc.dimension == wgpu::TextureDimension::D3 {
            (desc.size.depth_or_array_layers >> mip).max(1) as u64
        } else {
            desc.size.depth_or_array_layers as u64
        };
        total = total.saturating_add(
            width
                .div_ceil(block_width as u64)
                .saturating_mul(height.div_ceil(block_height as u64))
                .saturating_mul(depth)
                .saturating_mul(block_bytes)
                .saturating_mul(desc.sample_count as u64),
        );
    }
    total
}

fn build_execution_segments(nodes: &[NodeRecord]) -> Vec<ExecutionSegmentReport> {
    let mut result = Vec::new();
    let mut graph_nodes = Vec::new();
    for node in nodes {
        if node.kind == NodeKind::ExternalSubmission {
            if !graph_nodes.is_empty() {
                result.push(ExecutionSegmentReport {
                    kind: ExecutionSegmentKind::FrameGraph,
                    nodes: core::mem::take(&mut graph_nodes),
                });
            }
            result.push(ExecutionSegmentReport {
                kind: ExecutionSegmentKind::ExternalSubmission,
                nodes: vec![node.id],
            });
        } else {
            graph_nodes.push(node.id);
        }
    }
    if !graph_nodes.is_empty() {
        result.push(ExecutionSegmentReport {
            kind: ExecutionSegmentKind::FrameGraph,
            nodes: graph_nodes,
        });
    }
    result
}

#[allow(clippy::too_many_arguments)]
fn build_summary(
    frame: &Frame<'_>,
    retained: &BTreeSet<PassId>,
    analysis: &Analysis,
    allocations: &[AllocationReport],
    lifetimes: &HashMap<ResourceId, ResourceLifetime>,
    usages: &HashMap<ResourceId, ResourceUsage>,
    timings: CompilationTimings,
) -> CompilationSummary {
    let logical_transient_bytes = frame
        .resources
        .iter()
        .filter(|resource| resource.origin == ResourceOrigin::Transient)
        .filter(|resource| lifetimes.contains_key(&resource.id))
        .map(|resource| resource_estimated_bytes(resource, usages[&resource.id]))
        .fold(0, u64::saturating_add);
    CompilationSummary {
        recorded_node_count: frame.nodes.len(),
        retained_node_count: retained.len(),
        culled_node_count: frame.nodes.len() - retained.len(),
        resource_count: frame.resources.len(),
        view_count: frame.views.len(),
        access_count: frame
            .nodes
            .iter()
            .map(|node| {
                node.accesses
                    .iter()
                    .filter(|access| access.graph_effect)
                    .count()
            })
            .sum(),
        value_count: analysis.value_count as usize,
        dependency_count: analysis.dependency_count,
        allocation_count: allocations.len(),
        logical_transient_bytes,
        physical_allocation_bytes: allocations
            .iter()
            .map(|entry| entry.estimated_byte_size)
            .fold(0, u64::saturating_add),
        timings,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_full_report(
    frame: &Frame<'_>,
    retained: &BTreeSet<PassId>,
    analysis: Analysis,
    usages: &HashMap<ResourceId, ResourceUsage>,
    lifetimes: &HashMap<ResourceId, ResourceLifetime>,
    allocations: &[AllocationReport],
    allocation_by_resource: &HashMap<ResourceId, AllocationId>,
    execution_segments: Vec<ExecutionSegmentReport>,
) -> FullCompilationReport {
    let node_report = |recording_order: usize, node: &NodeRecord| NodeReport {
        id: node.id,
        recording_order: u32::try_from(recording_order).unwrap_or(u32::MAX),
        kind: node.kind,
        label: node.label.clone(),
        side_effect: node.side_effect,
        debug_group: node.debug_group,
    };
    FullCompilationReport {
        nodes: frame
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, node)| retained.contains(&node.id))
            .map(|(order, node)| node_report(order, node))
            .collect(),
        culled_nodes: frame
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, node)| !retained.contains(&node.id))
            .map(|(recording_order, node)| CulledNodeReport {
                id: node.id,
                recording_order: u32::try_from(recording_order).unwrap_or(u32::MAX),
                kind: node.kind,
                label: node.label.clone(),
                side_effect: node.side_effect,
                debug_group: node.debug_group,
                reason: CulledNodeReason::NotReachableFromRoot,
            })
            .collect(),
        resources: frame
            .resources
            .iter()
            .map(|resource| ResourceReport {
                id: resource.id,
                kind: resource.kind(),
                label: resource.label().to_owned(),
                origin: resource.origin,
                initial_contents: resource.initial_contents,
                descriptor: resource.descriptor.clone(),
                effective_usage: usages[&resource.id],
                estimated_byte_size: resource_estimated_bytes(resource, usages[&resource.id]),
                lifetime: lifetimes.get(&resource.id).copied(),
                allocation: allocation_by_resource.get(&resource.id).copied(),
                debug_group: resource.debug_group,
            })
            .collect(),
        views: frame
            .views
            .iter()
            .map(|view| ViewReport {
                id: view.id,
                texture: view.texture,
                descriptor: view.descriptor.clone(),
                range: view.range.report(),
            })
            .collect(),
        accesses: frame
            .nodes
            .iter()
            .flat_map(|node| node.accesses.iter().filter(|access| access.graph_effect))
            .map(|access| AccessReport {
                id: access.id,
                pass: access.pass,
                resource: access.resource,
                view: access.view,
                role: access.role,
                mode: access.mode,
                consumes_previous: access.consumes_previous,
                produces_value: access.produces_value,
                range: access.range.report(),
                value: access.value,
            })
            .collect(),
        values: analysis.values,
        dependencies: analysis.dependencies,
        roots: analysis.root_reports,
        allocations: allocations.to_vec(),
        execution_segments,
        diagnostics: Vec::new(),
        debug_groups: frame
            .debug_groups
            .iter()
            .map(|group| DebugGroupReport {
                id: group.id,
                parent: group.parent,
                label: group.label.clone(),
            })
            .collect(),
    }
}

fn resource_estimated_bytes(resource: &ResourceRecord, _usage: ResourceUsage) -> u64 {
    match &resource.descriptor {
        ResourceDescriptor::Buffer(desc) => desc.size,
        ResourceDescriptor::Texture(desc) => estimate_texture_bytes(desc),
    }
}

fn full_resource_range(resource: &ResourceRecord) -> Result<ResourceRange, FrameGraphError> {
    Ok(match &resource.descriptor {
        ResourceDescriptor::Buffer(desc) => {
            ResourceRange::Buffer(crate::BufferRange::new(0, desc.size))
        }
        ResourceDescriptor::Texture(desc) => {
            ResourceRange::Texture(crate::graph::full_texture_range(desc))
        }
    })
}

fn describe_range(range: &ResourceRange) -> String {
    match range {
        ResourceRange::Buffer(range) => {
            format!(
                "bytes {}..{}",
                range.offset,
                range.offset + range.size.unwrap_or(0)
            )
        }
        ResourceRange::Texture(regions) => regions
            .iter()
            .map(|region| {
                format!(
                    "mip {} slices {}..{} {:?}",
                    region.base_mip_level,
                    region.base_slice,
                    region.base_slice + region.slice_count,
                    region.aspect
                )
            })
            .collect::<Vec<_>>()
            .join(", "),
    }
}

fn aspect_key(aspect: wgpu::TextureAspect) -> u8 {
    match aspect {
        wgpu::TextureAspect::All => 0,
        wgpu::TextureAspect::StencilOnly => 1,
        wgpu::TextureAspect::DepthOnly => 2,
        wgpu::TextureAspect::Plane0 => 3,
        wgpu::TextureAspect::Plane1 => 4,
        wgpu::TextureAspect::Plane2 => 5,
    }
}

fn elapsed_ns(start: Instant) -> u64 {
    u64::try_from(start.elapsed().as_nanos()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use crate::{
        BufferDesc, BufferRange, ColorAttachmentOps, CompileOptions, FrameGraph,
        ImportBufferOptions, ImportTextureOptions, InitialContents, TextureDesc, TextureViewDesc,
        WriteContents,
    };

    #[test]
    fn no_report_skips_tracking_readers_and_materializing_diagnostics() {
        let mut graph = FrameGraph::new();
        let mut frame = graph.begin_frame();
        let buffer = frame.create_buffer(BufferDesc::new("ranges", 16)).unwrap();
        let writer = frame
            .clear_buffer("init", buffer, BufferRange::whole())
            .unwrap();
        let mut read = frame.command_pass("read");
        let _ = read
            .storage_buffer_read(buffer, BufferRange::new(4, 8))
            .unwrap();
        let reader = read.finish().unwrap();
        frame
            .mark_buffer_root(buffer, BufferRange::whole(), crate::RootReason::Output)
            .unwrap();

        let mut analysis = super::Analysis::new(crate::ReportLevel::None);
        let mut states = super::initialize_states(&frame.resources, &mut analysis).unwrap();
        super::analyze_nodes(&mut frame.nodes, &mut states, &mut analysis).unwrap();
        super::analyze_roots(&frame, &mut states, &mut analysis).unwrap();
        assert!(analysis.value_predecessors[&reader].contains(&writer));
        assert!(analysis.root_producers.contains(&writer));
        assert!(analysis.values.is_empty());
        assert!(analysis.root_reports.is_empty());
        assert!(analysis.dependencies.is_empty());
        assert_eq!(analysis.seen_dependencies.capacity(), 0);
        let super::ResourceState::Buffer(state) = &states[0] else {
            panic!("expected buffer state")
        };
        assert!(
            state
                .segments
                .iter()
                .all(|segment| segment.readers.is_empty() && segment.last_writer.is_none())
        );
    }

    #[test]
    fn depth24plus_estimate_is_independent_of_buffer_copy_footprint() {
        let desc = TextureDesc::new_2d("depth24plus", 4, 4, wgpu::TextureFormat::Depth24Plus);
        assert_eq!(super::estimate_texture_bytes(&desc), 64);
    }

    #[test]
    fn explicit_execution_view_unions_only_retained_usage() {
        let mut graph = FrameGraph::new();
        let mut frame = graph.begin_frame();
        let texture = frame
            .import_texture(
                TextureDesc::new_2d("shared", 4, 4, wgpu::TextureFormat::Rgba8Unorm),
                ImportTextureOptions::new(InitialContents::Defined),
            )
            .unwrap();
        let view = frame
            .create_texture_view(texture, TextureViewDesc::default())
            .unwrap();
        let mut sampled = frame.command_pass("sampled");
        let _ = sampled.sampled_texture(view).unwrap();
        sampled.finish_command(|_| Ok(())).unwrap();
        let mut storage = frame.command_pass("storage");
        let _ = storage.storage_texture_read(view).unwrap();
        storage.finish_command(|_| Ok(())).unwrap();
        let mut culled_attachment = frame.render_pass("culled-attachment");
        culled_attachment.set_side_effect(false);
        let _ = culled_attachment
            .color_attachment(view, ColorAttachmentOps::clear_store(wgpu::Color::BLACK))
            .unwrap();
        culled_attachment.finish_render(|_| Ok(())).unwrap();

        let compiled = frame.compile(CompileOptions::default()).unwrap();
        assert_eq!(compiled.plan.execution_views.len(), 1);
        assert_eq!(compiled.plan.execution_views[0].accesses.len(), 2);
        assert_eq!(
            compiled.plan.execution_views[0].descriptor.usage,
            wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::STORAGE_BINDING
        );
    }

    #[test]
    fn explicit_d2_view_uses_the_same_layer_in_range_and_execution_descriptor() {
        let mut graph = FrameGraph::new();
        let mut frame = graph.begin_frame();
        let mut texture_desc = TextureDesc::new_2d("array", 8, 8, wgpu::TextureFormat::Rgba8Unorm);
        texture_desc.size.depth_or_array_layers = 12;
        let texture = frame
            .import_texture(
                texture_desc,
                ImportTextureOptions::new(InitialContents::Defined),
            )
            .unwrap();
        let view = frame
            .create_texture_view(
                texture,
                TextureViewDesc {
                    dimension: Some(wgpu::TextureViewDimension::D2),
                    base_array_layer: 11,
                    ..Default::default()
                },
            )
            .unwrap();
        let mut pass = frame.command_pass("sample-last");
        let _ = pass.sampled_texture(view).unwrap();
        pass.finish_command(|_| Ok(())).unwrap();

        let compiled = frame.compile(CompileOptions::default()).unwrap();
        let access = &compiled.plan.retained_nodes[0].accesses[0];
        let super::NormalizedRange::Texture(regions) = &access.range else {
            panic!("expected texture range");
        };
        assert_eq!(regions[0].base_slice, 11);
        assert_eq!(regions[0].slice_count, 1);
        let descriptor = &compiled.plan.execution_views[0].descriptor;
        assert_eq!(descriptor.dimension, wgpu::TextureViewDimension::D2);
        assert_eq!(descriptor.base_array_layer, 11);
        assert_eq!(descriptor.array_layer_count, Some(1));
    }

    #[test]
    fn aliased_logical_textures_keep_distinct_execution_views() {
        let mut graph = FrameGraph::new();
        let mut frame = graph.begin_frame();
        let first = frame
            .create_texture(TextureDesc::new_2d(
                "first",
                4,
                4,
                wgpu::TextureFormat::Rgba8Unorm,
            ))
            .unwrap();
        let second = frame
            .create_texture(TextureDesc::new_2d(
                "second",
                4,
                4,
                wgpu::TextureFormat::Rgba8Unorm,
            ))
            .unwrap();
        let mut first_pass = frame.command_pass("first-write");
        let _ = first_pass
            .storage_texture_write(first, WriteContents::Overwrite)
            .unwrap();
        first_pass.finish_command(|_| Ok(())).unwrap();
        let mut second_pass = frame.command_pass("second-write");
        let _ = second_pass
            .storage_texture_write(second, WriteContents::Overwrite)
            .unwrap();
        second_pass.finish_command(|_| Ok(())).unwrap();

        let compiled = frame.compile(CompileOptions::default()).unwrap();
        assert_eq!(compiled.plan.physical_allocations.len(), 1);
        assert_eq!(compiled.plan.execution_views.len(), 2);
        assert_ne!(
            compiled.plan.execution_views[0].resource,
            compiled.plan.execution_views[1].resource
        );
    }

    #[test]
    fn compiled_runtime_sidecar_contains_only_retained_state() {
        let (device, _) = wgpu::Device::noop(&wgpu::DeviceDescriptor::default());
        let native = |label| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size: 4,
                usage: wgpu::BufferUsages::STORAGE,
                mapped_at_creation: false,
            })
        };
        let retained_native = native("retained");
        let culled_native = native("culled");
        let mut graph = FrameGraph::with_device(&device);
        let mut frame = graph.begin_frame();
        let retained = frame
            .import_buffer(
                BufferDesc::new("retained", 4),
                ImportBufferOptions::new(InitialContents::Defined),
            )
            .unwrap();
        let culled = frame
            .import_buffer(
                BufferDesc::new("culled", 4),
                ImportBufferOptions::new(InitialContents::Defined),
            )
            .unwrap();
        frame
            .bind_imported_buffer(retained, &retained_native)
            .unwrap();
        frame.bind_imported_buffer(culled, &culled_native).unwrap();
        let mut retained_pass = frame.command_pass("retained");
        let _ = retained_pass
            .storage_buffer_read(retained, BufferRange::whole())
            .unwrap();
        retained_pass.finish_command(|_| Ok(())).unwrap();
        let mut culled_pass = frame.command_pass("culled");
        culled_pass.set_side_effect(false);
        let _ = culled_pass
            .storage_buffer_read(culled, BufferRange::whole())
            .unwrap();
        culled_pass.finish_command(|_| Ok(())).unwrap();

        let compiled = frame.compile(CompileOptions::full_report()).unwrap();
        assert_eq!(compiled.resources.len(), 1);
        assert_eq!(compiled.native_resources.len(), 1);
        assert_eq!(compiled.executors.len(), 1);
        let report = compiled.report().unwrap().full.as_ref().unwrap();
        assert_eq!(report.resources.len(), 2);
        assert_eq!(report.nodes.len(), 1);
        assert_eq!(report.culled_nodes.len(), 1);
    }
}
