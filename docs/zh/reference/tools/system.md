# system

当前系统工具包含六个 action：

| action | 用途 |
| --- | --- |
| `changelog` | 读取指定版本或某版本之后的更新记录。 |
| `get_version` | 读取内核与插件版本，并明示插件版本来自运行包还是安装清单。 |
| `get_current_time` | 读取内核时间。 |
| `bootstrap` | 刷新权限并返回实际能力面。已知任务入口时用 `brief=true` 只取版本、权限、笔记本和写安全摘要。 |
| `audit_environment` | 只读返回配置键和扩展包数量。本机排障可传 `includeWorkspacePath=true`，无法确认时返回 `null`。 |
| `validate_source_audit` | 校验冻结的外部来源审计交接包。 |

## 按任务发现工作流

首次调用 `system(action="bootstrap")` 后，根据 `workflowRoutes` 的中文任务意图选一项。读取该项的 `siyuan://playbooks/{id}` 资源。只支持工具调用的客户端可用 `system(action="bootstrap", playbook="<id>")` 读取同一份指南。指南给出首选动作、完成检查和常见误用，写入仍按用户授权和实时预检执行。

扩展包管理、集市浏览、插件存储读取、通知、同步和计划/执行/回退控制面动作均不属于当前 MCP 工具面。

## 响应字节预算

聚合工具可传 `maxBytes`（2048 至 1048576），CLI 对应 `--max-bytes`。预算计算单份响应内容的 UTF-8 字节数。超额时用 `truncated` 和 `responseBudget` 标记，保留关键写入回执与凭据。读取时可缩小原查询的窗口。写入结果按回执核对，避免为取回省略正文而重发写入。

### 按任务精简启动

`system(action="bootstrap", brief=true, task="milestone-compile")` 返回实时权限、版本、写安全摘要及该任务的操作指引。主会话确认连接一致后可将交接传给子代理；需要详情时再读取对应指南。
