import { randomBytes } from 'node:crypto';
import type { SiYuanClient } from '../../api/client';
import * as blockApi from '../../api/block';
import * as documentApi from '../../api/document';
import { querySQL } from '../../api/search';
import { performTransactions, type TransactionOperation } from '../../api/transaction';
import type { PermissionManager } from '../../core/permissions';
import { readProjectSourceState } from '../../core/project-sources';
import { ProjectAdvanceProjectionSchema, ProjectArchiveProgressSchema } from '../../core/types';
import { hashWriteState } from '../../core/write-safety-hash';
import { assertMarkdownInput } from '../internal/markdown-input';
import { ensurePermissionForDocumentId, escapeSqlString } from '../internal/context';

type Advance = ReturnType<typeof ProjectAdvanceProjectionSchema.parse>;
type Archive = ReturnType<typeof ProjectArchiveProgressSchema.parse>;
type Child = Awaited<ReturnType<typeof blockApi.getChildBlocks>>[number] & { markdown?: string; content?: string };
type AttributedEvent = { id: string; time: number; stableId: string; order: string };

const BLOCK_ID = /^\d{14}-[a-z0-9]{7}$/;
const CURSOR_ATTR = 'custom-progress-last-event-id';
const CROSS_WORKSTREAM_EVENT_ATTR = 'custom-progress-last-cross-workstream-event-id';
const UPDATED_ATTR = 'custom-progress-updated-at';
const DAY_MS = 86_400_000;
const ARCHIVE_ITEM_LIMIT = 40;
const RECOMMENDED_MAX_HOT_ZONE_BYTES = 10_000;
const ARCHIVE_MONTH_ATTR = 'custom-progress-archive-month';
const ARCHIVE_ITEM_ATTR = 'custom-progress-archive-month-index';
const CONTENT_DOM = /(<div\b[^>]*\bcontenteditable="true"[^>]*>)([\s\S]*?)(<\/div>)/;

const projectionLabels = {
    goal: ['项目目标', '目标'],
    phase: ['当前阶段', '阶段'],
    progress: ['当前进展', '进展', '当前进度', '进度', '当前焦点', '焦点'],
    recentDone: ['最近完成', '最近完成事项'],
    nextStep: ['唯一下一步', '下一步'],
    blockers: ['当前阻塞', '阻塞'],
    rejected: ['已否决方案', '被否决方案', '否决方案'],
    artifacts: ['关键产物', '现行产物', '产物'],
    recentEvents: ['最近事件', '最近事件引用'],
    history: ['历史进展'],
} as const;

function childBlocks(client: SiYuanClient, id: string): Promise<Child[]> {
    return blockApi.getChildBlocks(client, id);
}

function sameType(block: Child, type: 'p' | 'l' | 'i' | 'h'): boolean {
    return block.type === type;
}

function fieldLabel(value: string | undefined) {
    return value?.trimStart().match(/^(?:[-*+] |\d+[.)] )?(\*{1,2})?([^：:\n*（(]{1,40}?)(?:[ \t]*(?:（[^）\n]{1,160}）|\([^)\n]{1,160}\)))?\1?[ \t]*[：:]\1?[ \t]*/u);
}

function matchField(items: Child[], labels: readonly string[]) {
    const fieldName = (item: Child) => fieldLabel(item.markdown)?.[2]?.trim() || '';
    const matches = items.filter(item => sameType(item, 'i') && labels.includes(fieldName(item)));
    const explicitProgress = labels === projectionLabels.progress ? matches.filter(item => ['当前进展', '进展', '当前进度', '进度'].includes(fieldName(item))) : [];
    return explicitProgress.length ? explicitProgress : matches;
}

export async function readWorkingProjection(client: SiYuanClient, id: string) {
    const fields: Partial<Record<keyof typeof projectionLabels, string>> = {};
    const truncatedFields: string[] = [];
    let artifactMarkdown = '';
    const children = await childBlocks(client, id);
    for (const [key, labels] of Object.entries(projectionLabels) as Array<[keyof typeof projectionLabels, readonly string[]]>) {
        if (key === 'recentEvents' || key === 'history') continue;
        const matches = matchField(children, labels);
        if (matches.length !== 1) continue;
        const markdown = matches[0].markdown?.trimStart() || '';
        const value = markdown.slice(fieldLabel(markdown)?.[0].length).trim();
        if (key === 'artifacts') artifactMarkdown = value;
        fields[key] = value.length > 1000 ? `${value.slice(0, 1000)}…` : value;
        if (value.length > 1000) truncatedFields.push(key);
    }
    return { fields, truncatedFields, artifactMarkdown };
}

function fail(message: string, code = 'invalid_arguments'): never {
    throw Object.assign(new Error(message), { code });
}

function projectionDiagnostic(code: string, message: string, blockIds: string[]): never {
    throw Object.assign(new Error(message), { code: 'invalid_arguments', diagnostics: [{ code, blockIds }] });
}

function projectionStream(attributes: Record<string, string>, projectId: string): string | undefined {
    if (attributes['custom-progress-project-id'] !== projectId) return;
    const role = attributes['custom-progress-role'];
    return role === 'project-state' ? 'project' : role === 'workstream-state' ? attributes['custom-progress-workstream'] : undefined;
}

function quote(value: string): string {
    return `'${escapeSqlString(value)}'`;
}

function html(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function newBlockId(): string {
    const now = new Date();
    const prefix = [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()]
        .map((part, index) => String(part).padStart(index ? 2 : 4, '0')).join('');
    return `${prefix}-${randomBytes(4).toString('hex').slice(0, 7)}`;
}

function blockReference(id: string, text: string): string {
    return `<span data-type="block-ref" data-subtype="s" data-id="${id}">${html(text)}</span>`;
}

async function readProgressScope(client: SiYuanClient, permMgr: PermissionManager, projectId: string) {
    const state = await readProjectSourceState(client, projectId);
    const hubId = state.record?.hubBlockId;
    if (!hubId) fail('项目没有已登记的知识中枢。');
    if ((await ensurePermissionForDocumentId(client, permMgr, hubId, 'read')).denied) fail('没有项目中枢的读取权限。', 'permission_denied');
    const rows = await querySQL(client, `SELECT b.id FROM blocks b WHERE b.type='d' AND b.id IN (SELECT block_id FROM attributes WHERE name='custom-progress-project-id' AND value=${quote(projectId)}) AND b.id IN (SELECT block_id FROM attributes WHERE name='custom-progress-role' AND value='project-progress-page') LIMIT 2`) as { id: string }[];
    if (rows.length !== 1 || !BLOCK_ID.test(rows[0].id)) fail('项目进度页缺失或不唯一。');
    const pageId = rows[0].id;
    const { context, denied } = await ensurePermissionForDocumentId(client, permMgr, pageId, 'write');
    if (denied) fail('没有项目进度页的写权限。', 'permission_denied');
    const children = await childBlocks(client, pageId);
    if (children.length > 500) fail('进度页直接子块过多，须先人工缩小范围。');
    const lists = children.filter(child => sameType(child, 'l'));
    const attrs: Record<string, Record<string, string>> = {};
    for (let start = 0; start < lists.length; start += 20) {
        Object.assign(attrs, await blockApi.batchGetBlockAttrs(client, lists.slice(start, start + 20).map(child => child.id)));
    }
    const projections = lists.flatMap(list => {
        const attributes = attrs[list.id] || {};
        const stream = projectionStream(attributes, projectId);
        return stream ? [{ id: list.id, stream, attributes }] : [];
    });
    const stageLedgerLists = lists.filter(({ id }) => attrs[id]?.['custom-progress-project-id'] === projectId
        && attrs[id]?.['custom-progress-role'] === 'stage-ledger');
    return { pageId, hubId, context, children, projections, stageLedgerLists };
}

async function readProjectVersionProfile(client: SiYuanClient, projectId: string, pageId: string, versionPatch: Record<string, string>) {
    const rows = await querySQL(client, `SELECT b.id, b.root_id FROM blocks b WHERE b.id IN (SELECT block_id FROM attributes WHERE name='custom-progress-project-id' AND value=${quote(projectId)}) AND b.id IN (SELECT block_id FROM attributes WHERE name='custom-progress-role' AND value='project-profile') LIMIT 2`) as { id: string; root_id: string }[];
    if (!rows.length) return;
    if (rows.length !== 1) {
        projectionDiagnostic('projection_profile_duplicate', '项目概览标记不唯一。请先核对进度页与其他概览块，再推进版本属性。', [pageId]);
    }
    const { id, root_id: rootId } = rows[0];
    if (rootId !== pageId || id === pageId || !BLOCK_ID.test(id)) {
        projectionDiagnostic('projection_profile_outside_progress_page', '项目概览不在已授权的进度页内。请核对概览标记后再推进版本属性。', [pageId]);
    }
    const [attrs, docInfo] = await Promise.all([blockApi.getBlockAttrs(client, id), blockApi.getDocInfo(client, id)]);
    if ((docInfo.rootID || docInfo.id) !== pageId || attrs['custom-progress-project-id'] !== projectId
        || attrs['custom-progress-role'] !== 'project-profile') {
        fail('项目概览归属或角色已变化，请重新预检。', 'state_changed');
    }
    return { id, versions: Object.fromEntries(Object.keys(versionPatch).map(key => [key, attrs[key]])) };
}

function eventTime(value: string): number {
    if (!/^\d{14}$/.test(value)) return Date.parse(value);
    return new Date(Number(value.slice(0, 4)), Number(value.slice(4, 6)) - 1, Number(value.slice(6, 8)),
        Number(value.slice(8, 10)), Number(value.slice(10, 12)), Number(value.slice(12, 14))).getTime();
}

async function readProjectionEvents(client: SiYuanClient, permMgr: PermissionManager, projectId: string, workstream: string): Promise<AttributedEvent[]> {
    const scope = (owner: string, role: string, value: string) => `SELECT block_id FROM attributes WHERE name='${owner}' AND value=${quote(projectId)} AND block_id IN (SELECT block_id FROM attributes WHERE name='${role}' AND value='${value}')`;
    const streamFilter = workstream === 'project' ? '' : ` AND b.id IN (SELECT block_id FROM attributes WHERE name='custom-progress-workstream' AND value=${quote(workstream)})`;
    const rows = await querySQL(client, `SELECT b.id, b.box, b.created FROM blocks b WHERE b.id IN (${scope('custom-progress-project-id', 'custom-progress-role', 'event')} UNION ${scope('custom-provenance-project-id', 'custom-provenance-kind', 'event')})${streamFilter} ORDER BY b.created DESC LIMIT 501`) as { id: string; box: string; created: string }[];
    if (rows.length > 500) fail('事件窗口不完整，不能更新当前状态。');
    const readable = rows.filter(row => permMgr.canRead(row.box));
    const attributes: Record<string, Record<string, string>> = {};
    for (let start = 0; start < readable.length; start += 20) {
        Object.assign(attributes, await blockApi.batchGetBlockAttrs(client, readable.slice(start, start + 20).map(row => row.id)));
    }
    const events = readable.map(row => {
        const attrs = attributes[row.id] || {};
        if ((attrs['custom-progress-project-id'] && attrs['custom-progress-project-id'] !== projectId)
            || (attrs['custom-provenance-project-id'] && attrs['custom-provenance-project-id'] !== projectId)) fail('事件项目归属冲突。');
        if ((workstream !== 'project' && attrs['custom-progress-workstream'] !== workstream)
            || (attrs['custom-progress-project-id'] !== projectId && attrs['custom-provenance-project-id'] !== projectId)) {
            fail('事件项目或工作线已变化，请重新预检。', 'state_changed');
        }
        const time = eventTime(attrs['custom-progress-occurred-at'] || attrs['custom-provenance-occurred-at'] || row.created);
        return { id: row.id, stableId: attrs['custom-progress-event-id'] || attrs['custom-provenance-event-id'] || '', time, order: row.created };
    }).sort((a, b) => b.time - a.time || b.order.localeCompare(a.order) || b.id.localeCompare(a.id));
    if (events.some(candidate => !Number.isFinite(candidate.time))) fail('事件窗口包含不可核实时间。');
    return events;
}

function selectProjectionEvent(events: AttributedEvent[], input: Advance): AttributedEvent {
    const targets = events.filter(event => event.id === input.eventId || event.stableId === input.eventId);
    if (targets.length !== 1 || !BLOCK_ID.test(targets[0].id)) fail('在本项目的指定事件范围内找不到唯一且可读的已登记事件。');
    const event = targets[0];
    if (event.time !== Date.parse(input.occurredAt)) fail('事实时间与已登记事件不一致。');
    if (events[0]?.id !== event.id) fail('只允许用指定事件范围的最新事件推进投影。', 'state_changed');
    return event;
}

function withBody(dom: string, body: string): string {
    if (!CONTENT_DOM.test(dom)) fail('目标段落的编辑区无法确认。');
    return dom.replace(CONTENT_DOM, (_match, opening, _oldBody, closing) => `${opening}${body}${closing}`);
}

async function spinInline(client: SiYuanClient, dom: string, markdown: string): Promise<string> {
    assertMarkdownInput(markdown, 'project.advance_projection');
    if (/<\/?[a-z!][^>]*>/iu.test(markdown) || /!\[[^\]]*\]\(/u.test(markdown)) fail('进度字段只接受单行文本 Markdown，不能嵌入 HTML 或图片。');
    const result = await client.requestRead<{dom: string}>('/api/lute/spinBlockDOM', { dom: withBody(dom, html(markdown)) });
    const body = result?.dom?.match(CONTENT_DOM)?.[2];
    if (!body || (result.dom.match(/\bdata-node-id="/g) || []).length !== 1) fail('进度字段未解析为单个可验证段落。');
    return body;
}

async function projectionPlan(client: SiYuanClient, permMgr: PermissionManager, input: Advance) {
    const sourceWorkstream = input.sourceWorkstream ?? input.workstream;
    const crossWorkstream = sourceWorkstream !== input.workstream;
    if (crossWorkstream && (sourceWorkstream === 'project' || input.workstream === 'project')) {
        fail('跨工作线仅适用于两条明确工作线。项目状态须使用全项目最新事件。');
    }
    const scope = await readProgressScope(client, permMgr, input.projectId);
    const versionPatch = Object.fromEntries(Object.entries(input.versions ?? {})
        .filter((entry): entry is [string, string] => entry[1] !== undefined)
        .map(([kind, version]) => [`custom-progress-${kind}-version`, version.replace(/^v/u, '')]));
    const selected = scope.projections.filter(item => item.stream === input.workstream);
    if (selected.length > 1) {
        projectionDiagnostic('projection_state_duplicate', '发现多个匹配的状态列表，请先核对保留哪一个。', selected.map(item => item.id));
    }
    if (!selected.length) {
        const otherBlocks = scope.children.filter(child => !sameType(child, 'l'));
        const incompatible: string[] = [];
        for (let start = 0; start < otherBlocks.length; start += 20) {
            const ids = otherBlocks.slice(start, start + 20).map(child => child.id);
            const attributes = await blockApi.batchGetBlockAttrs(client, ids);
            incompatible.push(...ids.filter(id => projectionStream(attributes[id] || {}, input.projectId) === input.workstream));
        }
        if (incompatible.length) {
            projectionDiagnostic('projection_state_not_list', '状态标记在段落、标题或其他非列表块上。请将进度字段整理为列表，并把状态标记放在列表块上。', incompatible);
        }
        projectionDiagnostic('projection_state_missing', '未找到本项目与指定作用域的状态列表。请检查进度页上的项目、工作线和状态角色标记。', [scope.pageId]);
    }
    const projection = selected[0];
    const [sourceEvents, targetEvents, profile] = await Promise.all([
        readProjectionEvents(client, permMgr, input.projectId, sourceWorkstream),
        crossWorkstream ? readProjectionEvents(client, permMgr, input.projectId, input.workstream) : [],
        input.workstream === 'project' && Object.keys(versionPatch).length
            ? readProjectVersionProfile(client, input.projectId, scope.pageId, versionPatch)
            : undefined,
    ]);
    const event = selectProjectionEvent(sourceEvents, input);
    if (targetEvents[0] && projection.attributes[CURSOR_ATTR] !== targetEvents[0].id) {
        fail('目标工作线还有未处理的本线事件。请先用本线最新事件推进本线，再引用其他工作线。', 'state_changed');
    }
    const priorTime = eventTime(projection.attributes[UPDATED_ATTR] || '');
    if (Number.isFinite(priorTime) && priorTime > event.time) fail('状态投影已指向更新的事实时间，不能回退。', 'state_changed');
    const items = await childBlocks(client, projection.id);
    const edits = new Map<string, { before: string; after: string; expected: string }>();
    const fields = ['phase', 'progress', 'recentDone', 'nextStep', 'blockers', 'rejected', 'artifacts', 'recentEvents'] as const;
    const anchors: Array<{ id: string; field: string | undefined; label: RegExpMatchArray }> = [];
    for (const name of fields) {
        const field = name === 'recentEvents' ? undefined : input[name];
        if (name !== 'recentEvents' && field === undefined) continue;
        const matches = matchField(items, projectionLabels[name]);
        if (matches.length !== 1) {
            const label = projectionLabels[name][0];
            const code = name === 'recentEvents'
                ? (matches.length ? 'projection_recent_events_duplicate' : 'projection_recent_events_missing')
                : (matches.length ? 'projection_field_duplicate' : 'projection_field_missing');
            projectionDiagnostic(code, matches.length
                ? `状态列表有多个「${label}」项，请保留唯一锚点。`
                : `已找到状态列表，但缺少「${label}：」列表项。请先补齐该锚点。`,
            matches.length ? matches.map(item => item.id) : [projection.id]);
        }
        const item = matches[0];
        const children = await childBlocks(client, item.id);
        const first = children[0];
        const label = fieldLabel(first?.markdown);
        if (!first || !sameType(first, 'p') || !label) fail(`「${projectionLabels[name][0]}」须使用带标签的首段。`);
        anchors.push({ id: first.id, field, label });
    }
    const doms = await blockApi.getBlockDOMs(client, anchors.map(item => item.id));
    for (const { id, field, label } of anchors) {
        const dom = doms[id];
        const oldBody = dom?.match(CONTENT_DOM)?.[2];
        if (oldBody === undefined) fail('读取进度段落正文失败。');
        let expected: string;
        if (field !== undefined) {
            expected = await spinInline(client, dom, `${label[0]}${field}`);
        } else {
            const suffix = oldBody.match(/^(.*?[：:](?:<\/span>)?)([\s\S]*)$/u);
            if (!suffix || !suffix[1].replace(/<[^>]*>/g, '').includes(label[2].trim())) fail('最近事件的标签或正文结构无法确认。');
            const ref = blockReference(event.id, '最近事件');
            const targetRef = new RegExp(`<span\\b(?=[^>]*\\bdata-type="block-ref")(?=[^>]*\\bdata-id="${event.id}")[^>]*>[\\s\\S]*?<\\/span>`, 'gu');
            const body = suffix[2];
            const prior = [...body.matchAll(targetRef)];
            if (prior.length > 1) fail('当前事件已重复引用，须人工核对。');
            if (prior[0] && !body.slice(0, prior[0].index).trim()) expected = oldBody;
            else {
                const remaining = body.replace(targetRef, '').trim();
                expected = suffix[1] + ref + (/^(?:无|暂无|—|-)?$/u.test(remaining) ? '' : ` ${remaining}`);
            }
        }
        edits.set(id, { before: dom, after: withBody(dom, expected), expected });
    }
    const patch: Record<string, string> = {
        [crossWorkstream ? CROSS_WORKSTREAM_EVENT_ATTR : CURSOR_ATTR]: event.id,
        [UPDATED_ATTR]: new Date(event.time).toISOString(),
        ...versionPatch,
    };
    const changedIds = [...edits].filter(([, edit]) => edit.before !== edit.after).map(([id]) => id);
    const operations: TransactionOperation[] = changedIds.map(id => ({ action: 'update', id, data: edits.get(id)!.after }));
    if (Object.entries(patch).some(([key, value]) => projection.attributes[key] !== value)) operations.push({ action: 'setAttrs', id: projection.id, data: JSON.stringify(patch) });
    if (profile && Object.entries(versionPatch).some(([key, value]) => profile.versions[key] !== value)) {
        operations.push({ action: 'setAttrs', id: profile.id, data: JSON.stringify(versionPatch) });
    }
    return { scope, projection, event, patch, profile, versionPatch, edits, changedIds, operations, sourceWorkstream, crossWorkstream };
}

function projectionHash(input: Advance, plan: Awaited<ReturnType<typeof projectionPlan>>): string {
    return hashWriteState({ projectId: input.projectId, pageId: plan.scope.pageId, hubId: plan.scope.hubId, projection: plan.projection, event: plan.event,
        sourceWorkstream: plan.sourceWorkstream, patch: plan.patch, profile: plan.profile,
        children: [...plan.edits].map(([id, edit]) => [
            id,
            // 内核渲染段落外层的属性次序不固定。保留属性值与全部正文，仅固定这些属性的顺序。
            edit.before.replace(/^<div((?: [^\s=<>]+="[^"]*")*)>/u, (_tag, attributes: string) =>
                `<div${(attributes.match(/ [^\s=<>]+="[^"]*"/gu) ?? []).sort().join('')}>`),
        ]) });
}

export async function readProjectProjectionWriteState(client: SiYuanClient, permMgr: PermissionManager, args: Record<string, unknown>) {
    const input = ProjectAdvanceProjectionSchema.parse(args);
    const plan = await projectionPlan(client, permMgr, input);
    return {
        hash: projectionHash(input, plan),
        targetIds: [plan.scope.pageId, plan.projection.id, plan.event.id, ...plan.edits.keys(), ...(plan.profile ? [plan.profile.id] : [])],
        summary: { projectId: input.projectId, workstream: input.workstream, projectionId: plan.projection.id,
            eventBlockId: plan.event.id, changedBlockIds: plan.changedIds,
            willAdvanceCursor: !plan.crossWorkstream && plan.projection.attributes[CURSOR_ATTR] !== plan.event.id,
            ...(plan.profile && { profileId: plan.profile.id }),
            ...(plan.crossWorkstream && { sourceWorkstream: plan.sourceWorkstream }) },
    };
}

export async function advanceProjectProjection(client: SiYuanClient, permMgr: PermissionManager, input: Advance, verifiedHash?: string) {
    const plan = await projectionPlan(client, permMgr, input);
    if (verifiedHash && verifiedHash !== projectionHash(input, plan)) fail('投影在预检后变化，未执行写入。', 'state_changed');
    const result = { pageId: plan.scope.pageId, projectionId: plan.projection.id, eventBlockId: plan.event.id, workstream: input.workstream,
        ...(plan.profile && { profileId: plan.profile.id }),
        ...(plan.crossWorkstream && { sourceWorkstream: plan.sourceWorkstream }) };
    if (!plan.operations.length) return { ...result, status: 'unchanged', changed: false };
    await performTransactions(client, [{ doOperations: plan.operations, undoOperations: [] }]);
    await client.requestWrite('/api/sqlite/flushTransaction', {});
    const profileId = plan.profile?.id;
    const attributeIds = [plan.projection.id, ...(profileId ? [profileId] : [])];
    const [attrsById, actual] = await Promise.all([
        blockApi.batchGetBlockAttrs(client, attributeIds),
        blockApi.getBlockDOMs(client, [...plan.edits.keys()]),
    ]);
    const attrs = attrsById[plan.projection.id] ?? {};
    if (Object.entries(plan.patch).some(([key, value]) => attrs[key] !== value)
        || (plan.crossWorkstream && attrs[CURSOR_ATTR] !== plan.projection.attributes[CURSOR_ATTR])
        || (profileId && Object.entries(plan.versionPatch).some(([key, value]) => attrsById[profileId]?.[key] !== value))
        || [...plan.edits].some(([id, edit]) => actual[id]?.match(CONTENT_DOM)?.[2] !== edit.expected)) {
        fail('状态投影事务已提交，正文、事件游标或版本属性回读不一致；请核对现行状态。', 'readback_mismatch');
    }
    return { ...result, status: 'advanced', changed: true, changedBlockIds: plan.changedIds };
}

function entryDate(markdown: string): string | undefined {
    const lead = markdown.trimStart().replace(/^(?:[-*+] |\d+[.)] )/, '').replace(/^(?:\*{1,2}|\[|【|\u00a0| )+/u, '');
    const date = /^(\d{4})[-年](\d{1,2})[-月](\d{1,2})(?:日|(?=$|\D))/u.exec(lead);
    if (!date || /^(?:[\s*_）)】\]]*)(?:[-—–－~～]|至|到)\s*(?:[*_（(【\[]*)\d/u.test(lead.slice(date[0].length))) return;
    const iso = `${date[1]}-${date[2].padStart(2, '0')}-${date[3].padStart(2, '0')}`;
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === iso) return iso;
}

async function completionLists(client: SiYuanClient, projectionId: string): Promise<Child[]> {
    const items = await childBlocks(client, projectionId);
    const sections = ['recentDone', 'history'] as const;
    const groups = await Promise.all(sections.map(async (section) => {
        const matches = matchField(items, projectionLabels[section]);
        if (matches.length > 1) fail('最近完成或历史进展标签重复，须人工确认归档范围。');
        return matches[0] ? (await childBlocks(client, matches[0].id)).filter(block => sameType(block, 'l')) : [];
    }));
    return groups.flat();
}

async function locateMonthlyArchive(client: SiYuanClient, scope: Awaited<ReturnType<typeof readProgressScope>>, month: string) {
    const title = `项目进度归档｜${month}`;
    const result = await documentApi.resolveDocPath(client, scope.context.notebook, [title], scope.pageId);
    if (result.status === 'missing') return { title };
    if (result.status !== 'resolved' || !result.resolved || result.resolved.parentID !== scope.pageId || !BLOCK_ID.test(result.resolved.id)) fail('月度归档页不唯一或不在该项目进度页下。');
    const id = result.resolved.id;
    const children = await childBlocks(client, id);
    const list = children.find(child => sameType(child, 'l'));
    if (children.length !== 1 || !list || !BLOCK_ID.test(list.id)) fail('月度归档页布局与约定不符。');
    const items = await childBlocks(client, list.id);
    const attrs = await blockApi.getBlockAttrs(client, list.id);
    if (attrs[ARCHIVE_MONTH_ATTR] !== month || !items.length || items[0].markdown !== `- ${title}`) fail('已有同名页面，缺少可核对的归档登记；请人工核实。');
    return { title, id, listId: list.id, tailId: items.at(-1)!.id, items: items.map(item => item.id) };
}

async function archivePlan(client: SiYuanClient, permMgr: PermissionManager, input: Archive) {
    const scope = await readProgressScope(client, permMgr, input.projectId);
    const cut = new Date(Date.now() - 30 * DAY_MS).toISOString().slice(0, 10);
    const projections = scope.projections.filter(item => input.workstream === undefined || item.stream === input.workstream);
    if (new Set(projections.map(item => item.stream)).size !== projections.length) fail('存在重复工作线投影，不能自动选择归档范围。');
    if (input.workstream && !projections.length) fail('找不到指定工作线的状态投影。');
    const nested = (await Promise.all(projections.map(item => completionLists(client, item.id)))).flat();
    const direct: Child[] = [];
    const diagnostics: Array<{ code: string; message: string; blockIds?: string[]; count?: number }> = [];
    const scannedSections = ['projection_recent_done', 'projection_history'];
    const matchesMonth = (child: Child) => {
        const date = entryDate(child.markdown || child.content || '');
        return date !== undefined && date.startsWith(`${input.month}-`) && date < cut;
    };
    if (!input.workstream) {
        let inHistory = false;
        const reserved = new Set([...scope.projections, ...scope.stageLedgerLists].map(item => item.id));
        for (const child of scope.children) {
            if (sameType(child, 'h')) inHistory = child.content?.trim() === '历史进展';
            else if (inHistory && sameType(child, 'l') && !reserved.has(child.id)) direct.push(child);
        }
        scannedSections.push('top_level_history_lists');
        if (scope.stageLedgerLists.length === 1) {
            direct.push(scope.stageLedgerLists[0]);
            scannedSections.push('stage_ledger');
        } else if (scope.stageLedgerLists.length > 1) {
            diagnostics.push({ code: 'archive_stage_ledger_ambiguous', message: '发现多个阶段台账，须核对唯一台账后再纳入归档。', blockIds: scope.stageLedgerLists.map(item => item.id) });
        }
        const scanned = new Set(direct.map(item => item.id));
        const unclassified = scope.children.filter(child => (sameType(child, 'p') || sameType(child, 'l'))
            && !reserved.has(child.id) && !scanned.has(child.id) && matchesMonth(child));
        if (unclassified.length) diagnostics.push({ code: 'archive_unclassified_top_level_history',
            message: '这些顶层日期块未登记在历史归档范围内，请先核对归属，再移入明确的历史进展列表。',
            blockIds: unclassified.slice(0, ARCHIVE_ITEM_LIMIT).map(item => item.id), count: unclassified.length });
    }
    const sources = [];
    let totalCandidates = 0;
    let pending = ARCHIVE_ITEM_LIMIT;
    for (const list of [...nested, ...direct]) {
        const children = await childBlocks(client, list.id);
        const dated = children.filter(child => sameType(child, 'i') && matchesMonth(child));
        totalCandidates += dated.length;
        const chosen = dated.slice(0, pending);
        pending -= chosen.length;
        if (!chosen.length) continue;
        if (!BLOCK_ID.test(list.id) || chosen.some(child => !BLOCK_ID.test(child.id))) fail('不支持的历史子块 ID。');
        const attrs = await blockApi.getBlockAttrs(client, list.id);
        const indexIds = (attrs[ARCHIVE_ITEM_ATTR] || '').split(',').filter(Boolean);
        if (new Set(indexIds).size !== indexIds.length || indexIds.some(id => !BLOCK_ID.test(id) || !children.some(child => child.id === id))) fail('热区归档索引与其子块不一致。');
        sources.push({ listId: list.id, indexIds, children, chosen });
    }
    const archive = await locateMonthlyArchive(client, scope, input.month);
    const hotStateIds = new Set([...projections, ...direct].map(item => item.id));
    const hotZoneBytes = scope.children.filter(child => hotStateIds.has(child.id))
        .reduce((bytes, child) => bytes + Buffer.byteLength(child.markdown || '', 'utf8'), 0);
    if (!totalCandidates && hotZoneBytes > RECOMMENDED_MAX_HOT_ZONE_BYTES) {
        diagnostics.push({ code: 'archive_no_eligible_items_in_scanned_sections',
            message: '已扫描区域超过建议容量，本月没有单独标明日期且超过三十天的列表项。请根据扫描区段和旧格式提示核对原文。' });
    }
    return { scope, archive, sources, totalCandidates, hotZoneBytes, hotStateIds, scannedSections, diagnostics };
}

export async function readProjectArchiveWriteState(client: SiYuanClient, permMgr: PermissionManager, args: Record<string, unknown>) {
    const input = ProjectArchiveProgressSchema.parse(args);
    const plan = await archivePlan(client, permMgr, input);
    return {
        hash: archiveHash(input, plan),
        targetIds: [plan.scope.pageId, ...plan.sources.map(list => list.listId)],
        summary: { projectId: input.projectId, month: input.month, archivePageId: plan.archive.id ?? null,
            candidateCount: plan.totalCandidates, movingBlockIds: plan.sources.flatMap(list => list.chosen.map(item => item.id)),
            hotZoneBytes: plan.hotZoneBytes, recommendedMaxHotZoneBytes: RECOMMENDED_MAX_HOT_ZONE_BYTES,
            scannedSections: plan.scannedSections, diagnostics: plan.diagnostics },
    };
}

function archiveHash(input: Archive, plan: Awaited<ReturnType<typeof archivePlan>>): string {
    return hashWriteState({ projectId: input.projectId, pageId: plan.scope.pageId, hubId: plan.scope.hubId, archive: plan.archive, sources: plan.sources,
        totalCandidates: plan.totalCandidates, hotZoneBytes: plan.hotZoneBytes });
}

function archiveIndexDom(id: string, archiveId: string, month: string): string {
    return `<div data-node-id="${id}" data-type="NodeListItem" data-marker="*" data-subtype="u" class="li"><div class="protyle-action" draggable="true"><svg><use xlink:href="#iconDot"></use></svg></div><div data-node-id="${newBlockId()}" data-type="NodeParagraph" class="p"><div contenteditable="true" spellcheck="false">历史归档：${blockReference(archiveId, month)}</div></div></div>`;
}

export async function archiveProjectProgress(client: SiYuanClient, permMgr: PermissionManager, input: Archive, verifiedHash?: string) {
    const plan = await archivePlan(client, permMgr, input);
    if (verifiedHash && verifiedHash !== archiveHash(input, plan)) fail('归档范围在预检后变化，未执行写入。', 'state_changed');
    const status = { projectId: input.projectId, pageId: plan.scope.pageId, month: input.month,
        recommendedMaxHotZoneBytes: RECOMMENDED_MAX_HOT_ZONE_BYTES, scannedSections: plan.scannedSections, diagnostics: plan.diagnostics };
    const selectedIds = plan.sources.flatMap(source => source.chosen.map(child => child.id));
    if (!selectedIds.length) return { ...status, status: 'unchanged', changed: false, archivePageId: plan.archive.id ?? null, movedBlockIds: [], hotZoneBytes: plan.hotZoneBytes };
    let archive = plan.archive;
    if (!archive.id) {
        const parent = await documentApi.getDocIdentity(client, plan.scope.context.notebook, plan.scope.pageId);
        const { id } = await documentApi.createDocByParent(client, plan.scope.context.notebook, plan.scope.pageId, archive.title,
            `- ${archive.title}\n{: ${ARCHIVE_MONTH_ATTR}="${input.month}"}`, parent.revision);
        await client.requestWrite('/api/sqlite/flushTransaction', {});
        const refreshed = await archivePlan(client, permMgr, input);
        archive = refreshed.archive;
        if (archive.id !== id) fail('创建月度归档页后身份回读不一致。', 'readback_mismatch');
        if (archiveHash(input, { ...refreshed, archive: plan.archive }) !== archiveHash(input, plan)) {
            fail('已建立空白月度归档页。来源在此期间变化，请重新预检；历史条目尚未迁移。', 'readback_mismatch');
        }
    }
    const { id: archiveId, listId: archiveList, tailId } = archive;
    if (!archiveId || !archiveList || !tailId || !BLOCK_ID.test(tailId)) fail('归档列表缺少可确认的写入锚点。');
    const operations: TransactionOperation[] = [];
    const indexIds = new Map<string, string>();
    let previousID = tailId;
    for (const source of plan.sources) {
        const index = source.children.find(child => source.indexIds.includes(child.id) && child.markdown?.includes(`((${archiveId}`));
        if (!index) {
            const id = newBlockId();
            indexIds.set(source.listId, id);
            operations.push({ action: 'appendInsert', parentID: source.listId, data: archiveIndexDom(id, archiveId, input.month) });
            operations.push({ action: 'setAttrs', id: source.listId, data: JSON.stringify({ [ARCHIVE_ITEM_ATTR]: [...source.indexIds, id].join(',') }) });
        } else indexIds.set(source.listId, index.id);
        for (const item of source.chosen) {
            operations.push({ action: 'move', id: item.id, previousID });
            previousID = item.id;
        }
    }
    await performTransactions(client, [{ doOperations: operations, undoOperations: [] }]);
    await client.requestWrite('/api/sqlite/flushTransaction', {});
    const actual = await childBlocks(client, archiveList);
    const actualById = new Map(actual.map(item => [item.id, item]));
    for (const source of plan.sources) {
        const sourceIds = new Set(source.chosen.map(child => child.id));
        const after = await childBlocks(client, source.listId);
        const indexId = indexIds.get(source.listId)!;
        const unchanged = after.filter(item => item.id !== indexId);
        const expected = source.children.filter(item => !sourceIds.has(item.id) && item.id !== indexId);
        if (hashWriteState(expected) !== hashWriteState(unchanged)
            || !after.some(item => item.id === indexId && item.markdown?.includes(`((${archiveId}`))
            || source.chosen.some(item => actualById.get(item.id)?.markdown !== item.markdown)) fail('归档事务已提交，条目、原列表或索引回读不一致；请先核对。', 'readback_mismatch');
    }
    const currentPage = await childBlocks(client, plan.scope.pageId);
    const hotZoneBytes = currentPage.filter(child => plan.hotStateIds.has(child.id)).reduce((bytes, child) => bytes + Buffer.byteLength(child.markdown || '', 'utf8'), 0);
    return { ...status, status: 'archived', changed: true, archivePageId: archiveId, movedBlockIds: selectedIds, hotZoneBytes,
        remainingCandidates: plan.totalCandidates - selectedIds.length, indexBlockIds: [...indexIds.values()] };
}
