# @zenfg/inspector upgrade notes

<!-- generated:language:start -->
**English** | [简体中文][documentation-zh]

[documentation-en]: ./MIGRATION.md
[documentation-zh]: ./MIGRATION.zh-CN.md
<!-- generated:language:end -->

Package API versions and Snapshot wire versions are independent. The historical
changes below apply to the named releases, not to every current integration.

## Replacing a capture in Inspector 0.4.0

An ID can refer to a different pass or resource in the next frame. When
**Capture**, a file import or `setSnapshot()` successfully loads a Snapshot,
Inspector clears the selection, closes details and clears **Trace** history
and the **View passes** group scope. Select the object again in the new
capture. To inspect a single group, use **Group Hierarchy → View passes**
again. Failed or canceled operations leave the current investigation intact.

The active view, search terms, ordinary list filters, sorting and display
preferences persist. Existing capture providers need no changes. Inspector
still uses `@zenfg/snapshot` 0.1.3 to read Snapshot 1.2.

## Importing captures in Inspector 0.3.1

Inspector uses `@zenfg/snapshot` 0.1.3. A failed import leaves the current
capture in place. If the error points to `producerNodeIds`, check whether the
listed pass wrote any part of the output. For example, WebGPU 0.3.0 could list
a zero-byte clear. Save the original file and recapture with WebGPU 0.3.1.
If replay is impossible, keep the original reader with the file for inspection.
Changing the Snapshot version cannot correct the recorded write.

## Inspector initial graph visibility

Resource declaration nodes are hidden initially in the Graph view. To retain
0.1.0's initial display, pass `showResourceDeclarations: true` to
`FrameGraphInspector` or `mountFrameGraphInspector`. Users can also enable the
Declarations control or reveal a resource in the graph. Resource tables and
Snapshot data retain the declarations regardless of this display setting.

The redesigned Overview, search, keyboard navigation, relation focus and zoom
controls do not require a capture-provider API migration. Existing supported
construction and CPU/GPU/both capture requests remain available.

## Capture providers in beta.4

Forward the requested CPU, GPU or both timing mode to the runtime. The Capture
action requests both; imported files retain their captured data. CPU-only
programmatic captures must work without timestamp-query support.

## Release history

See [component release notes](https://github.com/uinosoft/zenfg/tree/npm/inspector/v0.2.0/docs/releases)
for package versions and historical acceptance evidence.
