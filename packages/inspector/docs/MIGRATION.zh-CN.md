<!-- translation: {"version":1,"source":"packages/inspector/docs/MIGRATION.md","sourceHash":"a527342c4da201bc876e45e6c92fd33f39b1419dc29516fa08aa5c9658aae499","state":"ready"} -->

<!-- generated:language:start -->
[English][documentation-en] | **简体中文**

[documentation-en]: ./MIGRATION.md
[documentation-zh]: ./MIGRATION.zh-CN.md
<!-- generated:language:end -->

<a id="zenfginspector-upgrade-notes"></a>

# @zenfg/inspector 升级说明

各包 API 版本与 Snapshot 线协议版本相互独立。下文所述历史变更适用于列出的版本，不代表所有当前集成方式。

<a id="replacing-a-capture-in-inspector-040"></a>

## 在 Inspector 0.4.0 中替换快照

相同的 ID 在下一帧可能指向不同的通道或资源。通过 **Capture**、文件导入或 `setSnapshot()` 成功加载快照后，Inspector 会取消对象选择，关闭详情面板，清空 **Trace** 历史并清除 **View passes** 设置的分组筛选范围。请在新快照中重新选择对象。若要只查看某个分组，请再次使用 **Group Hierarchy → View passes**。操作失败或取消时，当前调试状态保持不变。

当前视图、搜索词、常规列表筛选条件、排序方式和显示偏好均会保留。现有捕获提供方无需改动。Inspector 仍使用 `@zenfg/snapshot` 0.1.3 读取 Snapshot 1.2。

<a id="importing-captures-in-inspector-031"></a>

## 在 Inspector 0.3.1 中导入捕获文件

Inspector 使用 `@zenfg/snapshot` 0.1.3。导入失败时，当前捕获会保留。如果错误指向 `producerNodeIds`，请核实所列通道是否写入了输出范围内的任何数据。例如，WebGPU 0.3.0 可能把清零 0 字节的操作列为输出来源。请保留原文件，并用 WebGPU 0.3.1 重新捕获。如果无法回放，请同时保留原读取器以供查阅。修改 Snapshot 版本号无法纠正记录中的写入信息。

<a id="inspector-initial-graph-visibility"></a>

## Inspector 初始图可见性

在 Graph 视图中，资源声明节点默认隐藏。若要保留 0.1.0 的初始显示方式，请将 `showResourceDeclarations: true` 传给 `FrameGraphInspector` 或 `mountFrameGraphInspector`。用户也可以打开 Declarations 控件，或在图中显示某项资源。无论此显示设置如何，资源表和 Snapshot 数据都会保留这些声明。

重新设计的 Overview、搜索、键盘导航、关系聚焦和缩放控件不需要迁移捕获 provider API。现有受支持的初始化方式以及 CPU/GPU/both 捕获请求均可继续使用。

<a id="capture-providers-in-beta4"></a>

## beta.4 中的捕获 provider

将请求的 CPU、GPU 或 both 计时模式传递给运行时。Capture 操作会同时请求 CPU 和 GPU；导入的文件会保留捕获时已有的数据。即使不支持 timestamp-query，纯 CPU 的程序化捕获也必须能够工作。

<a id="release-history"></a>

## 发布历史

各包版本和历史验收依据见[组件发布说明](https://github.com/uinosoft/zenfg/tree/npm/inspector/v0.2.0/docs/releases)。
