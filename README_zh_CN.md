# SiYuan Sisyphus MCP & CLI

0.14.1 修复安装目录空窗与检索计数、分页标志；安装采用一次系统目录交换，旧版完整保留，环境不支持则停止。0.14.0 增加关键词与向量混合召回、候选相邻上下文、可选 Jev 文本精排，以及块内和单文档跨行搜索；保留精确名称直达、引用折叠、权限与写入保护。

项目原生思维导图：思源 3.8.6 及以上可调用 `project.sync_mindmap`，首次严格预检并生成后，经 Sisyphus 提交项目事件、正文或状态属性时自动增量同步。保留存续块 ID 和显示配置；人工改写管理节点或结构时停止并报告待同步。具体边界与用法见 [升级方案](https://github.com/clark874/siyuan-plugins-mcp-sisyphus/blob/main/docs/plans/2026-09-30-v0.11.0-project-mindmap.md)。

> **LLM Wiki 分支：** `v0.19.0` 通过统一 `siyuan` 入口增量整合项目知识，续接中断批次，发现项目知识 AV，并从原子双向追查证据关系。保留文献三端入库、翻译和双屏对照。推荐思源 `v3.8.10`。

<p align="left">
  <a href="https://www.npmjs.com/package/siyuan-sisyphus">
    <img src="https://img.shields.io/npm/v/siyuan-sisyphus?style=flat-square&color=%23cb3837" alt="npm version">
  </a>
  <a href="https://github.com/yangtaihong59/siyuan-plugins-mcp-sisyphus/blob/main/LICENSE">
    <img src="https://img.shields.io/github/license/yangtaihong59/siyuan-plugins-mcp-sisyphus?style=flat-square&color=%23007ec6" alt="license">
  </a>
  <a href="https://yangtaihong59.github.io/siyuan-plugins-mcp-sisyphus/">
    <img src="https://img.shields.io/badge/docs-VitePress-646cff?style=flat-square&logo=vitepress" alt="Documentation">
  </a>
  <a href="https://github.com/yangtaihong59/siyuan-plugins-mcp-sisyphus/releases">
    <img src="https://img.shields.io/github/v/release/yangtaihong59/siyuan-plugins-mcp-sisyphus?style=flat-square&color=%23007ec6" alt="GitHub release">
  </a>
</p>

<p align="left">
  <a href="https://github.com/yangtaihong59/siyuan-plugins-mcp-sisyphus/blob/main/README.md">English</a> |
  <a href="https://github.com/yangtaihong59/siyuan-plugins-mcp-sisyphus/blob/main/README_zh_CN.md">中文</a> |
  <a href="https://yangtaihong59.github.io/siyuan-plugins-mcp-sisyphus/">Documentation</a>
</p>

> 连接外部 AI Agent、Sisyphus 原有工具与思源官方 MCP 插件生态。

> **开发树工具面：** 原文可按项目、题名、DOI 和指纹定位。接入包支持本机跨目录配对、HTML 文献表格转换和 PDF 回页。详见 [原文库使用说明](agent-kit/原文库.md)。CLI `v0.10.1` 要求 Node.js 20+。

思源文献库支持独立的只读证据查询。部署目录和查读方法见[文献库使用说明](docs/zh/reference/tools/literature.md)。

## 项目方向调整

SiYuan Sisyphus 最初诞生于一个朴素的愿望：让思源笔记能够连接外部 AI Agent，补强当时思源在 AI 工具接入方面的能力。

如今，思源已经推出官方 MCP，Sisyphus 在连接思源与外部 AI Agent 方面的阶段性使命也已告一段落。在官方 MCP 生态仍处于起步阶段的当下，Sisyphus 的重心将逐步转向：持续打磨 AI 与思源之间的连接体验，探索更加自然、高效、可靠的 AI 辅助工作流。

目前，Sisyphus 在延续原有能力与工作流的同时，已经接入思源官方 MCP 生态，能够调用和管理其他插件注册的 Tool，让不同插件提供的能力可以被 AI 统一发现、灵活组合并协同使用。

当前维护的 LLM Wiki 分支采用主动收敛后的工具面：

- 14 个 Sisyphus 聚合工具和 127 个 action 覆盖当前文本知识与只读论文源工作流；
- Sisyphus 已接入思源官方 MCP 端点，会发现并加载其他插件注册的 Tool；
- 思源官方原生 MCP Tool 也可以选择接入，但由于权限边界不同，默认关闭；
- 权限管理、文档时间线、多种连接方式等增强能力继续维护。

![SiYuan Sisyphus 架构图](./assets/architecture_zh_CN.svg)

> 架构概览：外部 AI Agent 连接 Sisyphus；聚合工具通过 `/api/*` 访问思源工作空间，`extension` 则通过官方 `/mcp` 端点桥接其他插件注册的 Tool。思源原生 MCP Tool 为可选能力，默认关闭。

架构边界保持明确：Sisyphus 自带的 `fs`、时间线、权限管理、CLI、文档工具及其他聚合能力始终只调用思源 `/api/*`，不依赖官方 MCP。`/mcp` 只属于 `extension`，用于发现和转发其他插件注册的 Tool，以及用户主动开启的思源原生 Tool。

## 一次连接，两套兼容工具生态

> **外部客户端只连接一台 MCP：**`http://127.0.0.1:36806/mcp`。`http://127.0.0.1:6806/mcp` 随思源内核提供，是 Sisyphus `extension` 的内部扩展总线，不需要另装插件，也不要并列注册给外部 Agent。

| 工具来源 | 默认状态 | 适合场景 | 兼容与安全边界 |
|---|---|---|---|
| **Sisyphus 聚合工具** | 开启 | 稳定的阅读、搜索、编辑、数据库、权限和自动化工作流 | 保持原有 action 与参数约定，经过 Sisyphus 权限和危险操作控制 |
| **官方插件 MCP Tool** | 开启 | 使用其他思源插件通过官方 MCP 注册的新能力 | 由 `extension` 动态发现，官方工具名直接成为 action |
| **思源原生 MCP Tool** | 关闭 | 本机可信环境中的官方能力测试与对比 | 直接使用管理员会话或 API Token，不经过 Sisyphus 笔记本权限和严格写入保护 |

对已有用户来说，不需要把原来的 Sisyphus 调用改写成官方 Tool。原有工具继续可用；官方插件工具是在同一连接上增加的新生态入口。

对插件开发者来说，只要 Tool 已注册到思源官方 MCP，Sisyphus 就可以通过官方注册表发现它，无需再为 Sisyphus 单独实现一份适配。

## 这是什么

SiYuan Sisyphus 让外部 AI Agent 连接思源，并安全地阅读、搜索、编辑和整理工作空间。

它同时提供两种入口：

- **MCP 插件**：把思源连接到 Claude Desktop、Claude Code、Codex、Cursor、Cherry Studio、Cline 等支持 MCP 的客户端，并桥接官方 MCP 插件生态。
- **CLI `siyuan-sisyphus`**：让 Agent、终端和脚本用短命令直接操作思源，适合单次任务和自动化。

两种入口共享同一套底层思源操作能力。Sisyphus 自有工具共享同一套权限模型；通过 `extension` 转发的官方工具遵循其自身权限语义。

## 快速开始

1. 从思源集市安装插件，或按照开发文档从源码构建。
2. 打开 `插件 -> SiYuan Sisyphus MCP & CLI -> 设置`。
3. 在连接配置页选择 MCP 或 CLI。
4. 复制自动生成的客户端配置，或用 `siyuan-sisyphus init` 初始化 CLI。
5. 先执行列出笔记本、读取思源版本等只读任务验证连接。
6. 如需使用其他插件注册的官方 MCP Tool，在工具设置中展开“扩展工具”查看发现状态。

```bash
npm i -g siyuan-sisyphus
siyuan-sisyphus init
sisyphus notebook list
```

完整安装和连接步骤请查看[快速开始文档](./docs/zh/getting-started/index.md)。

## 核心能力

- **官方 MCP 插件生态接入**：发现其他插件通过思源官方 MCP 注册的 Tool，并在外部 Agent 连接中同步暴露。
- **聚焦文本知识工作流**：只暴露当前私有文本笔记治理与项目源映射确需的 action。
- **AI 友好的笔记访问方式**：`fs` 支持 `/笔记本/项目/文档` 这类人类可读路径，让 AI 不必理解块 ID 和文档树细节。
- **MCP 与 CLI 双入口**：MCP 适合多步 Agent 工作流，CLI 适合脚本、自动化和小型单次任务。
- **笔记本级安全边界**：每个笔记本可独立设置 `none`、`r`、`rw`、`rwd` 权限。
- **低上下文工具设计**：把 127 个 action 收敛为 14 个聚合工具。`system.bootstrap` 给出查先例、阶段知识化、库体检等七条任务路由，命中场景时只读取对应指南。
- **Agent 会话溯源**：记录项目知识化的来源会话与编译会话，汇总跨 Agent 会话历史，并按已验证能力返回原生链接或恢复命令；会话标识只保存在块属性中。
- **面向 Agent 的场景 Skill**：内置浏览、编辑、搜索、知识摄取、知识原子治理、数据库、项目源文本、标签、文档时间线、系统安全和思源排版指南。
- **MCP App 交互界面**：只保留文档时间线 App，用于列出、创建和比较快照。
- **类 Git 文档时间线**：为单篇文档创建命名时间线节点并比较历史快照，不向 MCP 客户端暴露删除与回退。
- **实用连接配置**：设置页提供常见 AI 客户端、本地、远程和 Docker 场景的连接片段。

## MCP Apps：把工具工作流直接放进对话

能够协商 `io.modelcontextprotocol/ui` 的客户端可以打开一个专注的时间线 App。

| App | 专用启动 Tool | 在 App 中可以做什么 |
|-----|---------------|---------------------|
| 文档时间线 | `timeline_app` | 浏览和创建命名节点，对比历史快照与当前文档，并查看紧凑的块级 Diff。传入 `documentId` 才会打开目标文档的时间线；省略时进入仅全局视图。 |

该 App 采用分离的交互模型：

- **一个启动器只打开一次 App**：只有 `timeline_app` 携带 UI 资源；普通 `timeline` 调用不会重复生成 App 面板。
- **聚焦读取与比较**：App action 仅含列出、创建和比较，不含删除与回退。
- **人工操作权限独立管理**：App action 通过 `visibility: ["app"]` 对模型隐藏，并可在“设置 → MCP → App 软件”中逐项启用。
- **平滑兼容旧客户端**：未声明 MCP Apps 支持的客户端不会收到启动器和 App-only action；原有聚合工具响应、`structuredContent` 与独立 CLI 行为保持不变。

进一步了解可阅读[时间线说明](./docs/zh/reference/tools/timeline.md)。

## 官方 MCP 生态接入

在思源 3.7.0+ 中，`extension` 会读取官方 `/mcp` 注册表，并把允许暴露的官方 Tool 转换为动态 action：

```json
{
  "action": "plugin__example__search",
  "arguments": {
    "action": "query",
    "keyword": "MCP"
  }
}
```

下游 Tool 的参数全部放在 `arguments` 中，因此即使它也使用 `action` 字段，也不会与 Sisyphus 的外层路由冲突。

工具设置页可以查看插件/原生 Tool 数量、当前暴露数量、Schema 体积、来源和风险提示，也可以单独关闭不希望暴露的 Tool。

连接采用版本检测和惰性发现：Sisyphus 先通过 `/api/system/version` 获取思源版本；低于 3.7.0 时不会请求 `/mcp`。只有启用 `extension` 或在设置页查看、刷新扩展工具时才会连接官方端点。外层 MCP Server 的首次工具列表不会等待发现完成；成功后会缓存结果并通知客户端更新工具列表，后续 `tools/list` 不会强制刷新。

如果 `/mcp` 不可用，Sisyphus 只隐藏动态扩展 action，不影响其余聚合工具，也不会阻塞外层 MCP Server 启动。官方 MCP 集成不会提高整个插件的安装门槛，`minAppVersion` 继续保持 2.9.0。

> **安全提示：**官方插件 Tool 以及可选的思源原生 Tool 不经过 Sisyphus 自有工具的笔记本权限和 action 级危险操作控制。尤其是原生 Tool，应只在本机或完全可信的客户端中启用。

详细调用方式请看 [`extension` 工具文档](./docs/zh/reference/tools/extension.md)。

## 最近更新时间轴

“最近更新”是独立于文件树和命名文档时间线的只读视图。它通过思源 SQL 接口分页读取文档根块，并按实际更新时间降序排列；修改深层子文档后，该文档本身会立即进入前列，无需人为改写各级父文档的更新时间。

- 在左侧栏使用独立时钟图标打开，不占用文档时间线入口；
- 支持按年、月、日切换时间轴粒度，逐页加载更早文档；每个分组可稳定展开或折叠；
- 每篇文档以独立卡片显示标题、父级路径、实际修改时间及懒加载的更新分类；
- 只有确有正文变化时才显示变更块与增删行；可确认的标题变化、现有检查点相同、无历史和历史不足均使用独立状态，避免以 `+0/-0` 冒充正文差异；
- 点击条目同时打开文档和右侧 Diff；也可在空白 Diff 面板或文档树右键菜单直接比较任意当前文档；
- Diff 显示修改、新增、删除状态、章节标题路径、修改前后内容与增删行数；状态标签使用独立行，窄窗口自动改为纵向布局；近期差异模式保持只读，不显示回滚入口；
- 修改、重命名、移动、新建和删除文档后，在面板可见时自动刷新；
- 思源历史接口不返回文档修改前的原始目录，历史归档路径不能作为旧目录证据；因此目录或属性更新只能诚实标为“检查点相同/历史不足”，不能虚构精确前后值；
- 该视图不等同于“按子树最近更新时间重排文件树”：它提供全局近期工作入口，但不会改变文件树结构或排序语义。

可在插件设置的“调试与运行时”区域独立启用或关闭该侧边栏。完整设计与边界见[最近历史差异设计](docs/plans/2026-08-11-recent-history-diff-workflow-design.md)。

## 类 Git 文档时间线

<p align="center">
  <img src="docs/archive/timeline-split.svg" alt="独立的文档快照与 Diff 面板" width="900">
</p>
<p align="center"><em>左侧文档快照负责节点管理，右侧文档 Diff 按需完成对比与回退。</em></p>

文档时间线给普通思源文档补上一层类似源码版本管理的安全网：

- 创建仅属于当前文档的节点，或创建所有文档可见的全局节点；
- 左侧“文档快照”采用类似 VSCode Source Control 的紧凑折叠分区，默认展开；
- 点击快照节点后自动打开右侧“文档 Diff”，创建节点则只刷新并高亮，不打断当前 Diff；
- 通过圆点颜色和“文档 / 全局”徽标识别节点作用域，并按时间混合排列；
- 可删除文档或全局节点：删除只移除用于保护节点的 tag，底层快照仍保留；
- 对比历史快照与当前文档；
- 在统一 diff 和并排 diff 之间切换；
- 使用变更缩略导航，并折叠未变化块；
- 在“旧版全局节点”档案中保留旧时间线，可将同一旧节点关联到多个文档，或安全转换为新的全局节点；
- 回退整篇文档，或单独恢复部分已解析块。

快照页只读取 attrs 与 tag 元数据；仅在选择节点后，Diff 页才创建一次当前状态快照并计算该节点差异。底层仍基于思源全数据空间快照：文档节点归属记录在文档属性中，全局节点由 tag 恢复。它不是完整 Git 替代品，也不是完整源码管理工作流。

MCP 客户端和独立 CLI 可通过 [`timeline` 聚合工具](./docs/zh/reference/tools/timeline.md) 使用同一工作流。AI 直接调用的节点删除与两种回退 action 均为高危操作并默认关闭；MCP App 的人工写操作使用独立权限，可允许用户点击回退而不向 AI 开放回退 Tool。

## MCP 与 CLI 双入口

当 AI 客户端需要自动发现工具、组合多步操作并验证结果时，使用 **MCP**。它适合搜索、阅读、修改、检查数据库以及调用官方插件 Tool 等 Agent 工作流。

当一个终端命令就够时，使用 **CLI**。它不会把长工具 Schema 塞进模型上下文，更适合脚本、自动化和小型单次任务。

MCP 和 CLI 共用 Sisyphus 核心调用路径，避免同一能力在两套入口中产生不同语义。

### MCP 2026-07-28 兼容

服务端已迁移到 MCP TypeScript SDK v2。`stdio` 会自动服务新旧两代协议；HTTP 使用 SDK 标准分类器分流：MCP 2026-07-28 请求采用无会话、逐请求元数据模型，2025 代客户端继续使用原有隔离的 `mcp-session-id` 会话。内置的思源官方 MCP 桥接会自动协商双方支持的最新版本，并在必要时回退到旧协议。

两种协议使用同一套执行策略。受保护的破坏性写入须先通过严格预检，服务端建立恢复点后才执行。项目源直接使用真实本机目录，内置规则阻止扫描系统根、凭证目录和思源工作区数据。MCP HTTP 仅监听本机回环地址。浏览器请求会校验 Origin；额外允许的来源主机可通过 `SIYUAN_MCP_ALLOWED_ORIGINS` 配置。

## 面向 Agent 的场景 Skill

新 Agent 连接后首先调用 `system(action="bootstrap")`。该动作会刷新笔记本权限，返回当前工具配置和可执行的后续调用；其中 `operation.readOnly=true` 只表示本动作不写入，不表示整个连接只读。

MCP Server 内置了浏览、编辑、搜索、外部来源摄取、研究项目全量包编译、知识原子治理、跨项目方法复用闭合、数据库、项目源文本、标签、文档时间线、系统安全和思源排版等场景指南。普通 MCP 客户端无需安装任何 Skill：先读取 `siyuan://skills/index`，再加载匹配的 `siyuan://skills/{name}` 资源即可。网页来源使用 `siyuan-mcp-knowledge-ingest`；本地项目全量包与项目内语义边使用 `siyuan-mcp-project-knowledge-compile`；原子和锚点治理使用 `siyuan-mcp-knowledge-governance`；项目到公共方法原子的真实复用使用 `siyuan-mcp-cross-project-relation-closure`。对应的 MCP Prompts 是由用户显式调用的工作流入口，不会自动生效。

支持安装 `SKILL.md` 包的 Agent 可以把同一套指南安装到本地：

```bash
siyuan-sisyphus skill install --bundle mcp # MCP 调用约定
siyuan-sisyphus skill install --bundle all # 同时安装 MCP 与 CLI 两套
npx -y skills add https://github.com/clark874/siyuan-plugins-mcp-sisyphus/tree/main/skills/siyuan-mcp --skill '*' -g -a codex -y
```

`npx skills add` 只安装经过筛选的 14 个 MCP Skill，不会注册 `http://127.0.0.1:36806/mcp`、配置 Bearer token 或安装思源插件。为保持兼容，不带 `--bundle` 的 `siyuan-sisyphus skill install` 仍默认安装 CLI Skill。Skill 负责工作流与安全决策；当前参数的真相源仍是 `siyuan://help/action/{tool}/{action}`（或对应的 `action="help"` 响应）。

草案 SEP-2640 Skills-over-MCP 在 HTTP 与 stdio 传输中均默认开启，并会发布全部内置工作流 Skill。插件内置 HTTP 服务可在“连接配置 → HTTP/HTTPS 连接 → Skills over MCP”中开关，保存后会重启服务。独立启动服务端时可通过 `SIYUAN_MCP_SKILLS_EXTENSION=false` 显式关闭。启用后服务端声明 `io.modelcontextprotocol/skills`，实现 `skills/list`、`skills/get`，并提供带 SHA-256 完整性清单的 `skill://.../SKILL.md` 资源。由于 SEP-2640 仍是草案，既有 `siyuan://skills/*` Resource 与 Prompt 继续作为稳定回退。

仓库还提供独立的 Codex Agent Plugin 包装：[`agent-plugin/siyuan-sisyphus`](./agent-plugin/siyuan-sisyphus)。它连接默认本机 HTTP 端点并打包同一组 5 个入口 Skill；若端点启用了 Bearer Token，请在客户端侧单独配置认证。

Kimi Code、ZCode 等本地客户端可从 [`agent-kit/START-HERE.md`](./agent-kit/START-HERE.md) 开始：其中包含机器可读交付契约、无密钥 MCP 配置模板、标准 `SKILL.md`、Kimi 插件清单和本地安装器。凭据只从本地环境变量或客户端既有安全配置读取，不能写入 Skill、网址或模型上下文。网页聊天或不允许修改本机配置的 Agent 不能仅凭链接完成安装。

## 安全边界

Sisyphus 自有工具的默认设计是让用户明确控制 AI 的操作范围：

- 每个笔记本都可以设为只读、可写、可删除，或完全隐藏；
- 删除、移动、替换、项目源登记和本机路径披露等危险动作会被单独处理；
- MCP 与 CLI 共用核心行为，切换入口不会产生第二套权限模型；
- 远程和 Docker 场景通过思源 HTTP API 操作，不假设可以直接读写本地工作空间文件。

官方 MCP 桥接属于另一条工具来源。转发调用使用当前思源管理员会话或 API Token 的权限，不会自动继承上述笔记本权限和危险 action 控制。启用或调用前，请确认外部 Agent、网络环境和下游 Tool 都值得信任。

## 未来方向与欢迎反馈

接下来项目将重点改善外部 Agent 连接思源时的完整体验，包括：

- 常见 Agent 的连接配置与兼容性；
- HTTP、stdio、本地、远程和 Docker 场景；
- 官方 MCP Tool 的发现、同步、筛选与 Schema 体积；
- 更清晰的调用状态、错误信息和断线恢复；
- 更适合真实任务的 Skill、帮助和渐进式披露；
- 不同 Agent 产品中的实际调用验证与体验对比。

欢迎通过 [GitHub Issues](https://github.com/yangtaihong59/siyuan-plugins-mcp-sisyphus/issues) 提交 bug、使用体验和修改建议。请不要包含 API Token、密钥、私密笔记内容或敏感本地路径。

## 继续阅读

- [快速开始](./docs/zh/getting-started/index.md)
- [常见任务](./docs/zh/reference/common-tasks.md)
- [工具参考](./docs/zh/reference/index.md)
- [权限模型](./docs/zh/reference/permissions.md)
- [开发文档](./docs/zh/development/index.md)
- [English README](./README.md)

## 赞赏支持

如果你觉得这个项目对你有帮助，欢迎赞赏支持！
给孩子买点 token 吧！

### 赞助致谢

感谢 **undefined**、**Fngd Z**、**ou**、**米建**、**锋🌀☁️** 、**wooh**和其他好心人对本项目的赞助支持。

<p align="left">
  <img src="docs/archive/thank.jpeg" alt="赞赏码" width="200">
</p>

## 许可证

MIT


### 思源 3.8.9 接入

- 文档标题段：`document({action:"lookup", notebook:"...", segments:["A/B"]})` 将 A/B 视为一个标题；`segments:["A","B"]` 才表示两级。返回 missing／ambiguous 时先核对，不任选候选。
- 按身份创建：`document({action:"create", notebook:"...", parentID:null, title:"A/B", markdown:"..."})` 明确在根位置创建；子文档使用真实父 ID。可用 `expectedParentRevision` 锁定父路径版本。仍须严格写入预检。
- `lookup(id=..., include=["identity"])` 返回标题段、父身份、深度与版本。`fs` 可读字符串路径继续用于无歧义普通路径，遇到斜杠标题改用文档／块 ID，不以 SQL 绕过内核拒绝。
- `av.set_automations` 支持格式 5—8：`documentDepth`、`includeSelectedDocuments`、`attributes[].nameOperator` 与 `referenceID`。先读完整旧规则再整体保存，不能丢弃新字段；正则由内核按 Go 语法校验。
- `search.get_backlinks(databaseFilter={avID,filters}, mode="links")` 支持数据库字段筛选，空 filters 仅筛选库成员；非空条件需携带与字段类型一致的 value（例如单选空值条件为 value:{type:"select",mSelect:[]}），不修改数据库视图；不筛选提及，失败不退回未筛选结果。
- `project.sync_mindmap(display.appearance={version:1,palette:["#226B4F"],nodeStyle:"branch",backgroundColor:"#FFFFFF"})` 配置全局主题，省略字段保留旧值。受管理节点不能剪切粘贴或手工增删，备注写在管理区域外。
- 官方 AI 指令位于 `data/storage/ai/AGENTS.md`，与本插件的虚拟 `/AGENTS.md` 无关，不自动迁移或合并。共用数据的思源客户端统一升级；重新启用插件由用户操作。
