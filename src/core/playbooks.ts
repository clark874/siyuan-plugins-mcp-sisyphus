export const PLAYBOOK_RESOURCE_TEMPLATE_URI = 'siyuan://playbooks/{id}';

const playbooks = {
    'prior-art-gate': {
        intent: '新课题、提案或创新点先查内库先例',
        entry: 'search.knowledge（prior_art）',
        guide: [
            '以拟议主张为 query，按项目调用 `search.knowledge(retrievalMode="prior_art")`。按需用 `search.check_anchor` 排查近似原子。',
            '回读候选的原块、证据、被接替标记和适用范围；核对相关警告与裁决。把已核验证据和待核线索分别报告。',
            '避免只用关键词全文检索或把零命中写成没有先例；内库结果也不能推出外部学术新颖性。',
        ],
    },
    'milestone-compile': {
        intent: '阶段定案、成果入库并更新进度',
        entry: 'project.snapshot',
        guide: [
            '读 `project.snapshot` 对齐现行工作线；`search.check_anchor` 核对拟建原子。已授权写入时用 `timeline.create_node(documentIds=[...])` 给受影响文档建同一批恢复点，留存回传的标签。',
            '按严格预检续接 `fs.write_atoms`；同一承载文档的关系用 `fs.link_knowledge(links=[...])` 批量写入双端引用和属性。按回执核对引用索引。登记项目事件后用 `project.advance_projection` 更新投影，再回读状态。',
            '用 `timeline.compare_node` 按文档与 tag 核对变化，按需继续分页。避免手工拼接投影子块与父块哈希，或只重读整篇文档来判断改了哪里。',
        ],
    },
    'kb-health-audit': {
        intent: '检查知识库断链、重复或陈旧溯源',
        entry: 'search.lint',
        guide: [
            '先用 `search.lint(documentIds=[...])` 巡检本轮涉及的文档和图标状态；查断链时用 `search.list_invalid_refs`，按页核实相关来源。项目绑定或进度问题回读 `project.snapshot` 的 diagnostics。',
            '核对违规候选与合法例外，给出受影响块和可修复范围。仅执行已授权的修复，之后复查同一规则与块。',
            '避免为这些现成检查手写多表 SQL，也避免按告警数量直接批量修改。',
        ],
    },
    'safe-doc-refactor': {
        intent: '拆长文档、合并原子、替换局部原文',
        entry: 'timeline.create_node / block.replace',
        guide: [
            '局部改词句优先用 `block.replace` 或 `fs.replace` 核对匹配位置与预检差异，避免整块覆盖。拆分或合并前用 `timeline.create_node` 留恢复点。',
            '用 `search.get_backlinks` 核对旧目标引用；新目标回读后，按授权与严格预检使用 `block.transfer_references` 迁引。只将确认要迁移的引用纳入此步。',
            '复核新旧两端反链，按需检查 `search.list_invalid_refs` 与 `timeline.compare_node`。避免删旧建新后才核对反链。',
        ],
    },
    'literature-grounding': {
        intent: '从文献库查读依据、核对引文并挂载主张',
        entry: 'literature.find_evidence',
        guide: [
            '从 bootstrap.literature 发现可用目录。用 `literature.find_evidence` 按 DOI、题名或问题查找，并回读可打开的原文块及必要邻段。',
            '用文献 AV 核对书目和正文身份；看清章节及结论限制。已授权入库的可复用证据可按预检写为原子，再用 `fs.link_knowledge` 建带来源的关系。',
            '避免把 AV 摘要、Jev 排名或外部问答引文当作已核验原文。开放文献发现走独立学术工作流。',
        ],
    },
    'catalog-review': {
        intent: '按类型或核验状态盘点项目知识与数据库',
        entry: 'search.list_atoms / av.get',
        guide: [
            '用 `project.snapshot` 找知识目录与项目 ID。需要原子元数据时用 `search.list_atoms` 按项目、工作线或核验状态列清单。',
            '需要 AV 的列或视图时用 `av.get` 或 `av.view_get` 读取已登记数据库，再回读所需原子或绑定正文。',
            '避免为已有目录的清点先扫全库；表行和原子属性用于缩小范围，结论依据仍需回读。',
        ],
    },
    'mindmap-review': {
        intent: '复盘项目，按现行状态更新原生导图',
        entry: 'project.snapshot',
        guide: [
            '先用 `project.snapshot` 看状态、诊断与已有导图。仅在已授权更新时对 `project.sync_mindmap` 运行严格预检。',
            '使用预检给出的节点标识配置 display 的概要、关系或节点；以同样参数和签发凭据执行。回读结果，注明滞后工作线或阻断项。',
            '避免从历史总结重建另一张图，或把导图节点视为权威进度和证据正文。',
        ],
    },
} as const;

type PlaybookId = keyof typeof playbooks;
export const PLAYBOOK_IDS = Object.keys(playbooks) as PlaybookId[];

export function workflowRecommendation(id: PlaybookId) {
    return { id, uri: `siyuan://playbooks/${id}` };
}

export function listWorkflowRoutes() {
    return PLAYBOOK_IDS.map((id) => ({
        ...workflowRecommendation(id),
        intent: playbooks[id].intent,
        entry: playbooks[id].entry,
    }));
}

export function readWorkflowPlaybook(id: PlaybookId): string {
    const { intent, guide } = playbooks[id];
    return [
        `# ${intent}`,
        '',
        '按本次授权决定是否写入；关闭的动作按实时帮助降级。参数与预检要求以动作帮助为准。',
        '',
        ...guide.map((step, index) => `${index + 1}. ${step}`),
    ].join('\n');
}
