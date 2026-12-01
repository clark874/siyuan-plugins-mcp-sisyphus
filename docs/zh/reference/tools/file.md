# file

当前 `file` 工具只承担项目源网关职责，不提供上传、导出、提取、OCR、资产或模板管理。

| action | 用途 |
| --- | --- |
| `register_project_source` | 将稳定项目身份绑定到白名单内的真实项目目录，默认同时生成首次清单。 |
| `identify_project` | 用调用方给出的工作目录匹配已登记项目，不返回本机路径。 |
| `scan_project_manifest` | 生成受限 A/B/C 清单，不返回源文件内容。 |
| `resolve_project_source` | 解析一个已入清单的相对路径；受本机白名单和清单边界约束。 |
| `read_project_source` | 从当前清单受控读取已脱敏的安全 UTF-8 文本。 |
| `list_project_sources` | 列出可移植身份和绑定状态，默认不暴露根目录。 |

读取前须有可用的主机绑定和清单。二进制、敏感、超限、未入清单、绑定陈旧或逃逸根目录的路径均封闭失败。清单收录或读取成功不等于来源主张已经核验。

### 刷新项目源清单

宿主编号首次沿用现有编号，保存在本机用户目录。随后改设备名称、重连或重启均继续使用同一编号。配置 `SIYUAN_MCP_HOST_ID` 的环境继续优先使用该值。

扫描预检回显宿主编号、工作树 Git 修订与现有清单修订。常规扫描只接受同一修订或可证实的后继提交。确需切换到另一段历史，先核对并重新登记工作树，再重新预检。扫描期间如发现该项目登记或 Git HEAD 变化，停止写入。

### 本机项目根目录白名单

在运行 MCP 网关的思源桌面端，打开 Sisyphus「安全与显示」，填写并保存允许访问的绝对目录。每行一个。默认留空，已有绑定也必须位于有效白名单内。白名单保存在本机用户目录，修改后下次调用生效。响应只公布是否已配置。

登记和刷新清单使用同一套严格预检协议。先传 `validateOnly=true`，再原样提交参数、`issuedRequestId` 对应的 `requestId` 和 `stateHash` 对应的 `expectedStateHash`。默认一次登记即生成首次清单。只有显式 `scanImmediately=false` 才延后扫描。白名单外返回权限错误，细分原因为 `access_denied`。`system.bootstrap` 与 `system.audit_environment` 在 `executionPolicy` 中报告当前策略。
