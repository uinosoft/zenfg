<!-- translation: {"version":1,"source":"crates/zenfg-snapshot/docs/MIGRATION.md","sourceHash":"601af3c929dbbea8eeae74ae72357a217608b7a979c29cf0a7a7cbe0cbb26f87","state":"ready"} -->

<!-- generated:language:start -->
[English][documentation-en] | **简体中文**

[documentation-en]: ./MIGRATION.md
[documentation-zh]: ./MIGRATION.zh-CN.md
<!-- generated:language:end -->

<a id="zenfg-snapshot-upgrade-notes"></a>

# zenfg-snapshot 升级说明

各包 API 版本与 Snapshot 线协议版本相互独立。下文所述历史变更适用于列出的版本，不代表所有当前集成方式。

<a id="output-validation-in-zenfg-snapshot-012"></a>

## zenfg-snapshot 0.1.2 的输出校验

读取器会对照输出范围检查记录的写入操作。若声明的输出来源不可能提供相应的值，就会报告 `invalid-root-producer`。例如，WebGPU 0.3.0 可能将清零 0 字节的操作列为输出来源。请保留受影响的文件，并尽可能用 WebGPU 0.3.1 重新捕获。线协议格式仍为 Snapshot 1.2。

如果直接锁定了 `zenfg-snapshot` 的版本，请使用 0.1.2，以便与启用 `snapshot` 特性的 `zenfg` 0.3.1 配套使用。`serde_json` 最低版本为 1.0.157。Rust 编解码器会保留扩展中的整数值，不再经由浮点数转换。其他读取器的数值范围需要单独确认。

<a id="snapshot-12-and-package-011"></a>

## Snapshot 1.2 与包版本 0.1.1

Snapshot 1.2 仍是规范格式。包版本 0.1.1 修正了祖先关系校验，不会改变有效捕获数据或编解码器 API。受支持的 1.1 输入会在迁移前先校验；CPU 计时会变为 not-collected。Legacy V0 和 Candidate V1 仍可读取。规范版 1.0 和未知版本仍会被拒绝。单独进行校验或序列化不会触发迁移。保留来源信息和扩展字段；不要通过改版本号来伪造缺失的捕获事实。

<a id="release-history"></a>

## 发布历史

各包版本和历史验收依据见[组件发布说明](https://github.com/uinosoft/zenfg/tree/cargo/zenfg-snapshot/v0.1.1/docs/releases)。
