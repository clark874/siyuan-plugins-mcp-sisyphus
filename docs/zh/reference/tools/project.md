# Project 工具

`project` 提供有界的项目记忆读取，以及受严格预检保护的进度和导图更新。

## 分篇贡献核对

`paper_manifest` 读取 `projectId` 和 `paperKey` 对应的登记。按 `custom-theorem-key` 核对 `custom-primary-paper`、`custom-reusing-papers` 和 `custom-collision-boundary`。检查 `warnings`、`partial` 与原块。同名、普通引用、计算结果均不能自动确定归属或证明关系。

## 阶段归档与一致性审计

先用 `audit_integrity` 和 `projectId` 查重。默认比对已登记清单中的核心文件，`sourcePaths` 可指定清单相对路径。检查资料身份、目录绑定、原子来源、关系端点、中枢直接引用和事件投影。分别看 `coverage`、`confirmedIssues`、`unverified` 和 `repairPlan`。未找到直接引用的成果可能经其他页面可达。审计不会改动笔记或自动补边。

`source-entry` 参与源文件核查，单独计数。`reuseReadiness` 反映已登记的来源、证明或脚本位置和复用条件。启用 `includeLocalDelta` 时，须同时具备读源和扫描权限。仅按登记范围核对文件，`localDelta.counts` 为总数，每类保留前 30 项与 `sourcePaths` 指定项。核对 `truncated` 和 `partial`，仅元数据变化不能确认正文已改。

用 `compile_milestone` 将一批成果归档到已登记的项目。必填 `projectId`、稳定批次名 `milestone`、既有知识页路径 `path` 和 `atoms`。原子沿用 `fs.write_atoms` 的条目格式。

- `sources` 在中枢下新建资料，需唯一可写的知识目录。每篇传入 `title`、`markdown`、`sourcePath`，按需附 SHA-256 和目录单元格 `cells`。登记来源请使用绝对路径。
- 新资料的 `sourceKey` 在本批唯一。原子可填 `sourceRef="$source1"` 和 `sourceRange="第二节"` 对应 `sourceKey="source1"`。每份新资料都须有原子指向，路径有歧义请显式指定。回读 `delta.passed` 与 `atoms.linkedToNewSources`，差量只核对本批新增，不替历史记录背书。
- 单批最多 80 条关系。可选 `relationsPath` 指向同项目关系页，省略时沿用原页。`atomView` 指定 `avID` 与 `blockID`，每条原子的 `viewCells` 按唯一文本列名传值。遇到 `ambiguous_math_asterisk` 时将星号放进代码或公式再预检。
- `relations` 使用 `fromId`、`toId`、`kind` 和 `evidence`。例如 `$lemma` 指向本批 `itemKey=lemma`，外部端点用可读块 ID。先用 `search.knowledge(intent="relation_matrix")` 核对方向。
- `entryUpdates` 按块 ID、`expectedType` 和 `data` 更新已有段落、标题或表格。提供 `progress` 时使用已登记会话和固定事件时间，`workstreams` 指定推进的状态块。默认只推进游标，`projections` 可按工作线提供正文字段。

先传 `validateOnly=true`，仅在 `preflightState=ready` 时移除该参数并合入 `credentials`。服务先确认恢复点，再逐步提交。实际目录行、引用与事件须在产生后回读。中断后用 `system.get_write_receipt(requestId)` 查询，执行中先等待，已中断且 `resumable=true` 时按原编号及原参数续接。未确认恢复点前停止后续写入。已完成阶段保留，不提供跨文档原子回滚。

## `snapshot`

默认摘要按 `pagination.knowledgeProducts.nextOffset` 传入 `productOffset` 续读。核对 `complete` 和 `totalExact` 后再报告完整数量。

写后核对状态、事件头或绑定用 `view="compact"`。它返回 `current`、`projectHead`、`workstreamHeads` 和有界投影诊断，按 `omissions` 查看省略数量及范围。完整诊断、会话和知识产物仍用 `summary` 或 `full`，完整状态字段与产物入口用 `working_set`。

日常接续用 `view="working_set"` 查看目标、进度、近期事件、阻塞和产物入口。传 `workstreams` 精确限定工作线，按需以 `eventLimit` 控制近期事件数量。

必须在 `cwd`、`projectId`、`projectName` 中且仅选择一个。返回项目身份、进度投影、最近事件、会话、知识产物、已登记产物、服务端诊断和宿主本地探针基线。

响应不返回 `workspaceRoot`。绝对路径只为项目产物索引中已经登记的条目解析。`query_embed` 仍是面向人的界面视图，不作为机器真相源。

事件先以稳定的单表查询取得最多 501 个块，再在 TypeScript 中按事实时间排序：优先使用 `custom-progress-occurred-at`，其次使用 `custom-provenance-occurred-at`，最后回退到块创建时间；同一事实时间按登记时间和块 ID 稳定排序。分页只在排序后执行。

每个事件返回 `occurredAt`、`recordedAt` 和 `timeBasis`。`chronology` 同时返回项目头部、工作线头部、扫描数量和完整性。若事件窗口超过 500 条，响应返回 `event_chronology_truncated`，将 `chronology.complete` 设为 `false`，并停止输出权威的投影滞后判断；客户端不得据此更新当前状态投影。

### 项目源版本核对

`sourceFreshness.declared` 分别记录项目状态或概况上的 `custom-progress-code-version`、`custom-progress-published-version`、`custom-progress-installed-version` 和 `custom-progress-runtime-version`。这些字段是项目声明。公开快照在文件工具和 `read_project_source` 均启用时，从已登记的 Git 清单读取根目录 `package.json`，将实读版本及提交核验结果放在 `sourceFreshness.checkout`。文件读取禁用时仍可读到项目声明。

绑定版本与明确声明的代码版本不符时报告 `project_checkout_version_mismatch`。文件读到了版本，但提交或清单未通过核验时报告 `project_checkout_version_unverified`。项目状态是唯一权威；同进度页唯一概览中的旧值作为历史证据或缺失字段回退，通过 `legacyVersionDeclarations` 列出。只有代码版本参与工作树比对，发布、磁盘安装、运行各有独立字段。历史正文中的版本叙述可供阅读，机器比较使用明确属性。

## 更新进度与归档

事件登记后，用 `advance_projection` 提交项目 ID、确切工作线（`project` 代表项目状态）、事件 ID、事实时间和要修改的字段。按需传入 `phase`、`blockers`、`rejected`；用 `versions` 按维度传入核实过的 `code`、`published`、`installed` 或 `runtime`。状态块保存权威版本和事件游标。常规更新可同步已有「最近事件」展示引用，概览中的旧版本只做可追溯回退，查看快照的 `legacyVersionDeclarations`。段落式旧状态用 `cursorOnly=true`，本次只推进事件游标和事实时间。跨线回执 `cursorAction=unchanged_cross_workstream` 表示引用外线事件并保留本线游标和事实时间。先严格预检，再原样传回请求 ID 和状态哈希。

项目状态使用全项目最新事件，工作线默认使用本线最新事件。一个事实确实影响同项目另一条工作线时，明确传入 `sourceWorkstream` 指定事件来源。服务核对来源线头部，更新目标工作线正文并记录跨线引用，保留目标的本线游标和来源线投影。

`archive_progress` 按 `YYYY-MM` 处理有明确日期且已满 30 天的历史子项。先核对预览给出的条目和落点，再严格提交。历史块 ID 保留，原位置保留按月查阅入口。

`sync_mindmap` 失败时可查看 `blockingDiagnostics`。确认某些无关工作线允许暂时滞后时，用 `allowStaleWorkstreams` 提交准确名称。导图会标记这些分支，仍检查项目和其他工作线的阻断项。

## 项目知识目录与续接

`knowledgeCatalogs` 返回项目明确登记的知识 AV 和数据库块链接，与响应中的文献目录独立。用 `search.knowledge` 的 `catalog` 参数筛选项目知识。快照的 `knowledgeCounts` 分列当前列表中的来源和原子数量，`includeRelations=true` 按需查看有界的一跳关系。

`knowledgeUpdate` 报告项目中枢批次的阶段和已覆盖来源数量。使用统一 `siyuan` 入口完成增量更新；批次尚待续接时延后已启用导图的自动刷新。关闭时回读真实事件、关系和知识 AV，导图冲突单独回报。

## 知识协议与原块格式

`knowledgeProtocol` 返回协议 2、契约 1.6 及统一技能指针。知识产物的 `formattedExcerpt` 来自内核 Markdown，`textBasis=kernel-markdown`，摘要视图仍受截断规则约束。数学符号须回读原块，纯文本标题不能代替格式保真。

知识目录继续管理来源；原子可通过同次写入的 `custom-knowledge-project-id` 与 `custom-knowledge-workstream` 发现，无须重复建 AV 行。既有原子行与属性原子去重后确定性分页，类型及核验状态取原块。无目录行的原子没有 `compileStatus`，编译状态筛选只匹配真实目录记录。授权入口缺失时不会绕过目录枚举原子。

`search.knowledge` 默认提供顶层 `supersededBy` 映射，键为旧命中的块 ID，值为新原子与关系块 ID 列表。该字段是接替声明，不能代替来源和适用范围核对；多个接替者全部保留。`supersessionWindow.hasMore` 表示有界窗口仍需继续核读，查询不可用时明确报告 unavailable。

目录本次最多读取 2,000 个属性原子，超过范围明确报告不可用；减少写入不等于保证读取提速。

对账仅按原请求、原阶段与稳定块号核对正文、属性和落盘位置。回执的 `verification=pending` 表示仍须核实。旧版标为 `resumable=false` 的未确认写入不自动重试。属性视图绑定和关系写入分别核验，多步归档期间的中断可能保留已提交步骤。
