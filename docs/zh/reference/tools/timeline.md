# timeline

`timeline` 用于列出或创建命名快照节点，并将文档与指定节点或近期原生历史检查点比较。

| action | 必填字段 | 说明 |
| --- | --- | --- |
| `list_nodes` | 文档范围需 `documentId` | 默认返回本篇索引（`coverage=document_index`）。用 `reconcileTags=true` 补查遗漏或迁移过的仓库标签，超时仍返回本篇索引并标明 `reconciliation=timed_out`。全局和 `all` 范围扫描仓库标签。 |
| `create_node` | `name`, `scope` | 文档范围传入 `documentId` 或最多 20 个 `documentIds`。 |
| `compare_node` | `documentId`, `tag` | 只读比较标签文档和当前正文（思源 3.8.6 起支持文件清单），返回分页块级差异。 |
| `compare_recent` | `documentId` | 读取最近一个内容不同的原生历史检查点。 |

多篇文档可共用一次全局仓库快照，各有独立标签。创建前检查每篇文档的写权限，已有同进程写队列按顺序执行。仓库快照和标签写入的单请求时限为 30 秒。文档节点直接回读文档的时间线属性。若返回 `partialFailure`，按返回的标签与快照 ID 核对已完成项。使用相同 `requestId` 可取回原结果。

`timeline_app` 打开唯一内联 App，模型隐藏 action 仅包含列出、创建和比较。MCP、CLI 与 MCP App 均不再暴露节点删除、文档回退或块回退；旧版恢复能力只作为本地插件界面的独立事项处理。
