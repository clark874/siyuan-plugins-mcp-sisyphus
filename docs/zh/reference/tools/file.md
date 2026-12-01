# file

当前 `file` 工具只承担项目源网关职责，不提供上传、导出、提取、OCR、资产或模板管理。

| action | 用途 |
| --- | --- |
| `register_project_source` | 将稳定项目身份绑定到符合内置路径规则的真实项目目录，默认同时生成首次清单。 |
| `identify_project` | 用调用方给出的工作目录匹配已登记项目，不返回本机路径。 |
| `scan_project_manifest` | 生成受限 A/B/C 清单，不返回源文件内容。 |
| `resolve_project_source` | 解析一个已入清单的相对路径；受内置路径规则和清单边界约束。 |
| `read_project_source` | 从当前清单受控读取已脱敏的安全 UTF-8 文本。 |
| `list_project_sources` | 列出可移植身份和绑定状态，默认不暴露根目录。 |

读取前须有可用的主机绑定和清单。二进制、敏感、超限、未入清单、绑定陈旧或逃逸根目录的路径均封闭失败。清单收录或读取成功不等于来源主张已经核验。

### 刷新项目源清单

宿主编号首次沿用现有编号，保存在本机用户目录。随后改设备名称、重连或重启均继续使用同一编号。配置 `SIYUAN_MCP_HOST_ID` 的环境继续优先使用该值。

扫描预检回显宿主编号、工作树 Git 修订与现有清单修订。常规扫描只接受同一修订或可证实的后继提交。确需切换到另一段历史，先核对并重新登记工作树，再重新预检。扫描期间如发现该项目登记或 Git HEAD 变化，停止写入。

### 本机项目源路径规则

项目源可直接使用真实的本机项目目录，无需维护目录设置。内置规则挡住整盘根、主目录根、系统和凭证目录、思源工作区。扫描跳过常见凭证文件与目录，且不跟随目录软链接。MCP HTTP 仅监听回环地址。

登记和刷新清单沿用严格预检。先传 `validateOnly=true`，再原样提交参数、`requestId` 和 `expectedStateHash`。登记默认随即生成首次清单，可显式用 `scanImmediately=false` 延后。受保护路径返回 `permission_denied`，细分为 `access_denied`。策略通过 `system.bootstrap` 或 `system.audit_environment` 查询。
