# notebook 工具

这个工具用于查看笔记本、配置、根级文档和访问权限。

需要更改笔记本权限时，在思源插件设置的「权限」页操作。

相关页面：

- [权限模型](../permissions.md)
- [常见任务](../common-tasks.md)

## 常见动作

| 动作 | 必填字段 | 权限 | 说明 |
|--------|----------|------|------|
| `list` | 无 | 无 | 列出所有笔记本 |
| `get_conf` | `notebook` | 读 | 读取笔记本配置 |
| `get_permissions` | 无或 `notebook` | 无 | 查看权限 |
| `get_child_docs` | `notebook` | 读 | 获取根级子文档 |

## 安全规则

- 笔记本的增删改及权限配置在思源界面完成。

## 示例

MCP：

```json
{ "action": "list" }
```

```json
{ "action": "get_permissions", "notebook": "<id>" }
```

CLI：

```bash
siyuan notebook list
siyuan notebook get-permissions --notebook <id>
```
