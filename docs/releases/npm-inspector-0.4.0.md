# @zenfg/inspector 0.4.0

Date: 2026-12-19

### Changes

- In a retained pass, expand **Trace** beside a resource in **Relations** to
  follow its direct producers and consumers. Use **Back** to return to the
  expanded trace with its scroll position and keyboard focus restored.
- Inspect a debug group's value inputs and outputs separately from ordering
  dependencies, declarations and output roots. Expand a resource to see the
  passes on each side of the group boundary.
- Turn off **Display → Ordering dependencies** to hide ordering-only edges
  without moving the graph. Ordering is visible by default and remains
  available in **Relations** and **Trace** even when hidden in Graph.

### Upgrading

Loading a new Snapshot clears the selection, **Trace** history and
**View passes** group scope and closes the detail pane. This prevents
Inspector from selecting an unrelated object when the new frame reuses
an ID. The active view, search terms, ordinary filters, sorting and display
preferences persist.

Existing capture providers remain compatible. Inspector still depends on
exactly `@zenfg/snapshot` 0.1.3 and reads Snapshot 1.2. See the
[Inspector upgrade notes](https://github.com/uinosoft/zenfg/blob/npm/inspector/v0.4.0/packages/inspector/docs/MIGRATION.md).

### References

[PR #45](https://github.com/uinosoft/zenfg/pull/45),
[PR #46](https://github.com/uinosoft/zenfg/pull/46),
[PR #47](https://github.com/uinosoft/zenfg/pull/47),
and [PR #48](https://github.com/uinosoft/zenfg/pull/48).
