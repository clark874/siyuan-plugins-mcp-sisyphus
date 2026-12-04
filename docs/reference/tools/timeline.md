# timeline

Use `timeline` to list or create named snapshot nodes and compare one document with a tagged or recent native history checkpoint.

| Action | Required fields | Notes |
| --- | --- | --- |
| `list_nodes` | 文档范围需 `documentId` | 默认回读本篇登记索引，返回 `coverage=document_index`。用 `reconcileTags=true` 补查仓库标签。超时返回本篇索引并标明 `reconciliation=timed_out`。全局和 `all` 范围继续扫描仓库标签。 |
| `create_node` | `name`, `scope` | 文档范围传入 `documentId` 或最多 20 个 `documentIds`。 |
| `compare_node` | `documentId`, `tag` | 只读比较标签文档和当前正文（思源 3.8.6 起支持文件清单），返回分页块级差异。 |
| `compare_recent` | `documentId` | Reads the newest different native history checkpoint. |

多篇文档可共享一次全局仓库快照，各有独立标签。创建前检查写权限，文档节点直接回读对应属性。仓库快照和标签写入的单请求时限为 30 秒。若返回 `partialFailure`，按标签与快照 ID 核对已完成项，再决定后续操作。

`timeline_app` opens one inline App with model-hidden list, create, and compare actions. Deletion and document/block rollback are intentionally absent from the MCP, CLI, and MCP App surfaces. Legacy recovery remains a separate local plugin-interface concern.
