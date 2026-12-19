# @zenfg/inspector usage

<!-- generated:language:start -->
**English** | [简体中文][documentation-zh]

[documentation-en]: ./GUIDE.md
[documentation-zh]: ./GUIDE.zh-CN.md
<!-- generated:language:end -->

<a id="inspector-workbench-guide"></a>



`@zenfg/inspector` is an embeddable, renderer-independent DOM workbench for
ZenFG Snapshot data. It depends on `@zenfg/snapshot`, Cytoscape, and ELK, but has
no WebGPU, wgpu, engine, or host-UI dependency.

Use captured graphs, resource facts, and optional timings to understand a frame,
then export Snapshot JSON alongside code for human or AI-assisted analysis.
See the [analyze-and-verify workflow](./GUIDE.md#analyze-and-verify-a-frame).

The package owns Snapshot validation, migration, visualization, and workbench
state. The host owns layout around the workbench, live-capture policy, file
retention, and the renderer that produces Snapshot data.

Resource and access statistics describe the declarations captured in the graph.
They do not automatically scan all shader bindings or measure total GPU memory;
workload-private buffers can be absent. More explicit declarations can be useful
for diagnosis. See [Choosing resource declaration granularity](https://uinosoft.github.io/zenfg/docs/concepts/webgpu.html#choosing-resource-declaration-granularity).

<!-- skill:description:start -->
Use @zenfg/inspector to embed a Snapshot workbench, connect live captures, import diagnostics, customize themes, or release an Inspector instance.
<!-- skill:description:end -->

<!-- skill:quick-start:start -->
## Quick start

Run in a modern browser from your existing TypeScript app. Give the host element
an explicit size (for example, `height: 600px`) and supply a valid Snapshot capture.
Call `mountInspector(host, capture)` below; the returned function removes the workbench.

Mount one Inspector into a host element and provide an optional live-capture
callback:

```ts
import { mountFrameGraphInspector, type FrameGraphCaptureRequest } from '@zenfg/inspector';
import type { FrameGraphSnapshot } from '@zenfg/snapshot';

export function mountInspector(
	host: HTMLElement,
	capture: (request: FrameGraphCaptureRequest) => FrameGraphSnapshot | Promise<FrameGraphSnapshot>,
): () => void {
	const inspector = mountFrameGraphInspector(host, {
		captureSnapshot: capture,
		branding: 'ZenFG Inspector',
	});

	return () => inspector.destroy();
}
```

The host must have non-zero width and height. `FrameGraphInspector` fills that
host, so the same workbench can be embedded in a tool panel or mounted as a
full-page application.

Both `mountFrameGraphInspector(host, options)` and `new FrameGraphInspector(options)`
accept `FrameGraphInspectorOptions`. Graph starts with resource declaration nodes
hidden by default, emphasizing pass dependencies and explicit outputs. Set
`showResourceDeclarations: true` to start with declaration nodes visible:

```ts
import { FrameGraphInspector } from '@zenfg/inspector';

const inspector = new FrameGraphInspector({
	showResourceDeclarations: true,
});
```

This option sets the initial Graph visibility. Users can change it with the
**Declarations** toolbar toggle; the current choice persists across captures and
imports in that instance. Locating a resource through Graph search or **Show in
Graph** enables declarations automatically. Resources tables, details, memory,
and Snapshot exports always retain the complete resource data.
<!-- skill:quick-start:end -->

## Themes and style customization

Inspector uses Tokyo Night Storm by default and includes a complete Light preset.
Use public `--zfgi-*` variables on an owned host, or pass a theme object and call
`setTheme()` to update one instance without losing graph interaction state.
After changing external CSS dynamically, call `refreshTheme()` to synchronize
the Canvas graph. Static CSS is read automatically at mount.

See [Theming](./THEMING.md) for JS presets, the optional CSS preset stylesheet,
variable reference, compatibility aliases, and multi-instance behavior.

<!-- skill:tasks:start -->
## Common tasks

| Task | Public API |
| --- | --- |
| Mount into an existing element | `mountFrameGraphInspector()` |
| Construct without appending | `new FrameGraphInspector()` and its `dom` property |
| Request live data from the host | `captureSnapshot` option |
| Replace the current capture | `setSnapshot()` |
| Read the current canonical capture | `getSnapshot()` |
| Import and migrate a file | `importSnapshot()` |
| Download canonical Snapshot JSON | `downloadSnapshot()` |
| Copy canonical Snapshot JSON | `copySnapshotJson()` |
| Show resource declaration nodes initially | `showResourceDeclarations` option (default `false`) |
| Apply a preset or custom theme | `theme` option and `setTheme()` |
| Synchronize graph after external CSS changes | `refreshTheme()` |
| Set visible product branding | `branding` option |
| Limit imported file size | `maxImportBytes` option |
| Limit automatic graph layout | `maxGraphElements` option |
| Release DOM, workers, and listeners | `destroy()` |

Exact options, defaults, return types, and lifecycle behavior are documented by
the TSDoc preserved in the packaged source and declarations.
<!-- skill:tasks:end -->

<!-- skill:mistakes:start -->
## Common mistakes

| Symptom | Fix |
| --- | --- |
| The Inspector is mounted but invisible | Give the host element a non-zero width and height. |
| Live capture never becomes available | Provide `captureSnapshot`, or call `setSnapshot()` with canonical data. |
| A large capture has no graph layout | Raise `maxGraphElements` deliberately or use the tabular/raw views. |
| A failed import appears to do nothing | Inspect the visible validation feedback; the previous valid capture is intentionally preserved. |
| Old capture results replace new ones in host code | Let the Inspector own capture sequencing instead of applying asynchronous results separately. |
| DOM or worker resources remain after unmount | Call `destroy()` when the host tool is released. |
<!-- skill:mistakes:end -->

## Further reading

- [Hosted Inspector](https://uinosoft.github.io/zenfg/inspector/)
- [`@zenfg/snapshot`](https://github.com/uinosoft/zenfg/blob/npm/inspector/v0.2.0/packages/snapshot/README.md)
- [ZenFG documentation index](https://github.com/uinosoft/zenfg/blob/npm/inspector/v0.2.0/docs/README.md)

## CPU and GPU capture

The Capture action always requests CPU and GPU together. Providers receive
a `FrameGraphCaptureRequest` and must forward its timing mode to the runtime.
Timing is collected only for capture frames; imported data and normal frames are unchanged.
CPU columns, sorting, group sums and coverage include all retained node kinds.
CPU execute total and GPU span remain separate. Missing, culled and real zero
readings are distinct; zero does not guarantee zero CPU cost.


## Analyze and verify a frame

1. Capture an actual frame and inspect its graph, resource lifetimes, and diagnostics.
2. Check available CPU/GPU timings and their coverage. Locate the relevant passes
   and dependencies before deciding what to change.
3. Use the workbench's Snapshot JSON download or clipboard copy with the relevant
   graph declarations and renderer code for human or AI-assisted analysis. Include
   the observed problem and constraints; use pass names and resource IDs to make
   feedback precise. A Snapshot describes declared work, not shader behavior or
   an entire engine's internals.
4. Capture again after modifying the code. Compare the resulting structure and
   available measurements under comparable workload and device conditions.

This is an analysis workflow, not built-in AI integration or automatic optimization.
GPU timing depends on device support and node coverage; absent timing is not zero.
External-engine internals remain opaque. Snapshot does not include GPU resource
contents or replayable commands. The Inspector itself does not upload imported
snapshots; sharing exported data with another tool is a separate user action.

## Workbench behavior

The workbench provides Overview, Graph, Passes, Resources, Memory, and
Diagnostics views plus a selection Inspector. It supports live capture, direct
Snapshot replacement, file import, supported legacy migration, canonical
download, clipboard copy, filtering, sorting, group expansion, and graph
navigation.

The first capture opens Graph with no selection and the detail pane closed.
When **Capture**, a file import, or `setSnapshot()` successfully replaces the
Snapshot, the Inspector clears the selection, **Trace** history and **View passes**
group scope, and closes the detail pane. An ID can refer to a different object
in the next frame. Failed or canceled operations leave the current Snapshot and
its selection, details and filters intact.

Within the same Inspector instance, the active view, search terms, list filters,
sort order, explicit CPU/GPU timing choice, display options and detail pane width
persist. Group expansion follows matching paths. Graph fits the new Snapshot
when displayed.

| View | Purpose |
| --- | --- |
| Overview | Full-width GPU span, CPU execute, physical allocation estimate and retained-pass metrics, with the five slowest measured GPU or CPU passes, resource/pool summaries and diagnostic counts. Pass-kind counts and a nonzero culled-pass shortcut appear with Retained passes. Capture metadata, group counts and execution-segment facts are expandable. |
| Graph | Frame Flow structure, searchable by pass, resource, group, or output, with explicit target location and a collapsible legend. |
| Passes | All, Retained, or Culled passes, filtered by kind and name/ID/group, with execution-order, name, kind, or selected-source duration sorting. Pass List compares one CPU or GPU timing source at a time, using the same pass names, kind chips, axis, bars, milliseconds, and shares as Overview. Identifying name suffixes remain visible. Culled rows show culling reasons instead of timings. The separate Group Hierarchy has its own expansion, path search, and View passes action. |
| Resources | Name/ID/group, type, and Transient/Imported/Surface filters, plus name, estimated size, and first-use sorting. Rows show concise descriptors; full descriptors and allocations remain in details. |
| Memory | Physical allocation and alias savings estimates, a compact separate pool summary, and inclusive Pass Order lifetimes. Single and Shared allocations use the same collapsed physical rows with expandable logical resources. Allocation/physical-size sorting stays global; members remain with their parent. Search and All/Shared/Single/Unreferenced/Unallocated filters are available. |
| Diagnostics | Every captured error, warning, and informational message, including repeated codes. Counted severity buttons and code/message search filter messages; Compilation details separately contains expandable retention roots, culling reasons, and execution segments. |

Lists show the matching and total counts, retain continuous scrolling, and offer
**Clear filters**. By default, Passes order retained work by execution order, then culled work
by recording order when available, falling back to capture order. Retained means
the compiler kept a pass; it does not itself prove GPU execution. Culled work has
no execution order, segment, or GPU timing. The Group Hierarchy arrows only change
that tree; **Show in Graph** is a separate action.

Overview and Pass List place the pass name on its own first line, with kind and
a single Read/Write summary on the second line. Counts describe declared
Snapshot access entries. Read/Write labels use the corresponding Graph relation
colors; the counts use the normal text color.

Pass List adds an Order column for zero-based retained execution order; culled
rows show —. Overview has no Order column. Group paths are omitted from Pass
List rows, while group-path search, Group Hierarchy, and the full scoped group
path remain available.

**View passes** in Group Hierarchy opens Pass List for that group and all its
descendants, clears previous search/kind/compile-state filters, and preserves the
sort. The scope shows the full group path and **includes subgroups**. Group IDs
distinguish identically named groups within a Snapshot. Loading another Snapshot
clears the scope, even if it reuses the group ID. **Clear filters**, navigation
to all or culled passes, and explicitly locating a pass also clear the scope. Ordinary
group selection opens details without changing the pass filters. Group summaries
include descendants, so parent and child totals must not be added together.

Diagnostics preserve capture order within each severity and offer separate
node and resource links when a message references both. Culled-node links work
the same way as retained-node links. The Diagnostics tab shows error/warning
counts. Source, frame, and capture time are available under **Capture information**
in Overview; an absent capture timestamp is shown as unknown. The **Legend** button
stays at the bottom left while its scrollable panel opens above it, preserving the
canvas size and viewport. Click the button again, use the panel's close button,
press Escape, or click outside to dismiss it.
Graph controls also float over the canvas. **Search** opens the search field;
**Escape** dismisses it. Results show object type, ID, and group path when available;
exact names and IDs rank first. Arrow keys move through results and Enter locates
the active result. **Display** contains Declarations, Groups, Ordering dependencies,
and Collapse All.
Zoom controls show the current percentage, with zoom in/out, **100%** for readable
scale, **Fit selection**, and **Fit** for the full graph. These controls preserve
selection and do not expand groups. The selected-group action provides explicit
Expand/Collapse controls alongside the existing double-click gesture.

The selection pane has **Summary**, **Relations**, and **Raw** tabs. Summary
explains compilation status, timing coverage, accesses, allocation relationships,
and attached diagnostics. Relations distinguish access facts, dependencies,
output sources, and allocation membership. Raw shows the selected original
object and its JSON path in the canonical Snapshot, with field/value search,
folding, and copy of the complete object regardless of the current search. Legacy
imports explicitly identify their migrated canonical data. IDs can be copied
without their presentation labels.

Selecting an object opens its details on object views. Overview uses the full
width while retaining selection. The pane defaults to 300px and can be resized
from 300px to 480px while leaving at least 520px for the main view. Workspaces narrower than
828px use a modal drawer capped at 340px, with at least a 24px outside strip,
a backdrop, keyboard focus containment, and focus restoration when closed. The main content width determines table and information
layout; auxiliary table columns move into details when space is limited.
Arrow keys and Home/End switch tabs. Escape first dismisses the innermost active
menu or detail pane; the Examples host respects handled key events.

### Timing and memory interpretation

Timing labels distinguish not collected, partial coverage, complete coverage,
not applicable, and a measured zero. **Measured pass sum** is the sum of available
pass timings with its timed/eligible count; **GPU span** is displayed separately.
Opaque external work has no inferred duration. Passes is the comparison table
for individual timings; Diagnostics does not repeat it.

Overview and Pass List share one CPU/GPU timing-source choice per Inspector
instance. The initial source is CPU only when CPU has measured passes and GPU
has none; otherwise it is GPU, including when neither source has measurements.
After an explicit choice, capture refreshes keep that source even when its
measurements become unavailable. Switching the source preserves pass filters
and group scope. Duration sorting follows the selected source and reorders
passes when the source changes; execution-order, name, and kind sorting keep
their order. Pass details retain both CPU and GPU readings.

Both views show the selected source's milliseconds and share of its whole-capture
measured pass sum. Each source has its own capture-wide millisecond axis; search,
kind/state filters, group scope, and sorting do not change that source's share
denominator or bar scale. With pass filters active, Matched shows the selected
source's measured sum and share of its capture total. These pass sums are
separate from CPU execute elapsed time and GPU span. Missing or opaque
measurements show a text state without a bar. Missing measurements are not zero,
and a zero pass sum has no percentage.

Overview ranks measured passes by duration and shows their share of the entire
measured pass sum, including passes outside the top five; remaining measured
passes are summarized separately. GPU coverage counts
retained render/compute passes; CPU coverage counts all retained passes. A zero
sum has no percentage. Click a pass to locate it in Passes, or **View all passes**
to clear pass filters and open the list while preserving its sort and the shared
timing source. Expanded Overview disclosures stay with the Inspector instance.

Resources show the name first, followed by kind, origin, and compact descriptor
facts. Long names preserve their identifying tail, with the full name and ID on
hover; group paths remain searchable and available in details. Size bars compare
Snapshot-provided logical resource estimates against the largest known estimate
in the entire capture. Search, filters, and sorting do not change that scale.
Unknown estimates have no bar; `0 B` is a known zero. Declared buffer capacity is
shown separately when it adds information and never fills a missing estimate.
Logical estimates are distinct from shared physical allocations and actual GPU
memory use. **Data scope** explains the fields and known-estimate coverage.

Resource **Read** and **Write** counts include every declared access record,
including repeated ranges and culled passes, rather than execution counts or
unique pass counts. Select a count to open Relations filtered to that mode.
Lifetime boundaries use inclusive retained execution **Order**, matching Passes;
select a boundary to locate that pass. They are not elapsed time, and an
unavailable lifetime does not imply an unused resource.

Memory numbers are estimates with different scopes:

| Metric | Meaning |
| --- | --- |
| Transient estimate | Declared estimated sizes of transient logical resources. |
| Logical capacity | Allocation capacity counted for each assigned logical transient resource. |
| Physical allocation estimate | Estimated sizes of physical allocations in the allocation report, counted once each. |
| Alias savings estimate | Sum of `(transient member count − 1) × allocation capacity` for each allocation with multiple transient members. The same estimate appears in Overview. |
| Idle pool estimate | Producer-reported idle pool allocations at sampling time, which may outlive this graph. |

Unreferenced allocations remain in the physical total but do not offset alias
savings. Missing sizes on Single or unreferenced allocations do not invalidate
known savings; a missing shared allocation size makes the savings unknown and
shows its coverage. Imported and surface members do not contribute to savings.
**Data scope** separates referenced and unreferenced physical estimates from
logical capacity. Shared membership does not explain allocator decisions.

An unavailable report is not zero. Unknown resource/allocation sizes remain
unknown, and partial summaries show the known-size coverage. A valid empty report
can contain real zero totals. None of these metrics is total GPU memory or a
measured peak. Memory summaries always cover the entire Snapshot; filters change
the visible rows and matching count only. A lifetime includes both first and last
execution slots. Tick positions, grid lines, and resource bars share one stable
Snapshot coordinate range; missing lifetimes have no bar. The domain also
includes Imported/Surface members explicitly assigned to reported allocations;
these rows show their origin.

Memory top-level rows always represent physical allocations. Single and Shared
rows start collapsed and use the same columns, with Physical capacity counted
once per allocation. Single rows preview their sole logical resource. Expand
either kind to inspect logical resource rows, whose sizes are labeled Logical.
Global allocation-order or physical-size sorting moves the complete allocation;
expanded members stay with their parent in first-use order. Unreferenced
allocations have no expansion control. Unallocated logical resources appear in
a separate section and sort by logical estimate there.

Allocation tracks show the union of known logical lifetimes, merging overlapping
or adjacent inclusive slots while preserving gaps. They do not measure physical
residency. Missing member lifetimes show partial coverage; absent lifetimes do
not invent occupied slots. Search, filtering, and folding preserve the complete
allocation coverage and capture-wide axis even when only one member matches.

Select an allocation name or its coverage track to inspect that allocation.
Select a resource preview, expanded resource name, or resource lifetime track to
inspect the logical resource. The location icon goes to Resources; an inclusive
Order boundary locates its retained pass. Explicit resource location unfolds the
parent and clears blocking filters while retaining the chosen sort. Long names
retain identifying suffixes and full-name tooltips. Refreshes and folds restore
focus to the corresponding control or a useful fallback when the target
disappears. Filters and the timeline axis stay together while scrolling.

Group hierarchies merge secondary columns below 1000px and use compact rows
below 600px. Pass timing rows reflow below 600px; Resources and Memory reflow
below 800px, giving names the full row and placing sizes and lifetimes below. These
breakpoints use the available main content width, including an open selection
dock. GPU/CPU timings and resource estimates remain visible. Memory lifetimes
use the same full execution-slot domain at every
width. Allocation folds and estimate information persist across captures;
search temporarily expands matching allocations, and explicit location expands
the target without changing ordinary selection behavior.

Diagnostics severity counts always cover the complete Snapshot; the matching
count reflects search and severity together. Filtering messages does not filter
Compilation details. Summary puts object-specific measurements before auxiliary
facts and remembers each object's disclosure state. Relations keep object
selection separate from the location icon. Raw highlights matching fields and
values and always copies the complete canonical object, including hidden fields.

Overview labels pool reuse as cumulative: reuse/acquire counters cover the pool's
lifetime, not just the captured frame. Idle pool bytes remain separate from the
frame's physical allocation estimate. Logical transient estimates can include
resources referenced only by culled passes and are available under **Additional
snapshot details**.

### Frame Flow interaction

<!-- skill:group-view:start -->
#### Reading groups

Frame Flow draws resource output roots at the top level and uses recorded group
assignments for resource entrances and passes when **Groups** is enabled.
Enable **Declarations** to see resource entrances and use the expansion controls
to browse the captured hierarchy. Entrances stay in their recorded groups even
when another group uses the resource. **Imported** means the caller owns the
native storage. Group IDs distinguish groups with identical labels.

Select a group in **Graph** or **Passes → Group Hierarchy**. **Summary** shows
pass counts, CPU and GPU pass sums, and timing coverage. Summary and Group
Hierarchy count dependencies across the boundary of the group and all its
descendants. An edge between sibling groups is internal to their parent.

Open **Relations** to inspect the recorded relationships. The **Declarations**
and **Ordering dependencies** switches in Graph leave these details unchanged.

- **Value inputs** and **Value outputs** count distinct logical resource IDs
  on direct value dependencies entering and leaving the group, respectively.
  Expand a resource to see which passes produce and use the value.
- **Ordering dependencies** counts each directed execution constraint across
  the boundary. Expand a resource to see both passes and the direction of each
  constraint.
- **Declarations** shows resource declarations and retained passes on opposite
  sides of the boundary. As in Graph, a pass has a declaration entrance when
  it accesses the resource without an incoming dependency for that resource.
  The access can be a write. An entrance alone cannot establish the source of
  initial contents.
- **Output roots** lists roots with a recorded final producer or side-effect
  pass in the group. It also includes roots that use initial contents of a
  resource declared in the group. Missing Legacy sources remain unknown.

Select a pass name to continue tracing in its **Relations**. Use **Back** to
retrace each step. Returning to the group restores the expanded entries,
scroll position and keyboard focus.

Groups support diagnostics. They do not control retention or isolate GPU memory.
Shared or aliased allocations can contribute to several group summaries. Read
the [Frame Flow guide](#frame-flow-interaction) for the complete display and
selection behavior.
<!-- skill:group-view:end -->

Graph shows resource declarations, retained pass dependencies, and explicit
resource outputs in a single **Frame Flow** view. The compiler supplies final
producers and initial-content contributions for output roots. Lists and details
also include culled passes. Collapsed groups aggregate relationships and preserve
their underlying semantics.
Graph starts with resource declaration entrances hidden, focusing on pass
dependencies and outputs. Turn on the **Declarations** toolbar toggle to show
them. When hidden, declaration entrances, their relationships (including
initial-content output edges), and resource-only groups leave the layout. Pass
dependencies and producer-to-output edges remain. Hosts can set
`showResourceDeclarations: true` in `FrameGraphInspectorOptions` when constructing
or mounting an Inspector to start with declarations visible; the option sets only
the initial visibility.
Outputs with known initial-content contributions show **With initial contents**
or **Initial contents only**; unavailable Legacy sources are not inferred.
The toggle persists across views, captures, and imports within this Inspector instance.
Changing it fits the updated graph while preserving selection and group expansion.
Resources tables, details, memory, and Snapshot exports remain complete.

To follow data flow in a dense graph, turn off **Display → Ordering dependencies**.
This hides edges that only constrain execution order. Value, declaration and
output links keep their current visibility. Edge hints and **Focus relations**
ignore hidden dependencies, including those on mixed edges. **Display**
indicates when ordering is hidden.
Each Inspector starts with ordering visible and remembers your choice across
captures and imports.

Toggling ordering preserves the layout, viewport and selection. Hidden edges
still count toward the graph layout budget. Pass **Relations**, **Trace** and
the Snapshot retain all recorded dependencies.

All nodes use single-line borders. Ordinary passes are rounded rectangles,
external submissions are cut-corner rectangles, resource entrances are ellipses,
and output roots are right-pointing tags. Declarations and outputs each have a
role colour independent of Buffer/Texture; pass categories have distinct colours.
Resources and Memory retain their resource-type colours. Hover and selection
change border emphasis, not shape, text colour, or fill.

Passes show the name first, followed by kind, the zero-based execution slot
(``#n``), and segment index (``Sn``) when available. Horizontal layout expresses
dependencies, not measured execution times or a timeline.
Entrances show source/type first and the resource name second; outputs show their
purpose first and name second. Long names wrap within bounded labels, with full names
available on hover and in details. Output ranges appear only to distinguish
different ranges of the same resource and purpose. Exact ranges and final sources
remain in hover/details. Semantic zoom hides auxiliary types and range summaries.
The grouped legend describes the whole snapshot's Frame Flow, including collapsed
objects. It respects the **Declarations** and **Ordering dependencies** toggles
and remains stable while groups expand or collapse. Culled-only categories
and unused resources do not add legend entries.

Category fills are opaque sRGB tints over the canvas: 18% in Storm and 8% in
Light. Theme-specific node text targets at least 7:1 contrast. Supporting text targets 4.5:1, and identifying
borders/symbols target 3:1 against their adjacent backgrounds. Automated checks
cover both official themes and interaction states; custom CSS colour overrides must
preserve these contrast relationships.

Solid edges represent declarations, values, and output sources; dashed edges
represent ordering-only relationships. Edges never carry labels. Hover provides
temporary hints: resource entrances and edges link only to visible entrances and
edges with the same logical resource ID, regardless of range. Passes, groups, and
output nodes only highlight themselves. These associations do not imply matching
ranges or a continuous dataflow path, and never substitute a collapsed group for
a hidden resource entrance.
Direct and linked hover use the same strong visual style. Selection uses a blue
outline without a glow. Hovering a Summary or Relations link previews its target
in the graph using the same rules, without changing selection or moving the view;
leaving the link or changing/closing the detail pane clears the preview.

Resource **Pass accesses** groups records by pass, with retained passes in
execution Order followed by explicitly marked culled passes. Each declared
record retains its access mode, write contents, producesValue, and available
ranges as descriptive text. Only the pass name selects its details; the separate
location icon navigates to Passes. Pass details
use the same access facts. An access is not a graph
relationship and is not mapped to an arbitrary dependency edge.
Resource Relations also link to individual output roots by reason and range.

To follow one input or output, select a retained pass and open **Relations**.
Under **Reads** or **Writes**, expand **Trace** beside a resource. Repeated
accesses in each list share one trace and keep their individual access facts.
The trace lists every direct producer and consumer reported by value dependencies.
Ordering edges appear separately with their direction. A write that preserves
contents can have producers even when the pass declares no separate read.

The Snapshot identifies the pass and logical resource for each dependency.
It does not tie the dependency to an individual access, byte range or texture
region. If no dependency is recorded, the source remains unknown from this view.
Select a pass name in the trace to inspect it. **Back** retraces each step,
reopening the previous trace and restoring its scroll position and keyboard
focus. Selecting another object independently or loading a new Snapshot clears
the history. Select the resource name to inspect accesses across the full frame.

Clicking an entrance, edge, or Resources row selects the same logical resource,
including all its visible entrances and edges, but no passes, groups, or outputs.
An output still selects its Root. Its **View resource** action and other resource
links use the same resource selection. Changing to a different resource opens
Summary; selecting the current resource again preserves the active detail tab.
Selection does not switch workbench views, change filters, expand groups, or move
the viewport. A hidden entrance becomes selected when manually expanded; its
visible cross-group edges remain selected while it is hidden. Hover previews are
independent, with selection styling taking precedence, and never pin a tooltip.
Edge hints show their visible endpoints, resource, distinct relationship types,
and underlying relation count, including mixed types in aggregates. Clicking an
edge continues to select its logical resource.
**Focus relations** explicitly emphasizes the selected pass's directly recorded
relations and their visible endpoints, or a visible group's subtree and direct
boundary neighbors. Unrelated work fades; hover and selection remain readable.
Focus does not infer a continuous path from a shared resource ID, expand groups,
change selection, move the viewport, or filter the Snapshot. Turn it off to restore
the full graph. Selecting a different object updates the focus; unsupported
selection kinds or an unavailable graph disable it.
Double-clicking a group expands or collapses it without replacing selection;
single-click group selection waits briefly to distinguish that gesture.
Legacy outputs with unavailable
resolution remain visible but have no inferred source edges.

Explicit **Show in …** actions perform navigation: they switch views, clear
blocking filters, expand necessary ancestors, and scroll or center the target.
They close a narrow-host drawer so the target is visible. Graph search uses the
same explicit location behavior. Locating a resource through Graph search or
**Show in Graph** also turns Declarations on; ordinary selection and hover never
change the toggle. Failed location restores
the previous declaration and group settings. Objects absent from Frame Flow show an
explanation and a list-view action; locating an object does not bypass the graph
element budget. Ordinary selection and hover retain the behavior above.

Capture, import, and direct replacement share a revision counter so stale async
results cannot replace newer data. Failed or oversized imports leave the
current valid capture and UI state intact, and operation feedback can be expanded
to inspect the full failure reason. Views render their new capture on first
activation, and selection updates refresh only the active view and details.
Memory grouping and lifetime coordinates are cached per Snapshot; Raw is created
only when opened. Graph layout is lazy and is disabled
with an explanation when a capture exceeds `maxGraphElements`; the tabular and
raw views remain available.

Snapshot labels, URLs, extensions, and diagnostics are assigned through text
DOM APIs and are never executed as markup or code. The standalone Site page in
`apps/site/inspector` mounts this same package without adding duplicate controls.

<!-- skill:reading:start -->
## Usage references

- [Workbench and Frame Flow](#frame-flow-interaction)
- [Themes](./THEMING.md)
- [Upgrade notes](./docs/MIGRATION.md)
<!-- skill:reading:end -->
