<!-- translation: {"version":1,"source":"CHANGELOG.md","sourceHash":"a833fc7cd2a9a2d2338a310979c0e8ef8afbbfe18ad8640637535ec5a5d68a84","state":"ready"} -->

<a id="changelog"></a>

# 更新日志

<!-- generated:language:start -->
[English][documentation-en] | **简体中文**

[documentation-en]: ./CHANGELOG.md
[documentation-zh]: ./CHANGELOG.zh-CN.md
<!-- generated:language:end -->

本文记录 ZenFG 的重要变更。五个可发布包分别维护版本号，并通过组件标签标识各自的版本。

<a id="unreleased"></a>

## 未发布

<a id="inspector-and-rust-runtime-040---2026-12-19"></a>

## Inspector 与 Rust 运行时 0.4.0 - 2026-12-19

| 包 | 版本 | 发布说明 |
| --- | --- | --- |
| `@zenfg/inspector` | 0.4.0 | [依赖追踪与快照导航](docs/releases/npm-inspector-0.4.0.md) |
| `zenfg` | 0.4.0 | [可执行的复制命令](docs/releases/cargo-zenfg-0.4.0.md) |

- [Inspector](packages/inspector/GUIDE.zh-CN.md#workbench-behavior) 在加载新快照后会关闭详情面板，取消对象选择，清空 **Trace** 历史并清除 **View passes** 设置的分组筛选范围，避免因 ID 复用而选中其他对象。当前视图和显示偏好保持不变。
- [Inspector](packages/inspector/GUIDE.zh-CN.md#reading-groups) 将分组的值输入、值输出、顺序约束、声明和输出根分开显示。在 **Relations** 中展开资源可追踪相关通道，再用 **Back** 返回分组。
- [Inspector](packages/inspector/GUIDE.zh-CN.md) 新增 **Display → Ordering dependencies** 开关。顺序依赖边默认可见。隐藏后图布局保持不变，仍可在 **Trace** 中查看顺序依赖详情。
- [Inspector](packages/inspector/GUIDE.zh-CN.md) 在通道的 **Relations** 中新增 **Trace**。可以追踪资源的直接生产者和消费者，单独查看顺序依赖，并用 **Back** 返回。图视口和筛选条件保持不变。
- Rust 包 `zenfg` 新增 [`Frame::copy_commands`](crates/zenfg/docs/MIGRATION.zh-CN.md)，用于录制可执行的复制命令。使用它返回的 `CopyPassBuilder` 时，Rust 编译器会拒绝将复制命令与手动访问声明混用。现有 `Frame::copy_pass` 调用继续兼容。

两端运行时继续兼容 Snapshot 1.2。Inspector 仍使用 `@zenfg/snapshot` 0.1.3，Rust 的 `snapshot` 功能仍使用 `zenfg-snapshot` 0.1.2。已集成 `@zenfg/webgpu` 0.3.1 的项目可以单独升级 Inspector。

<a id="runtime-and-inspector-031-npm-snapshot-013-rust-snapshot-012---2026-12-14"></a>

## 运行时与 Inspector 0.3.1、npm Snapshot 0.1.3、Rust Snapshot 0.1.2 - 2026-12-14

| 包 | 版本 | 变更 |
| --- | --- | --- |
| [`@zenfg/webgpu`](packages/webgpu/docs/MIGRATION.zh-CN.md) | 0.3.1 | 读取节点开始前的值，按 mip 级别跟踪 3D 纹理深度，并冻结逻辑句柄。 |
| [`@zenfg/inspector`](packages/inspector/docs/MIGRATION.zh-CN.md) | 0.3.1 | 一次汇总嵌套调试组，按需构建路径和搜索索引。 |
| [`zenfg`](crates/zenfg/docs/MIGRATION.zh-CN.md) | 0.3.1 | 提交前检查复制命令，按所需报告级别跟踪依赖，并按 mip 级别导出 3D 复制范围。 |
| [`@zenfg/snapshot`](packages/snapshot/docs/MIGRATION.zh-CN.md) | 0.1.3 | 对照写入记录校验输出来源，区分包含 NUL 的依赖标识符。 |
| [`zenfg-snapshot`](crates/zenfg-snapshot/docs/MIGRATION.zh-CN.md) | 0.1.2 | 执行相同的输出来源校验，保留扩展中的整数，要求 `serde_json` 1.0.157 或更高版本。 |

WebGPU 和 Inspector 均精确依赖 `@zenfg/snapshot` 0.1.3。Rust 运行时精确依赖 `zenfg-snapshot` 0.1.2，该依赖仅在启用 `snapshot` 特性时生效。

线协议格式仍为 Snapshot 1.2。两端读取器现在都会拒绝将零字节写入列为输出来源的记录。若 WebGPU 0.3.0 的捕获因此触发 `invalid-root-producer`，请保留原件并用 0.3.1 重新捕获。将附加在 WebGPU 句柄上的应用数据移到 `WeakMap` 中。在可执行的 Rust 复制通道中移除多余的访问声明，以免触发 `FG1106`。

<a id="runtime-and-inspector-030-npm-snapshot-012---2026-11-27"></a>

## 运行时与 Inspector 0.3.0、npm Snapshot 0.1.2 - 2026-11-27

| 包 | 版本 |
| --- | --- |
| `@zenfg/webgpu` | 0.3.0 |
| `@zenfg/inspector` | 0.3.0 |
| `zenfg` | 0.3.0 |
| `@zenfg/snapshot` | 0.1.2 |

`@zenfg/webgpu` 和 `@zenfg/inspector` 均精确依赖 `@zenfg/snapshot` 0.1.2。`zenfg` 继续使用 `zenfg-snapshot` 0.1.1，为 `snapshot` 特性提供支持。已有捕获数据仍兼容 Snapshot 1.2。

<a id="highlights"></a>

### 变更要点

- 为 `@zenfg/webgpu` 和 `zenfg` 增加由运行时管理的显式资源池作用域和按谓词同步驱逐的能力。作用域将瞬态资源的别名复用与资源池复用隔离在各自范围内。谓词接收只读的物理规格和空闲执行次数。默认的资源池作用域、清空行为和累计计数器继续可用。导入资源仍归调用方所有。
- 改善 Inspector 的 Overview 和 Passes 视图，支持显式选择 CPU 或 GPU 计时，计时刻度和占比均以整次捕获为基准，执行顺序和分组导航也保持稳定。明确资源标识、逻辑大小及访问关系。在 Memory 视图中统一排序物理分配，可展开其包含的逻辑资源，查看已知的生命周期覆盖范围。视图更新后会恢复焦点。
- 将 Inspector 图主题的测量过程与宿主页面 CSS 隔离，使主题值的解析更加一致。
- 在所属包中提供中英文指南，并首次为 WebGPU、Inspector 和 Snapshot 提供随 npm 包分发的 Agent Skills。Skills 包含包内参考资料，支持 pnpm 发现和审批。运行时指南介绍诊断分组、重复 Bloom 阶段、原生资源所有权和图中可见的访问。Rust 使用指南随 `zenfg` 发布。
- 为 npm Snapshot 的一致性测试语料加入一个按作用域隔离别名复用的生产者用例。

<a id="component-release-notes"></a>

### 本次各包发布说明

- [@zenfg/webgpu 0.3.0](docs/releases/npm-webgpu-0.3.0.md)
- [@zenfg/inspector 0.3.0](docs/releases/npm-inspector-0.3.0.md)
- [@zenfg/snapshot 0.1.2](docs/releases/npm-snapshot-0.1.2.md)
- [zenfg 0.3.0](docs/releases/cargo-zenfg-0.3.0.md)

<a id="runtime-and-inspector-020-snapshot-packages-011---2026-10-10"></a>

## 运行时与 Inspector 0.2.0、Snapshot 包 0.1.1 - 2026-10-10

| 包 | 版本 |
| --- | --- |
| `@zenfg/webgpu` | 0.2.0 |
| `@zenfg/inspector` | 0.2.0 |
| `zenfg` | 0.2.0 |
| `@zenfg/snapshot` | 0.1.1 |
| `zenfg-snapshot` | 0.1.1 |

各包版本仍彼此独立。运行时和 Inspector 包固定依赖 Snapshot 0.1.1；可移植 Snapshot 线格式仍为 1.2。详见[迁移指南](docs/migration-0.2.0.zh-CN.md)。

<a id="compatibility"></a>

### 兼容性

- 扩展 WebGPU 现有 `FrameGraphError` 的覆盖范围，并将句柄公开的 `__brand` 字段替换为私有唯一 symbol 类型标记。更新对内置错误的精确判断，以及会构造或检查标记的集成代码。
- 保留此前被跳过的 Rust 编译报告 Serde 字段。缺少新增必需生产者信息的已持久化报告 JSON 可能需要重新生成或由应用适配；这不影响可移植 Snapshot 的兼容性。
- 原生能力、描述符和命令校验仍由浏览器 WebGPU 或 wgpu 负责。部分原生失败现在会在分配或编码阶段发生，而不是图录制阶段；宿主仍须处理错误。
- Inspector 初始时隐藏资源声明节点。设置 `showResourceDeclarations: true` 可恢复此前的初始图视图。

<a id="added-and-fixed"></a>

### 新增与修复

- 为 WebGPU 增加可选的 `render({ webgpuDescriptor })` 透传，以支持调用方所有的原生描述符字段，同时仍由图管理附件、标签和计时写入。显式 `uses`、功能检测、管线兼容性和原生对象生命周期仍由应用负责。这并非完整的 bindless 集成；扩展字段尚未在真实 GPU 上验证。
- 从 `@zenfg/webgpu/snapshot` 重新导出可移植 Snapshot 类型、规范序列化器和验证错误；允许在没有资源池计数器时导出 Snapshot。
- 增加带类型的 WebGPU CPU/GPU/both 计时结果；两个运行时都改为报告 `no-timed-nodes`，不再将无节点计时表示成可用的零耗时 GPU 测量。
- 使 Rust 通道完成和组合访问录制具备原子性，并统一解析纹理视图层。
- 回滚失败的 WebGPU 资源池获取操作。
- 为 Inspector 增加概览指标、关系聚焦、图搜索和缩放控件；提升面板可读性、详情视图的响应式布局、键盘交互和异步状态保留能力。
- 将省略的 WebGPU 清除范围归一化到逻辑缓冲区边界，使依赖报告与原生命令清除相同的字节。
- 当纹理回读占用范围包含行或层填充时，保留缓冲区中已初始化的内容。单行或单层时未使用的步幅不会让连续复制变成保留式写入；两个运行时采用相同规则。
- 保留的渲染/计算节点超过 2048 个、会导致时间戳查询超过 4096 个时，WebGPU 以 `too-many-timed-nodes` 报告 GPU 计时不可用。执行仍正常提交，`both` 模式仍保留 CPU 计时。
- 在解析发生冲突的本地资源 ID 之前，先以 `ForeignHandle` 拒绝来自其他图或录制的 Rust 访问令牌。
- 使用线性迭代遍历校验 Snapshot 分组祖先关系，同时保留问题消息、顺序和重复 ID 的首个匹配引用。以迭代方式遍历 WebGPU 节点保留关系，支持较长的依赖链。
- 在原生分配前校验与设备无关的纹理描述符结构及保留瞬态分配的用途。浏览器 WebGPU 仍使用采样数 1 和 4；Rust 保留原生 wgpu 的采样数能力。在 Snapshot 合约能够表示 `TRANSIENT_ATTACHMENT` 前，该用途明确不受支持。
- 将零尺寸缓冲区和纹理复制保留为原生空操作命令，同时从 FrameGraph 内容依赖、输出生成和访问报告中排除。
- 若纹理格式没有可用于 FrameGraph 依赖跟踪的已知复制占用范围，则在录制时拒绝非空的缓冲区-纹理复制。纹理内存大小估算仍与缓冲区复制布局元数据分开处理。
- 为 ZenFG 检出的 `@zenfg/webgpu` 验证失败提供结构化的 `FrameGraphError` 代码及阶段/位置元数据。原先精确判断 `TypeError` 或普通 `Error` 的代码应改为检查 `FrameGraphError.code`。
- 重新导出 `FrameGraphSnapshotValidationError`（来自 `@zenfg/webgpu/snapshot`），并将未知用途位报告为 Snapshot 问题。
- 导出 Snapshot 时，拒绝节点 ID、顺序或种类与保留编译序列不符的运行时 CPU 及可用 GPU 计时报告，同时保留 Snapshot 1.2 的部分覆盖合约。

<a id="per-package-notes"></a>

### 各包说明

- [@zenfg/webgpu 0.2.0](docs/releases/npm-webgpu-0.2.0.md)
- [@zenfg/inspector 0.2.0](docs/releases/npm-inspector-0.2.0.md)
- [@zenfg/snapshot 0.1.1](docs/releases/npm-snapshot-0.1.1.md)
- [zenfg 0.2.0](docs/releases/cargo-zenfg-0.2.0.md)
- [zenfg-snapshot 0.1.1](docs/releases/cargo-zenfg-snapshot-0.1.1.md)

## [0.1.0] - 2026-09-15

- 将全部五个包作为首个正式版本发布，保留 beta.4 的公开 API、运行时行为和 Snapshot 1.2 兼容性。
- 将内部精确依赖和公开安装文档更新至 0.1.0。npm 包使用 `latest` 通道；从 beta.4 升级无需迁移。


- 改进发布工具：增加只读包评估、registry 进度、Node 24 产物 Actions、去重后的 PR CI，以及不依赖版本号的黄金测试。这些工具变更不影响运行时 API。

## [0.1.0-beta.4] - 2026-09-15

本次协调发布将全部五个公开包更新为 0.1.0-beta.4。之后各包仍独立维护版本。

<a id="breaking-changes"></a>

### 破坏性变更

- TypeScript 和 Rust 将仅支持 GPU 的执行入口替换为统一的 CPU/GPU/both 计时 API。普通执行不收集计时。
- Snapshot 1.2 会写入 CPU 和 GPU 可用性记录。读取方会显式迁移已验证的 1.1 输入；规范版 1.0 仍会被拒绝。
- TypeScript Snapshot 要求显式提供帧索引；Inspector 的数据提供方计时请求须通过宿主适配器转发。
- 参见[迁移指南](docs/migration-timing-snapshot-1.2.zh-CN.md)。

<a id="added-and-fixed-1"></a>

### 新增与修复

- 为所有已执行节点类型增加 CPU 计时及同步执行总耗时；在 GPU 回读前采集 CPU/资源池信息，以保留同帧数据。
- 加强 Snapshot 对继承字段的校验，并统一 Rust/TypeScript 的标识符、数值和迁移行为。
- 改进 Inspector 的 CPU 测量、主题、搜索、导航、响应式详情视图和捕获替换失效处理；延迟加载非活动视图。
- 更新包内文档和示例。新增自动生成的文档网站、PlayCanvas GSplat 演示，以及可分享的 Canvas 全屏模式。
- 增加逐包批准的 OIDC 发布流程，并验证归档文件和隔离的 registry 消费方。

<a id="per-package-notes-1"></a>

### 各包说明

- [@zenfg/snapshot](docs/releases/npm-snapshot-0.1.0-beta.4.md)
- [zenfg-snapshot](docs/releases/cargo-zenfg-snapshot-0.1.0-beta.4.md)
- [@zenfg/webgpu](docs/releases/npm-webgpu-0.1.0-beta.4.md)
- [zenfg](docs/releases/cargo-zenfg-0.1.0-beta.4.md)
- [@zenfg/inspector](docs/releases/npm-inspector-0.1.0-beta.4.md)

## [0.1.0-beta.3] - 2026-09-07

<a id="breaking-changes-1"></a>

### 破坏性变更

- 将 Snapshot 规范线格式从 1.0 升级到 1.1。两个解码器都会拒绝规范版 1.0；仍支持 Legacy V0 和 Legacy Candidate V1。
- 原生 Snapshot 1.1 要求资源根范围经过归一化，并解析最终内容。根现在区分资源选择与副作用。
- Rust 将 `RootReport.producers` 替换为 `RootReport.resolution.producer_node_ids`，并将 `SnapshotRoot` 从结构体改为带原因标签的枚举。
- WebGPU 编译时以 FG1004 拒绝所选根中未定义或已丢弃的内容，并拒绝空资源根范围。

<a id="added-and-changed"></a>

### 新增与变更

- 为 WebGPU 增加缓冲区范围和纹理视图根选择、最终写入者与初始内容报告，以及对应的跨语言一致性覆盖。
- 将 Inspector 可视化统一为 Frame Flow，加入输出端点、范围标识和最终内容来源，并优化标签、颜色和图例。
- 新增公开 Examples、可运行的包级示例、交互式背景，以及注明来源的 TypeGPU 黏菌演示。

协调全部五个包发布为 `0.1.0-beta.3`，并固定内部精确依赖。参见 [beta.3 迁移指南](docs/migration-0.1.0-beta.3.zh-CN.md)。

## [0.1.0-beta.2] - 2026-09-02

- 使 WebGPU 纹理尺寸和复制操作输入类型与运行时现有的可迭代对象支持保持一致，包括类型化数组形式的范围和原点，并在编译与执行前物化这些输入。
- 修复 Rust/wgpu 在编译保留非连续录制分组 ID 时的 GPU 调试分组执行及计时祖先关系。
- 统一 Inspector 导出菜单，优化图缩放行为，并改进大型图或新加载图的视口取景。
- 重新组织公开文档，围绕双语项目入口、包内快速参考、统一的 Core Concepts 指南，以及明确的 API 文档、示例和未来交互式故事事实来源策略展开。

本次发布协调全部五个包至 `0.1.0-beta.2`，使包内文档和内部精确依赖保持一致。

## [0.1.0-beta.1] - 2026-09-01

Inspector 现在是尺寸随宿主调整且始终可见的工作台，并集成品牌标识、文件选择和拖放功能。预发布版中的可折叠外壳及其 `expanded`/`setExpanded()` API 已移除。

WebGPU 运行时现在会同时通过 TypeScript 类型和运行时检查强制执行同步回调。Render、compute、command、外部提交、`beforeSubmit` 和 `afterSubmit` 回调必须返回 `undefined`；类 Promise 结果会被拒绝，不会等待。`execute()` 还会在分配资源或启动 GPU 工作前拒绝无效的 `frameIndex`。

首批公开 beta 版本：

- [`@zenfg/snapshot@0.1.0-beta.1`][npm-snapshot-0.1.0-beta.1]
- [`@zenfg/webgpu@0.1.0-beta.1`][npm-webgpu-0.1.0-beta.1]
- [`@zenfg/inspector@0.1.0-beta.1`][npm-inspector-0.1.0-beta.1]
- [`zenfg-snapshot@0.1.0-beta.1`][cargo-snapshot-0.1.0-beta.1]
- [`zenfg@0.1.0-beta.1`][cargo-zenfg-0.1.0-beta.1]

此候选版本建立了独立的 TypeScript/WebGPU 和 Rust/wgpu FrameGraph 运行时、与渲染器无关的 Inspector、跨语言一致性夹具，以及手动包验证流程。

开发者和编程代理的易用性也是此候选版本的契约组成部分：

- 一份精简 Quick Reference 对照包选择、生命周期、所有权、内容语义、常见任务、TypeScript/Rust 名称及故障修复；
- 通过公开 TSDoc/rustdoc、自包含的包 README 和完整可编译示例记录受支持的工作流，无需搜索仓库；
- npm 声明映射指向包内源文件，Rust crate README 则作为经过测试的 crate 级文档；
- 发布检查验证文档、示例、包内容和链接完整性，同时不改变运行时 API 或 Snapshot 1.0 语义。

首个公开版本发布前，此候选版本还加强了 Snapshot 解码：

- TypeScript 程序化解码、校验和编码会拒绝非 JSON 运行时值，不调用 getter 或 `toJSON` 钩子，也不泄漏原生序列化错误；Legacy Candidate V1 迁移采用写时复制，不会修改调用方输入或静默丢弃无效数据；
- Snapshot 1.0 为每个扩展值规定统一的最大容器深度 64 层（对象/数组），Schema 以及 TypeScript 和 Rust 校验器均会强制执行，并使用稳定问题代码 `extension-depth-exceeded`。

各包版本与 ZenFG FrameGraph Snapshot 线格式相互独立；此候选版本的线格式为 `1.0`。

[Unreleased]: https://github.com/uinosoft/zenfg/compare/cargo/zenfg/v0.3.0...HEAD
[0.1.0]: https://github.com/uinosoft/zenfg/tree/cargo%2Fzenfg%2Fv0.1.0
[0.1.0-beta.4]: https://github.com/uinosoft/zenfg/tree/cargo%2Fzenfg%2Fv0.1.0-beta.4
[0.1.0-beta.3]: https://github.com/uinosoft/zenfg/tree/cargo%2Fzenfg%2Fv0.1.0-beta.3
[0.1.0-beta.2]: https://github.com/uinosoft/zenfg/tree/cargo%2Fzenfg%2Fv0.1.0-beta.2
[0.1.0-beta.1]: https://github.com/uinosoft/zenfg/tree/cargo%2Fzenfg%2Fv0.1.0-beta.1
[npm-snapshot-0.1.0-beta.1]: https://github.com/uinosoft/zenfg/tree/npm%2Fsnapshot%2Fv0.1.0-beta.1
[npm-webgpu-0.1.0-beta.1]: https://github.com/uinosoft/zenfg/tree/npm%2Fwebgpu%2Fv0.1.0-beta.1
[npm-inspector-0.1.0-beta.1]: https://github.com/uinosoft/zenfg/tree/npm%2Finspector%2Fv0.1.0-beta.1
[cargo-snapshot-0.1.0-beta.1]: https://github.com/uinosoft/zenfg/tree/cargo%2Fzenfg-snapshot%2Fv0.1.0-beta.1
[cargo-zenfg-0.1.0-beta.1]: https://github.com/uinosoft/zenfg/tree/cargo%2Fzenfg%2Fv0.1.0-beta.1
