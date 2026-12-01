---
name: siyuan-mcp-project-source
description: 思源项目源 MCP 工作流。用于登记本机项目、生成受限清单、识别项目并受控读取安全 UTF-8 文本。
compatibility: "优先使用已连接的 SiYuan Sisyphus MCP；无 MCP 时按随包 CLI 后备规程使用已有本机入口。技能安装与 MCP 连接配置分别回验。"
---

# Read Registered SiYuan Project Sources with MCP

项目笔记需要引用工作目录中的真实文件时，使用该项目的真实本机根目录。一次严格预检和提交即可登记稳定项目身份、绑定当前主机并生成首次清单。后续文件或修订变化时再刷新清单：

```text
file(action="register_project_source", projectId="water-paper", workspaceRoot="/absolute/path/to/project", sourceKind="git", coverage="tracked", hubBlockId="<project-hub-block-id>", coreFiles=[{"relativePath":"README.md","role":"source"},{"relativePath":"manuscript/main.docx","role":"manuscript"}])
```
```text
file(action="scan_project_manifest", projectId="water-paper", maxEntries=20000)
```
```text
file(action="list_project_sources", page=1, pageSize=20)
```
```text
file(action="read_project_source", projectId="water-paper", relativePath="README.md", offset=0, limit=8000)
```
```text
file(action="resolve_project_source", projectId="water-paper", relativePath="manuscript/main.docx")
```

`projectId`、思源项目中枢块 ID 与清单块 ID 属于可移植身份；`workspaceRoot` 只属于当前主机绑定。不得把本机绝对路径写成跨主机的项目身份。A 层核心文件必须由用户或项目契约显式指定；B 层只记录普通文件元数据；C 层记录排除项。扫描不返回文件内容，也不把目录加入 Agent 工作区。

`register_project_source` 与 `scan_project_manifest` 会更新插件私有登记表，必须提交严格预检凭据。内置规则拒绝系统根目录、凭证目录及思源工作区，并在扫描时跳过常见敏感文件。默认随登记生成首次清单，扫描受条目数、单文件和总哈希字节预算限制。`read_project_source` 是只读动作，只允许读取当前清单中已列出、绑定可用且未逃逸根目录的安全 UTF-8 文本；单文件上限 1 MiB，每次最多返回 20,000 字符，分页在脱敏后进行，响应分别报告 `listed`、`readable`、`contentRead` 与 `revisionVerified`。二进制、敏感、超限、未列入清单或绑定陈旧的文件不返回内容。`resolve_project_source` 受内置路径规则与清单限制。只在客户端确需本机地址时解析，取正文时优先使用受控读取。不得把解析成功、清单收录或文件可读报告为内容已经核验。
