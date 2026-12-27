---
name: siyuan-sisyphus-literature-source
description: 文献链路与重点文献链路的透明执行规程；通过 Sisyphus 只读查询 Zotero，核验原文、思源引用和阶段完成状态。
compatibility: "Requires the maintained siyuan-sisyphus CLI to be installed and configured for the target SiYuan workspace."
---

# 原文库与文献来源 with the CLI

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

读取已有文献先用 literature.find_evidence。先区分身份与正文。reuse.stage 为 identity_only 时将 reuse.readDocument.operation 作为 action，连同 args 调用 document，或用 documentId 和原语关键词定位段落。source_read_back 仅表示回读片段，仍须核上下文。旧版无 reuse 时核对 evidence 是否非空。局部未命中且任务允许扩大范围时再查可读全局目录，不隐式扩大项目权限。DOI、documentId、完整题名 title 或 zoteroKey 可以直接查可读目录，指定项目用 projectId。只知部分题名用 titleContains。发现目录用 system.bootstrap 的 literature.libraries 或 project.snapshot。row_candidate 表示只有行级项目依据，不能自动授予归属或合并多库。catalog_selection_required 先选正确目录，ambiguous 先区分版本。按 documentId、完整 sourceSha256、pdfSha256 或 sourceVersion 选本，多条件必须同时满足。中文问题可传 query 和原语关键词 keywords。遇到 retrieval_incomplete 或 partial 检查 retrieval 的 lexicalIssues、failedDocuments 和 recallMayHaveMore。按文档补查，不能据此断言无前例。默认不启用外部向量和 Jev。超出精排预算保留原排序。

命中后按 blockId 回读原文、标题、邻段和截断范围。roleBasis 为 unmarked 表示缺少标注，stale 表示指纹已变。sourceSha256 是登记来源指纹，不一定是 PDF。原件核对优先使用本机已安装的 sisyphus-literature 命令，未安装时可使用接入包中的 python3 scripts/literature-files.py。本机默认清单为用户主目录下的 literature/index.json。仅限本机，不经 MCP 发送原件和本机路径。

- 本机重名用 find --source-sha256 完整指纹，或用 --pdf-sha256、--source-version 缩小范围。存在歧义时不直接核页。从思源正文号回到原件用 find --document-id 文档号 --quote 原文片段。也可用 find --doi 标识、find --title 题名片段、find --text 原文词组 或 find --filename 文件名片段。用参数数组传递引文，切勿拼接成可执行命令。仅得到文件候选时检查哈希及书目。书目未命中再查文件名。
- 核页需 pdftotext。normalized_page 是规范化整段所在的文件页，normalized_span 为相邻两页首尾连续匹配，ordered_fragments 为至少两处同序片段，仍须回看原页。formulaExcluded 为真时仅匹配公式周围的文字，公式未核。fragment_only 仅为局部定位。印刷页码、符号、脚注和公式须回原件核定。无文本层、版本未知或定位冲突时保留缺口。用 literature.get_citations 反查思源使用记录，区分目录引用与实质证据。
- 授权管理原文时按指定目录 scan 目录，按批次 register 清单文件，默认只预览，核对后加 --execute。扫描只登记本地位置及指纹。跨目录用 pair 只读查找正文候选。核对来源、版本、附件与项目归属后再组批，含歧义的保留待核。相同内容复用文件，保留不同版本和旧路径，不移动原件。普通查读不写库。
- 本地导入优先使用接入包的 ingest-literature-batch.mjs --local-only 或清单顶层 localOnly=true，关闭 Zotero、NotebookLM、自动翻译。papers 每条提供 metadata.title、可选 metadata.DOI、sourcePath、sourceSha256、有据的 workId 与 sourceVersion。核对 PDF 时同传 pdfPath、pdfSha256。预检查看 htmlTables 和表格提示，仅导入副本转换可核对的 HTML 文本表。预检后执行，回读思源正文与 AV。将返回的 documentId 按 sourceSha256 回填本机批次，再 register。旧联动模式只在需要且已授权时显式使用。探索新文献按学术检索规程，核验书目使用 citation-check。

以下流程适用于需要 Zotero 的文献任务。Use Sisyphus as the only MCP gateway. The `literature` tool reaches the local Zotero MCP through a fixed read-only allowlist and removes absolute attachment paths from returned data. It does not expose item, collection, tag, note, metadata, or semantic-index mutations.

For a SiYuan discussion that cites a paper, use `get_citations` with the paper document ID to retrieve indexed incoming links to the document and its source blocks. Ordinary `search.get_backlinks` targets one block or document ID; it can search globally without `refTreeID` or use a source document tree when `refTreeID` is provided, but it does not replace the paper-wide query. Read the citing discussion block and the surrounding source section before making a claim.

Start by checking whether the local source is reachable and whether its advertised and formal tool lists have drifted:

```bash
siyuan-sisyphus literature status --json
```

Browse the collection tree, then list one exact collection when the task is collection-scoped:

```bash
siyuan-sisyphus literature list-collections --recursive --json
```
```bash
siyuan-sisyphus literature list-collection-items --collection-key '<collection-key>' --limit '50' --offset '0' --json
```

For topic, title, author, identifier, year, or keyword discovery, search first and retain the returned `itemKey`:

```bash
siyuan-sisyphus literature search-papers --query 'research topic' --limit '20' --offset '0' --json
```

Read one paper by stable item key. The default response combines metadata with bounded standard-mode content; use `includeContent=false` for citation-only work, or `contentMode=complete` only when complete text is necessary:

```bash
siyuan-sisyphus literature get-paper --item-key '<item-key>' --content-mode 'standard' --json
```

When a paper has a Zotero Markdown attachment, locate a verified exact quotation with `locate_quote`. Record the item key, attachment key, line interval, heading, and SHA-256 in the discussion evidence. A missing attachment or unmatched quote is not a verified source anchor; do not infer one from preview text.

```bash
siyuan-sisyphus literature get-citations --document-id '<siyuan-paper-document-id>' --limit '50' --offset '0' --json
```
```bash
siyuan-sisyphus literature locate-quote --item-key '<item-key>' --quote '<exact quotation from Markdown attachment>' --json
```

Retrieve annotations by item key, or replace `itemKey` with `query` to search annotations across the library:

```bash
siyuan-sisyphus literature get-annotations --item-key '<item-key>' --limit '20' --offset '0' --json
```

Treat OCR and extracted PDF text as source material that may contain artifacts. Preserve exact wording only when quoting, retain the Zotero item key for traceability, and do not infer that the semantic index is populated merely because the source is connected.

## 显式触发与执行回报

只有用户针对具体论文或讨论明确说“文献链路”时，才执行普通链路；明确说“重点文献链路”时，执行普通链路加思源全文导入。仅提到这两个词、询问设计或讨论是否值得使用，不算启动。遇到原文解释争议、反复引用的核心论文或需要回溯的主张时，可以主动问用户要不要启动，不能自行写入。

启动后先报出论文范围、当前阶段、非目标和完成标准。每篇论文按“待定位 → 已核对 Zotero → 已核读原文 → 已写入思源 → 已回读验证”更新状态；多篇论文分别报告，不以一篇成功代替全部。每次出现阻塞，立即说明论文、阻塞阶段、已完成项、缺少的证据或接口和可恢复的下一步；不得跳过失败阶段或把部分完成称为完成。

### 文献链路

1. 调用 `literature.status`，按标题、作者与 DOI 核对唯一的 Zotero 条目，保留 itemKey；不能只凭标题近似匹配。若条目缺失、冲突或来源不明，立即报告。当前 `literature` 只有只读动作；不得通过任意 JavaScript 执行入口绕过写入边界。若另有明确授权且受控的 Zotero 写入工具，可完成补录并回读；否则停在“阻塞”，不要假装已补齐。
2. 核对 Zotero 中的 Markdown 附件并阅读与判断相关的完整章节；用 `literature.locate_quote` 确认确切引文，记录 itemKey、attachmentKey、章节、行号、原文哈希及核验状态。缺 MD、返回截断、引文未命中或多处命中时，立即报警；有本地 MD 也不能冒称它已作为 Zotero 附件核验。
3. 查重并定位思源论文索引页，不默认复制全文。将讨论判断与来源锚点分开记录，使用真实块引用连接论文页；按思源写前预检、写后回读协议执行。用 `literature.get_citations` 验证文档入链；没有原文块时只能声称文档级反链，不能声称段落级反链。
4. 交付逐篇状态、Zotero 条目键、MD 附件键及哈希、思源文档／讨论块 ID、反链结果和未完成项。仅全部适用项回读通过时报告“文献链路完成”。

### 重点文献链路

先完成普通链路的 Zotero 与 MD 核验，再检查全文转换质量，尤其是公式、表格与章节。核对 itemKey 与原文哈希以避免重复导入；在写入前建立思源时间线恢复点，将全文作为原文块导入论文子笔记本，解释性判断仍放在单独讨论块。导入后逐段抽查原文、核实块 ID，并把讨论引用到对应原文块；再次运行 `literature.get_citations` 验证段落级入链。没有完整、可核验的 MD 或写后反链不成立时，不能报告“重点文献链路完成”。全文只因这条显式指令而导入，不把普通链路升级为全文导入。

Zotero 条目或 MD 缺失、工具无权限、原文哈希漂移、思源写入失败或入链未生成，均为可见阻塞。普通写入只依用户本次明确要求与现有安全写协议执行；需要不可逆操作时仍遵守用户的独立确认要求。
