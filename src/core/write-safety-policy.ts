import {
    ACTIONS_BY_CATEGORY,
    isAllowlistedNativeExtensionRead,
    type ToolActionMap,
    type ToolCategory,
} from './config';

export type WritePrecondition = 'none' | 'state' | 'structure' | 'value' | 'manifest' | 'source';

export type ActionSafetyPolicy =
    | { mode: 'read' }
    | { mode: 'external' }
    | {
        mode: 'mutation';
        precondition: WritePrecondition;
        validateOnly: boolean;
    };

const read = (): ActionSafetyPolicy => ({ mode: 'read' });
const external = (): ActionSafetyPolicy => ({ mode: 'external' });
const mutation = (
    precondition: WritePrecondition = 'none',
    validateOnly = precondition !== 'none',
): ActionSafetyPolicy => ({ mode: 'mutation', precondition, validateOnly });

/**
 * Sisyphus 自有动作的权威安全分类。若只在 config.ts 新增动作而未在此登记，
 * 类型检查或测试必须失败，禁止静默暴露未受保护的修改动作。
 */
export const ACTION_SAFETY_POLICIES: {
    [Category in ToolCategory]: Record<ToolActionMap[Category], ActionSafetyPolicy>;
} = {
    fs: {
        ls: read(), tree: read(), read: read(), search: read(),
        write: mutation('state'), write_atoms: mutation('state'), link_knowledge: mutation('state'), replace: mutation('manifest'), rm: mutation('state'),
        mv: mutation('structure'), reorder: mutation('structure'),
    },
    notebook: {
        list: read(), get_conf: read(), get_permissions: read(), get_child_docs: read(),
    },
    document: {
        lookup: read(), get_child_blocks: read(), get_child_docs: read(), list_tree: read(), search_docs: read(),
        get_doc: read(), get_outline: read(), get_insertion_points: read(), export_markdown: read(),
        duplicate: mutation('state'),
        create: mutation(), rename: mutation('state'), move: mutation('structure'), reorder: mutation('structure'), set_attr: mutation('state'),
    },
    block: {
        get_kramdown: read(), batch_kramdown: read(), get_children: read(), get_attrs: read(), info: read(),
        breadcrumb: read(), dom: read(), docs_info: read(), insert: mutation(), prepend: mutation(), append: mutation(),
        update: mutation('state'), replace: mutation('state'), patch_table: mutation('state'), move: mutation('structure'), transfer_references: mutation('manifest'), set_attrs: mutation('state'),
    },
    av: {
        get: read(), render: mutation(), get_attribute_view_keys: read(), get_attribute_view_filter_sort: read(),
        view_get: read(), view_configure: mutation('state'),
        search: read(), get_primary_key_values: read(),
        get_automations: read(), preview_collection: read(), preview_template: read(),
        set_automations: mutation('state'), collect_blocks: mutation('manifest'),
        rename: mutation('state'), add_rows: mutation(), remove_rows: mutation('manifest'), add_column: mutation('state'),
        remove_column: mutation('state'), set_cells: mutation('manifest'), duplicate: mutation('state'),
    },
    file: {
        identify_project: read(), resolve_project_source: read(), read_project_source: read(), list_project_sources: read(),
        register_project_source: mutation('state'), scan_project_manifest: mutation('state'),
    },
    project: {
        snapshot: read(), audit_integrity: read(), paper_manifest: read(), record_review: mutation('state'), compile_milestone: mutation('state'), sync_mindmap: mutation('state'),
        advance_projection: mutation('state'), archive_progress: mutation('state'),
    },
    search: {
        fulltext: read(), semantic: read(), knowledge: read(), impact: read(), list_atoms: read(), check_anchor: read(), query_sql: read(), sql_schema: read(), get_backlinks: read(), search_refs: read(),
        list_invalid_refs: read(), lint: read(), find_replace: mutation('manifest'),
        criteria_list: read(), criteria_save: mutation('state'), criteria_remove: mutation('state'),
    },
    literature: {
        find_evidence: read(), status: read(), list_collections: read(), list_collection_items: read(),
        search_papers: read(), get_paper: read(), get_citations: read(), locate_quote: read(), get_annotations: read(),
    },
    tag: { list: read(), rename: mutation('manifest'), remove: mutation('manifest') },
    timeline: {
        list_nodes: read(), compare_node: read(), compare_recent: read(), create_node: mutation(),
    },
    system: {
        get_write_receipt: read(), changelog: read(), get_version: read(), get_current_time: read(), bootstrap: read(),
        audit_environment: read(), validate_source_audit: read(),
    },
    extension: { list: read() },
    provenance: {
        register_session: mutation('state'), record_event: mutation('state'),
        discover_session: read(),
        list_project_sessions: read(), list_atom_events: read(), resolve_session_link: read(), validate_session: read(),
    },
};

export const PRECONDITION_FIELD: Record<Exclude<WritePrecondition, 'none'>, string> = {
    state: 'expectedStateHash',
    structure: 'expectedStructureHash',
    value: 'expectedValueHash',
    manifest: 'expectedManifestHash',
    source: 'expectedSourceHash',
};

export function getActionSafetyPolicy(
    category: ToolCategory,
    action: string,
    args: Record<string, unknown> = {},
): ActionSafetyPolicy {
    if (category === 'extension' && action !== 'list' && action !== 'help') {
        const forwardedArgs = args.arguments !== null
            && typeof args.arguments === 'object'
            && !Array.isArray(args.arguments)
            ? args.arguments as Record<string, unknown>
            : {};
        return isAllowlistedNativeExtensionRead(action, forwardedArgs) ? read() : external();
    }
    const policy = (ACTION_SAFETY_POLICIES[category] as Record<string, ActionSafetyPolicy>)[action];
    if (!policy) return read();

    // 新建 fs 文档属于增量写入；overwrite=true 会修改既有文档，必须具备当前状态前置条件。
    if (category === 'fs' && action === 'write' && args.overwrite !== true) {
        return mutation();
    }
    // renderAttributeView 默认为只读；仅当调用方明确要求内核创建缺失数据库时才属于修改。
    if (category === 'av' && action === 'render') {
        return args.createIfNotExist === true ? mutation() : read();
    }
    return policy;
}

export function assertActionSafetyPoliciesComplete(): void {
    for (const [category, actions] of Object.entries(ACTIONS_BY_CATEGORY) as Array<[
        ToolCategory,
        readonly string[],
    ]>) {
        const policies = ACTION_SAFETY_POLICIES[category] as Record<string, ActionSafetyPolicy>;
        for (const action of actions) {
            if (!policies[action]) throw new Error(`Missing write-safety policy for ${category}.${action}.`);
        }
    }
}
