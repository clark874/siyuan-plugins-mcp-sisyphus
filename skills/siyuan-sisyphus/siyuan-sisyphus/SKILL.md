---
name: siyuan-sisyphus
description: CLI-only top-level skill for operating SiYuan Note through siyuan-sisyphus. Use to choose a scenario workflow, discover live command help, handle paths and IDs, paginate results, and apply safety rules.
compatibility: "Requires the maintained siyuan-sisyphus CLI to be installed and configured for the target SiYuan workspace."
---

# SiYuan Sisyphus with the CLI

## Resolve the CLI entry first

Before the first SiYuan CLI call in every new session, verify that the local command is available:

```bash
command -v siyuan-sisyphus
siyuan-sisyphus --version
```

If the command is missing, resolve a locally installed or user-provided maintained CLI entry before continuing. Do not use `npx` as an implicit fallback. A public npm package may lag the locally maintained plugin and silently omit custom actions or safety contracts.

本机命令名还可为 `sisyphus`。首选命令不存在时，运行 `command -v sisyphus` 并核对版本，再使用该入口；两个命令属于同一 CLI。Agent 调用固定使用 `--json` 保留窗口、正文和续读字段；人类视图显示本次受控正文窗口。

After resolving the entry, start with the read-only live bootstrap:

```bash
siyuan-sisyphus system bootstrap --json
```

本入口通过 SiYuan Sisyphus 操作思源笔记。用户只需说明要读什么、保存什么或接续哪个项目；由本入口选择操作规程，不要求记忆场景技能、四个命令、projectId 或 action。先判断是只读、方案还是已授权写入；审阅与方案本身不授权修改。

## 已有论文与研究讨论

项目讨论先回读已有判断、更正和限制。只讨论呈现或以经典论文作类比，不自动外查。需要核对已知论文时，即使用户没有点名思源，也先用 literature.find_evidence 定位并回读。身份、版本、主张和适用范围一致且核证仍有效才复用。公式、图表、页码或正文缺口优先核本机原件，再按缺口外查。新增发现和新颖性审计仍需外部检索。仅核书目用 citation-check。

## 连接与资料发现

先使用当前客户端已连接的 Sisyphus MCP。若工具栏没有该入口，读取 [CLI 后备规程](references/cli.md)，直接检查已知本机命令。Agent Kit 支持显式安装 Antigravity 连接；客户端刷新由用户操作。

新连接需要发现操作入口时，先只读启动：

```bash
siyuan-sisyphus system bootstrap --json
```

Sisyphus 是唯一外部思源 MCP 入口（http://127.0.0.1:36806/mcp）；原生 MCP（http://127.0.0.1:6806/mcp）仅作内部扩展总线，不重复注册。以实时笔记本权限、文献目录与能力为准；bootstrap 的 operation.readOnly 只适用于这次调用。本技能知识协议为 2，记录契约版本为 1.9。对照 bootstrap 或项目快照的 knowledgeProtocol；不一致时先核对实时帮助，仅技能落后时提示更新技能，普通读取继续。

已知入口时可单独刷新版本和实时权限：

```bash
siyuan-sisyphus system bootstrap --brief --json
```

读取相关虚拟 /AGENTS.md 与 /USER_RULES.md。本连接已读且核实未变时复用，记忆为空时按当前目录和契约指针继续。知识录入依据 [资料录入与接续契约](references/recording-contract.md)。既有工作区知识契约可按 name=knowledge-compile-contract 定位，规则正文与历史会话账本分别读取。数学任务先读录入契约末尾的数学结构知识专项规范，工作区有 name=math-structure-contract 时对照原页与实际案例。按原证分别核查量词、假设、证明覆盖、未解范围和跨稿归属。运行端若仍声明契约 1.7，使用实时支持的字段和关系，裁决与剩余责任可写入正文。缺少强核验凭据不得提级。

项目已知稳定 projectId 时先用 project.snapshot。未知标识或目录未登记时，先用 file.list_project_sources 按项目关键词查找，原样使用返回的 projectId；hubBlockId 是文档身份，不能填入 projectId。文件夹显示名也未必等于登记项目名。not_found 后按响应的 nextStep 接续，不先扫描笔记本目录或自动登记当前目录。

project.snapshot 的默认摘要用于发现当前状态、工作线和来源入口。反复核对项目状态、事件头和绑定时用 view="compact"，按 omissions 了解省略范围。查知识产物或完整诊断再用 summary 或 full。正文围绕任务按稳定块读取受控窗口，沿 nextWindow 继续。文献查读先看 bootstrap.literature.libraries 或项目文献目录。普通非项目笔记直接定位目标。

## 按用户目标选择规程

新颖性查重、阶段知识化、库体检、长文档迁引、文献证据、目录盘点和导图复盘，先从 bootstrap.workflowRoutes 选一项。读该项的 siyuan://playbooks/<id>；仅支持工具调用时，用 ```bash
siyuan-sisyphus system bootstrap --playbook '<id>' --json
``` 取同一份指南。普通读写走下表。收到 recommendedPlaybook 时按当前任务判断是否需要续读。

| 用户要做的工作 | 入口内部读取的操作规程 |
| --- | --- |
| 查资料、读正文、搜索、追溯来源 | `siyuan-sisyphus-browse-read` 与 `siyuan-sisyphus-search-query`；命中后回读原文，名称和模型排序不提升证据状态 |
| 在项目中说“更新思源笔记”“同步本轮成果”或要求项目知识整合 | 读取项目快照和录入契约。涉及反复查读、跨项目复用或多版裁决时，按 `siyuan-sisyphus-project-knowledge-compile` 整合，再提交项目状态；一次性简单记录按既有保存路径交付资料层。AV 登记来源，新原子同次写项目及工作线属性。已启用导图在收尾后刷新。自然指令已授权本轮更新，无需再说“知识化” |
| 保存指定全文或普通文档编辑 | 用 `siyuan-sisyphus-create-edit` 保存正文和来源；外部网页差量使用 `siyuan-sisyphus-knowledge-ingest`。用户明确只保存时报告资料层结果 |
| 查项目知识类型、核验状态或待编译材料 | 优先从项目快照发现知识 AV，经 `siyuan-sisyphus-database` 或知识检索限定候选，再回读绑定块和按需读取有向关系 |
| 接续项目、更新进度、交接或收尾 | `siyuan-sisyphus-project-coordinator`；自然语言授权有效，四个命令只是快捷入口。明确只更新进度时按指定范围处理 |
| 查读文献、全文入库及三端接续 | `siyuan-sisyphus-literature-source`；先 AV 和全文，再按缺口用 Zotero／NotebookLM／Jev；开放式文献发现仍交独立学术技能 |
| 论文精读教学 | 仅此时读取 [教学规程](references/paper-teaching.md) 与其正负例，保留卡内完整讲解 |

安装包中的相对参考链接对应实时资源 skill://siyuan/references/<文件名>；无法直接读相对链接时按此 URI 读取。

上述操作规程通过实时资源 siyuan://skills/<场景标识> 按需读取，不安装成额外用户入口。参数不明时查 `siyuan-sisyphus list` and `siyuan-sisyphus help <tool> <action>`。数据库、项目源、时间线、原子治理等只在当前任务需要时读取相应规程，不为展示功能数量而调用。

## Agent 自主核查

查旧成果先用 search.knowledge 的 retrievalMode=prior_art、projectId 和 localOnly=true。分别回读 priorArt.precedents（执行或证据核验）、sourceCheckedPrecedents（仅核来源）和 unverifiedLeads（待核原文线索）。不要用待核线索证明先例。检查 priorArt.scope、各通道截断和核验分组，按 nextProjectPathCursor 作为 projectPathCursor 续查。只取 data 会漏掉来源核对组与限制。查已有论文或原文段落优先走 literature.find_evidence，需要本机回页时按文献规程使用 sisyphus-literature。项目没有返回目录时再查可读全局目录。

科研核验按录入契约末节执行。快速核对用 project.paper_manifest 传 compact=true、taskOffset 和 taskLimit，按 audit.nextTaskOffset 继续。完整裁决和证据图回读完整清单。project.paper_manifest 传 autonomous=true、proof=true、auditWorkstream 及主报键，读取 audit.queue。用 project.record_review 登记进度、复核依据与下一步。先核对来源差量。除授权红线外自主复查和接续，未证内容保留缺口。只读审阅不写入。

## 已授权更新的完成条件

指定项目的更新包含思源资料维护时，本轮产生的重要全文、证明、脚本、输出、决策、失败边界和权威入口纳入交付清单；先明确范围，再分别验收完整资料副本、可调用原子、当前状态与入口。用户要求保留全文时，摘要不能替代原文。只读询问、纯方案与无关聊天不触发入库。

name 是确定地址，必须读到承担回答的正文；标题锚点、数据库一行、回读成功或入链数量不能代替内容质量。用户确认的新裁决更新当前状态，旧事件保留并明确接替关系。只报告实际完成的层次和未完成项。

## 安全与降级

- 写前读取；结构化文档按稳定块增量修改；受影响文档保留恢复点，写后回读。
- 严格预检仅在 preflightState=ready 时原样合入 credentials。结果未知时先用 system.get_write_receipt 查原 requestId。恢复点未确认，停止所有依赖写入。
- 展示研究图时将 mermaid 放入代码块，图下附 sourceIndexMarkdown 作为原文索引。原生节点无法跳转时仍可从索引回读。
- 用 search.impact 的 direction=upstream 或 both 查前提。区分支持、证明和反例，数值近似、有限范围未找到反例均不能自动记为证明。同项目复用可设 scope=same_project，按需排除当前工作线 excludeWorkstream。分篇归属用 project.paper_manifest，传 projectId，单篇传 paperKey，批量传 paperKeys（最多 100 个）。proof=true 时按 proof.links 回查证明责任，restrictionReach 只提示额外限制路径，不写入披露。项目 partial 与 coverage.localIssue 分读，未知范围不作完整结论。
- 数学盘点在同一查询指定 auditWorkstream，可加 sourceIds（至多 100 个已知来源块）和 auditAV（avID、blockID、column 指向状态列）。检查 audit.findings、populated、sourceReview 和 candidates。来源更新时间晚于绑定块或没有直接绑定只作待查线索。共享前提不等于同一命题，缺直接证明边不等于无证明。属性视图文字不提升核验等级。
- 数学编译预检时核对 custom-reuse-conditions、custom-reusable-part、custom-non-inheritable、custom-verification-axes 和 custom-symbol-defs。只填有原证支持的字段，回读来源、限制与反例，保留失败范围。
- 分开存放关系可传 relationsPath，原子绑定传 atomView 和各条 viewCells。数学星号放入公式或代码。写后中断先核对已落盘条目，保留原请求号。
- 阶段归档先用 project.audit_integrity 核对覆盖与缺口。已有知识页用 project.compile_milestone 分阶段提交，新资料填 sourceKey，原子用 sourceRef=$资料键 和 sourceRange，回读 delta。跨项目找先例用 search.knowledge 的 reuse_opportunity，追踪更正用 search.impact，候选须核对原文与适用条件。
- source-checked 表示来源核对；执行和证据核验各自有证据入口，原文写“闭环”不自动升级验证等级。
- 新项目源登记、敏感披露和不可逆操作仍按授权执行；仅暂停受影响步骤，不跳过其他已授权工作。
- 正常使用优先 MCP。当前客户端没有 MCP 时，读取 [CLI 后备规程](references/cli.md)，先核对已有本机命令，按当前任务权限继续；禁止隐式 npx 下载。
