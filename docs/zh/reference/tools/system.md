# system

当前系统工具包含六个 action：

| action | 用途 |
| --- | --- |
| `changelog` | 读取指定版本或某版本之后的更新记录。 |
| `get_version` | 读取思源内核版本。 |
| `get_current_time` | 读取内核时间。 |
| `bootstrap` | 刷新权限并返回实际能力面。 |
| `audit_environment` | 只读返回浅层配置键和扩展包数量。 |
| `validate_source_audit` | 校验冻结的外部来源审计交接包。 |

## 按任务发现工作流

首次调用 `system(action="bootstrap")` 后，根据 `workflowRoutes` 的中文任务意图选一项。读取该项的 `siyuan://playbooks/{id}` 资源。只支持工具调用的客户端可用 `system(action="bootstrap", playbook="<id>")` 读取同一份指南。指南给出首选动作、完成检查和常见误用，写入仍按用户授权和实时预检执行。

扩展包管理、集市浏览、插件存储读取、通知、同步、工作区路径披露和计划/执行/回退控制面动作均不属于当前 MCP 工具面。
