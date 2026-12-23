#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finalizeLiteratureIngest, writeLiteratureRecord } from './finalize-literature-ingest.mjs';
import { ensureZoteroItem } from './register-literature-zotero.mjs';
import { projectRecord, synchronizeCatalogCells } from './sync-literature-catalog.mjs';
import { translateLiterature } from './translate-literature.mjs';
import { mcpConnection } from './tag-literature-roles.mjs';
import { assertMarkdownTablesMatch, convertLiteratureTables } from './pandoc-grid-table.mjs';
import { lintMarkdown } from './markdown-lint.mjs';

const runLocal = promisify(execFile);
const idPattern = /^\d{14}-[a-z0-9]{7}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const digest = data => createHash('sha256').update(data).digest('hex');
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const normalizeDoi = value => String(value ?? '').trim().toLowerCase().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi\s*:\s*)/, '');

async function save(file, value) {
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    await rename(temp, file);
}

async function loadReceipt(file) {
    try { return await json(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function normalizeText(text) {
    return text.normalize('NFKC').replace(/\{:[^\n]*\}/g, '').replace(/<br\s*\/?>/gi, ' ')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

async function readNestedTables(call, blocks) {
    const tables = [];
    for (const block of blocks) {
        if (block.type === 't') tables.push(block);
        if (!['l', 'i', 'b', 's'].includes(block.type)) continue;
        if (!idPattern.test(block.id)) throw Error('原生容器块缺少标识');
        for (let page = 1; ; page += 1) {
            const children = await call('block', { action: 'get_children', id: block.id, page, pageSize: 200 });
            if (!Array.isArray(children.data)) throw Error('未能回读原生容器块');
            tables.push(...await readNestedTables(call, children.data));
            if (!children.hasNextPage) break;
        }
    }
    return tables;
}

async function verifyDocument(call, documentId, body, sourceSha256, existingBinding, previousDigest) {
    const raw = await call('block', { action: 'get_kramdown', id: documentId });
    if (typeof raw.kramdown !== 'string') throw Error('无法回读思源正文');
    if (!existingBinding && !raw.kramdown.includes(`原始MD SHA-256：${sourceSha256}`)) throw Error('同名文档缺少本次原文指纹');
    const normalized = normalizeText(raw.kramdown);
    const bodyDigest = digest(raw.kramdown.replace(/\{:[^\n]*\}/g, '').replace(/\s+/g, ' ').trim());
    if (previousDigest && previousDigest !== bodyDigest) throw Error('思源正文在既有登记后变化，需核对版本');
    const paragraphs = body.split(/\n\s*\n/).map(normalizeText).filter(part => part.length >= 48);
    const anchors = [...new Set([paragraphs[0]?.slice(0, 48), paragraphs[Math.floor(paragraphs.length / 2)]?.slice(0, 48), paragraphs.at(-1)?.slice(-48)])];
    if (!paragraphs.length || !anchors.every(anchor => normalized.includes(anchor)) || normalized.length < normalizeText(body).length * 0.9) {
        throw Error('思源回读与原文首、中、尾锚点或长度不符');
    }
    const expectedTables = assertMarkdownTablesMatch(body, raw.kramdown);
    if (expectedTables) {
        const result = await call('document', { action: 'get_child_blocks', id: documentId });
        if (!Array.isArray(result.value)) throw Error('未能回读原生表格块');
        let tables = result.value.filter(block => block.type === 't');
        if (tables.length < expectedTables) tables = await readNestedTables(call, result.value);
        const contents = await Promise.all(tables.map(async ({ id }) => {
            if (!idPattern.test(id)) throw Error('原生表格块缺少标识');
            const { kramdown } = await call('block', { action: 'get_kramdown', id });
            if (typeof kramdown !== 'string') throw Error('原生表格块未返回完整内容');
            return kramdown;
        }));
        assertMarkdownTablesMatch(body, contents.join('\n\n'));
    }
    return bodyDigest;
}

async function intakeDocument(call, project, row, body, entry, persist, execute) {
    const title = row.siyuanTitle ?? row.zoteroItem.title;
    const existingBinding = row.documentId && row.documentId === entry.avDocumentId;
    if (entry.documentId) {
        const resolved = await call('document', { action: 'lookup', id: entry.documentId, include: ['id', 'identity'] });
        if (resolved.identity?.id !== entry.documentId || resolved.identity.notebook !== project.siyuan.notebook) throw Error('既有正文不属于指定笔记本');
        entry.bodyDigest = await verifyDocument(call, entry.documentId, body, row.sourceSha256, existingBinding, entry.bodyDigest);
        return entry.documentId;
    }
    const lookup = () => call('document', { action: 'lookup', notebook: project.siyuan.notebook,
        ...(project.siyuan.parentID ? { parentID: project.siyuan.parentID } : {}), segments: [title] });
    let result = await lookup();
    if (result.status === 'resolved' && idPattern.test(result.id)) {
        entry.bodyDigest = await verifyDocument(call, result.id, body, row.sourceSha256, false, entry.bodyDigest);
        entry.documentId = result.id;
        if (execute) await persist();
        return result.id;
    }
    if (result.status !== 'missing') throw Error('同名思源文档存在歧义或索引暂不可用');
    if (entry.createRequested) throw Error('此前创建结果待核，暂未发现文档');
    if (!execute) return null;
    const args = { action: 'create', notebook: project.siyuan.notebook, parentID: project.siyuan.parentID,
        title, icon: '1f4c4', markdown: `原始MD SHA-256：${row.sourceSha256}\n\n${body}` };
    const pre = await call('document', { ...args, validateOnly: true });
    if (!pre.issuedRequestId) throw Error('未取得创建文档预检凭据');
    result = await lookup();
    if (result.status !== 'missing') throw Error('文档位置在预检期间变化');
    const credentials = { requestId: pre.issuedRequestId };
    if (pre.preconditionField) {
        const alias = pre.preconditionField.replace(/^expected([A-Z])/, (_, c) => c.toLowerCase());
        const credential = pre[pre.preconditionField] ?? pre[alias];
        if (!credential) throw Error('未取得创建文档前置条件');
        credentials[pre.preconditionField] = credential;
    }
    entry.createRequested = true;
    await persist();
    const created = await call('document', { ...args, ...credentials });
    if (!idPattern.test(created.id)) throw Error('创建响应缺少可对账的文档标识');
    entry.documentId = created.id;
    await persist();
    entry.bodyDigest = await verifyDocument(call, entry.documentId, body, row.sourceSha256, false, entry.bodyDigest);
    await persist();
    return entry.documentId;
}

function validate(project, manifest) {
    for (const value of [project.name, manifest.batchId]) {
        if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 128 || /[\r\n]/.test(value))) throw Error('项目名称和批次标识须为非空单行文本');
    }
    const target = project.siyuan;
    if (!idPattern.test(target?.avID) || !idPattern.test(target?.notebook)
        || !(target.parentID === null || idPattern.test(target.parentID))) throw Error('项目须指定 AV、笔记本和父文档标识');
    if (project.notebooklm && (typeof project.notebooklm.notebookTitle !== 'string' || !project.notebooklm.notebookTitle.trim()
        || project.notebooklm.notebookId && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(project.notebooklm.notebookId))) throw Error('云端笔记本配置无效');
    if (!Array.isArray(manifest.papers) || !manifest.papers.length) throw Error('批次清单缺少论文');
    const hashes = new Set(), titles = new Set(), dois = new Set(), keys = new Set(), docs = new Set();
    for (const row of manifest.papers) {
        if (row.sourceVersion !== undefined && (typeof row.sourceVersion !== 'string' || !row.sourceVersion.trim() || row.sourceVersion.length > 512 || /[\r\n]/.test(row.sourceVersion))) throw Error('正文版本须为非空单行文本');
        if (row.workId !== undefined && (typeof row.workId !== 'string' || !row.workId.trim() || row.workId.length > 512 || /[\r\n]/.test(row.workId))) throw Error('作品编号须为非空单行文本');
        const title = row.siyuanTitle ?? row.zoteroItem?.title;
        const doi = normalizeDoi(row.zoteroItem?.DOI);
        if (typeof row.zoteroItem?.title !== 'string' || !row.zoteroItem.title.trim() || typeof title !== 'string' || !title.trim() || title.length > 512 || /[\r\n]/.test(title)
            || typeof row.sourcePath !== 'string' || !path.isAbsolute(row.sourcePath) || path.extname(row.sourcePath).toLowerCase() !== '.md'
            || row.pdfSha256 !== undefined && (typeof row.pdfSha256 !== 'string' || !shaPattern.test(row.pdfSha256))
            || row.pdfPath !== undefined && (!row.pdfSha256 || typeof row.pdfPath !== 'string' || !path.isAbsolute(row.pdfPath) || path.extname(row.pdfPath).toLowerCase() !== '.pdf')
            || !shaPattern.test(row.sourceSha256) || row.documentId && !idPattern.test(row.documentId)
            || row.zoteroKey && !/^[A-Z0-9]{8}$/.test(row.zoteroKey) || row.sourceId && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(row.sourceId)) throw Error('批次论文格式无效');
        if ((row.adoptUploadPath !== undefined || row.adoptUploadSha256 !== undefined) &&
            (!row.sourceId || !path.isAbsolute(row.adoptUploadPath ?? '') || !shaPattern.test(row.adoptUploadSha256))) {
            throw Error('历史上传副本需要来源标识、绝对路径和 SHA-256');
        }
        if (hashes.has(row.sourceSha256) || titles.has(title) || doi && dois.has(doi) || row.zoteroKey && keys.has(row.zoteroKey)
            || row.documentId && docs.has(row.documentId)) throw Error('批次存在重复正文、标题或书目身份');
        hashes.add(row.sourceSha256); titles.add(title);
        if (doi) dois.add(doi);
        if (row.zoteroKey) keys.add(row.zoteroKey);
        if (row.documentId) docs.add(row.documentId);
    }
}

function localFields(row) {
    const projected = projectRecord(row.zoteroItem);
    delete projected['Zotero 键'];
    if (row.sourceVersion) projected['正文版本'] = row.sourceVersion;
    projected.DOI = normalizeDoi(projected.DOI);
    if (projected.DOI && !/^10\.\d{4,9}\/\S+$/.test(projected.DOI)) throw Error('本地书目 DOI 格式无效');
    if (Object.values(projected).some(value => typeof value !== 'string')) throw Error('本地书目字段应为文本');
    return Object.fromEntries(Object.entries(projected).filter(([, value]) => value.trim()));
}

export async function ingestLiteratureBatch({ project, manifest, mcpSettings, zoteroConfig, receiptFile, execute = false, localOnly = false,
    call, ensure = ensureZoteroItem, upload, translate = translateLiterature }) {
    if (manifest.localOnly !== undefined && typeof manifest.localOnly !== 'boolean') throw Error('localOnly 须为布尔值');
    localOnly ||= manifest.localOnly === true;
    if (localOnly) {
        // 只在本机登记，清单不能通过已有的云端或翻译配置触发外部操作。
        project = { name: project.name, siyuan: project.siyuan };
        if (Array.isArray(manifest.papers)) manifest = { ...manifest, papers: manifest.papers.map(row => {
            if (row.metadata && row.zoteroItem) throw Error('本地书目只填 metadata 或 zoteroItem 之一');
            return { ...row, zoteroItem: row.metadata ?? row.zoteroItem };
        }) };
    }
    validate(project, manifest);
    const sourceBodies = [];
    for (const row of manifest.papers) {
        const bytes = await readFile(row.sourcePath);
        if (digest(bytes) !== row.sourceSha256) throw Error('源 Markdown 已变化：' + row.sourcePath);
        if (row.pdfPath) {
            const hash = createHash('sha256');
            for await (const chunk of createReadStream(row.pdfPath)) hash.update(chunk);
            if (hash.digest('hex') !== row.pdfSha256) throw Error('PDF 哈希与登记值不一致');
        }
        const { markdown: source, count: htmlTables, figureTables } = convertLiteratureTables(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const diagnostics = lintMarkdown(source);
        const issue = diagnostics.find(diagnostic => diagnostic.severity === 'error');
        if (issue) {
            const counts = 'expectedColumns' in issue ? `预期 ${issue.expectedColumns} 列，实际 ${issue.actualColumns} 列。` : '';
            throw Object.assign(Error(`警告：${issue.hint}（${row.sourcePath}，${htmlTables || figureTables ? '转换后' : '原始'} Markdown 第 ${issue.line} 行第 ${issue.column} 列）。整批停止录入。${counts}\n${issue.snippet}`),
                { sourcePath: row.sourcePath, diagnostics });
        }
        sourceBodies.push({ row, source, htmlTables, figureTables });
    }
    const { notebook, parentID, avID } = project.siyuan;
    const cloudTarget = project.notebooklm;
    const scopeHash = digest(JSON.stringify({ siyuan: [notebook, parentID, avID],
        notebooklm: cloudTarget ? [cloudTarget.notebookId, cloudTarget.notebookTitle, cloudTarget.profile] : null,
        gateway: [mcpSettings.host, mcpSettings.port], ...(localOnly ? { localOnly, project: project.name } : { zotero: zoteroConfig.baseUrl }) }));
    const receipt = await loadReceipt(receiptFile) ?? { version: 1, scopeHash, papers: {} };
    if (receipt.version !== 1 || receipt.scopeHash !== scopeHash) throw Error('收据绑定不同项目、网关或文库');
    const persist = async () => { if (execute) await save(receiptFile, receipt); };
    const boot = await call('system', { action: 'bootstrap' });
    if (execute && boot.writeSafety?.strictMode !== true) throw Error('入库需要启用思源严格写入');
    const initial = await call('av', { action: 'get', id: project.siyuan.avID });
    const cols = new Map(initial.av?.keyValues?.map(column => [column.key.name, column]) ?? []);
    const primary = [...cols.values()].find(column => column.key.type === 'block');
    const required = localOnly ? ['题名', '原文哈希'] : ['题名', '原文哈希', 'Zotero 键'];
    if (!primary || required.some(name => cols.get(name)?.key.type !== 'text')) throw Error('AV 缺少绑定主键或必要文本列');
    if (initial.av.keyValues.length !== cols.size) throw Error('AV 存在重名列');
    const cell = (name, rowID) => cols.get(name)?.values?.find(value => value.blockID === rowID)?.text?.content ?? '';
    const prepared = [];
    // 先检查整个清单的已登记身份，再产生任何外部写入。
    for (const { row, source, htmlTables, figureTables } of sourceBodies) {
        if (row.adoptUploadPath && digest(await readFile(row.adoptUploadPath)) !== row.adoptUploadSha256) throw Error('历史上传副本已变化');
        const body = source
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, '[原文图像位置：$1；参见原始 PDF]')
            .replace(/<img\b[^>]*>/gi, '[原文图像位置；参见原始 PDF]');
        if (!body.trim() || normalizeText(body).length < 48) throw Error('正文太短：' + row.sourcePath);
        const entry = receipt.papers[row.sourceSha256] ?? {};
        const matches = (primary.values ?? []).filter(v => cell('原文哈希', v.blockID) === row.sourceSha256
            || (row.documentId || entry.documentId) && v.block?.id === (row.documentId || entry.documentId)
            || row.zoteroKey && cell('Zotero 键', v.blockID) === row.zoteroKey
            || row.zoteroItem.DOI && normalizeDoi(cell('DOI', v.blockID)) === normalizeDoi(row.zoteroItem.DOI));
        if (matches.length > 1 || matches.some(v => !idPattern.test(v.block?.id) || cell('原文哈希', v.blockID) !== row.sourceSha256
            && !(entry.documentId === v.block.id && entry.bodyDigest && !entry.avVerified && !cell('原文哈希', v.blockID)))) {
            throw Error('AV 已登记该身份的另一版本或重复行');
        }
        const bound = matches[0];
        if (localOnly && row.zoteroKey && (!bound || cell('Zotero 键', bound.blockID) !== row.zoteroKey)) throw Error('本地模式不能新登记未经核验的 Zotero 键');
        const metadata = { ...(localOnly ? localFields(row) : {}), ...(row.pdfSha256 ? { PDF哈希: row.pdfSha256 } : {}),
            ...(row.workId ? { 作品编号: row.workId } : {}) };
        const doi = normalizeDoi(row.zoteroItem.DOI);
        const version = row.sourceVersion ?? metadata['正文版本'];
        if (entry.doi && doi && entry.doi !== doi || entry.sourceVersion && version && entry.sourceVersion !== version
            || entry.pdfSha256 && row.pdfSha256 && entry.pdfSha256 !== row.pdfSha256
            || entry.workId && row.workId && entry.workId !== row.workId) throw Error('收据与本次书目或版本冲突');
        for (const [name, value] of Object.entries({ ...metadata, '正文版本': version })) {
            if (!value) continue;
            if (cols.has(name) && cols.get(name).key.type !== 'text') throw Error('目录字段须是文本列：' + name);
            const previous = bound && cell(name, bound.blockID);
            if (previous && previous !== value && (name !== 'DOI' || normalizeDoi(previous) !== doi)) {
                throw Error('目录书目或版本冲突，请先核对：' + name);
            }
        }
        const documentId = entry.documentId ?? row.documentId ?? bound?.block?.id;
        const zoteroKey = entry.zoteroKey ?? row.zoteroKey ?? (bound ? cell('Zotero 键', bound.blockID) : '') ?? '';
        if ([entry.documentId, row.documentId, bound?.block?.id].some(id => id && id !== documentId)
            || [entry.zoteroKey, row.zoteroKey, bound && cell('Zotero 键', bound.blockID)].some(key => key && key !== zoteroKey)
            || entry.sourceId && row.sourceId && entry.sourceId !== row.sourceId) throw Error('收据与现有绑定冲突');
        Object.assign(entry, { documentId, zoteroKey: zoteroKey || undefined, avDocumentId: bound?.block?.id });
        const checked = { ...row, documentId, zoteroKey: entry.zoteroKey };
        await intakeDocument(call, project, checked, body, entry, persist, false);
        const plan = localOnly ? { key: entry.zoteroKey ?? null }
            : await ensure(zoteroConfig, { ...checked, createRequested: entry.zoteroCreateRequested }, { execute: false });
        if (plan.key && bound && cell('Zotero 键', bound.blockID) && cell('Zotero 键', bound.blockID) !== plan.key) throw Error('已登记的 Zotero 键不一致');
        prepared.push({ row: checked, body, entry, plan, metadata, htmlTables, figureTables });
    }
    if (!execute) return { mode: '预览', localOnly, papers: prepared.map(({ row, entry, plan, metadata, htmlTables, figureTables }) => ({ sourcePath: row.sourcePath, htmlTables, figureTables,
        sourceSha256: row.sourceSha256, sourceVersion: row.sourceVersion ?? metadata['正文版本'], pdfSha256: row.pdfSha256,
        pdfHashChecked: Boolean(row.pdfPath), workId: row.workId,
        operation: entry.documentId ? entry.avDocumentId ? '回读已绑定正文' : '绑定已有正文' : '新增正文',
        documentId: entry.documentId ?? null, zoteroKey: plan.key, cloudRequested: Boolean(project.notebooklm), translationRequested: project.translation?.mode === 'automatic' })) };

    const sources = [], outcomes = [];
    for (const { row, body, entry, plan, metadata, htmlTables, figureTables } of prepared) {
        receipt.papers[row.sourceSha256] = entry;
        Object.assign(entry, { sourcePath: row.sourcePath, htmlTables, figureTables, title: row.zoteroItem.title, doi: normalizeDoi(row.zoteroItem.DOI) || entry.doi,
            sourceVersion: row.sourceVersion ?? metadata['正文版本'] ?? entry.sourceVersion,
            pdfSha256: row.pdfSha256 ?? entry.pdfSha256, pdfHashChecked: Boolean(row.pdfPath), workId: row.workId ?? entry.workId });
        try {
            const documentId = await intakeDocument(call, project, row, body, entry, persist, true);
            const registered = localOnly ? { data: row.zoteroItem } : await ensure(zoteroConfig, { ...row, zoteroKey: entry.zoteroKey ?? plan.key ?? undefined, createRequested: entry.zoteroCreateRequested }, {
                execute: true, checkpoint: async key => { entry.zoteroKey = key; await persist(); },
                beforeCreate: async () => { entry.zoteroCreateRequested = true; await persist(); },
            });
            if (!localOnly && (!registered.key || !registered.data)) throw Error('未确认 Zotero 条目');
            const current = await call('av', { action: 'get', id: avID });
            const titleColumn = current.av.keyValues.find(column => column.key.name === '题名');
            const boundRow = current.av.keyValues.find(column => column.key.type === 'block')?.values?.find(value => value.block?.id === documentId)?.blockID;
            const currentTitle = titleColumn?.values?.find(value => value.blockID === boundRow)?.text?.content;
            const fields = { '题名': currentTitle || registered.data.title, '原文哈希': row.sourceSha256, ...metadata,
                ...(localOnly ? {} : { 'Zotero 键': registered.key }),
                '来源MD绝对路径': row.sourcePath, '全文状态': '转换全文已回读；学术证据未自动核定',
                ...(project.name ? { '所属项目': project.name } : {}), ...(manifest.batchId ? { '导入批次': manifest.batchId } : {}) };
            for (const name of Object.keys(fields)) {
                const column = current.av.keyValues.find(column => column.key.name === name);
                if (column) {
                    // 入库元信息只补空，不覆盖已有项目、批次、路径或更强的人工核定状态。
                    const existing = column.values?.find(value => value.blockID === boundRow)?.text?.content;
                    if (existing && name === 'DOI' && normalizeDoi(existing) === normalizeDoi(fields[name])) fields[name] = existing;
                    if (existing && !Object.hasOwn(metadata, name) && !['原文哈希', 'Zotero 键'].includes(name)) fields[name] = existing;
                    continue;
                }
                await writeLiteratureRecord(call, 'av', { action: 'add_column', avID, keyName: name, keyType: 'text' }, async () => {
                    const live = await call('av', { action: 'get', id: avID });
                    if (live.av.keyValues.some(column => column.key.name === name)) throw Error('目录列在预检期间变化，请续跑对账');
                });
            }
            const result = await finalizeLiteratureIngest(call, { documentId, avID, fields }, true);
            entry.rowID = result.rowID;
            entry.avDocumentId = documentId;
            if (!localOnly) entry.catalogSync ??= {};
            await persist();
            if (!localOnly) await synchronizeCatalogCells({ avID, records: [{ documentId, zoteroKey: registered.key, sourceVersion: row.sourceVersion }],
                readAv: () => call('av', { action: 'get', id: avID }),
                readItems: async () => {
                    const latest = await ensure(zoteroConfig, { ...row, zoteroKey: registered.key }, { execute: false });
                    return new Map([[registered.key, latest.data]]);
                },
                avWrite: (args, verify = async () => {}) => writeLiteratureRecord(call, 'av', args, verify),
                report: entry.catalogSync, persist,
            });
            entry.bodyDigest = await verifyDocument(call, documentId, body, row.sourceSha256, Boolean(entry.avDocumentId), entry.bodyDigest);
            entry.avVerified = true;
            entry.rowID = result.rowID;
            entry.localState = '已回读';
            delete entry.localError;
            const sourceId = entry.sourceId ?? row.sourceId;
            sources.push({ documentId, sourcePath: row.sourcePath, sourceSha256: row.sourceSha256, ...(sourceId ? { sourceId } : {}),
                ...(row.adoptUploadPath ? { adoptUploadPath: row.adoptUploadPath, adoptUploadSha256: row.adoptUploadSha256 } : {}) });
            outcomes.push({ sourceSha256: row.sourceSha256, documentId, rowID: entry.rowID, zoteroKey: entry.zoteroKey, local: '已回读',
                workId: entry.workId, sourceVersion: entry.sourceVersion, pdfSha256: entry.pdfSha256, pdfHashChecked: entry.pdfHashChecked });
        } catch (error) {
            if (error.code === 'zotero_not_created') entry.zoteroCreateRequested = false;
            entry.localState = '待对账';
            entry.localError = error.message;
            outcomes.push({ sourceSha256: row.sourceSha256, local: '待对账', error: error.message });
        }
        await persist();
    }
    let cloud;
    if (project.notebooklm && sources.length) {
        const cloudFile = receiptFile + '.notebooklm.json';
        const previous = await loadReceipt(cloudFile);
        const notebookId = project.notebooklm.notebookId ?? receipt.notebookId ?? previous?.notebookId;
        if ([receipt.notebookId, previous?.notebookId].some(id => id && id !== notebookId)) throw Error('NotebookLM 收据目标不一致');
        let error;
        try { await upload({ ...project.notebooklm, ...(notebookId ? { notebookId } : {}), sources }, cloudFile); } catch (reason) { error = reason.message; }
        const remote = await loadReceipt(cloudFile);
        if (remote?.notebookId) receipt.notebookId = remote.notebookId;
        const confirmed = new Map((remote?.sources ?? []).filter(source => source.verified === true).map(source => [source.documentId, source]));
        let verified = 0;
        for (const source of sources) {
            const stored = confirmed.get(source.documentId);
            if (stored?.sourceSha256 !== source.sourceSha256 || !stored.sourceId) continue;
            receipt.papers[source.sourceSha256].sourceId = stored.sourceId;
            verified += 1;
        }
        cloud = { notebookId: remote?.notebookId ?? null, scopePath: cloudFile, verified, pending: sources.length - verified, ...(error ? { error } : {}) };
        await persist();
    }
    if (project.translation?.mode === 'automatic') {
        for (const item of outcomes.filter(row => row.local === '已回读')) {
            try {
                item.translation = await translate(call, { documentId: item.documentId, notebook, avID, settings: project.translation });
            } catch (error) {
                item.translationError = error.message;
            }
        }
    }
    const complete = outcomes.every(item => item.local === '已回读' && !item.translationError)
        && (!project.notebooklm || cloud?.pending === 0 && !cloud.error);
    return { mode: '执行', localOnly, complete, outcomes, ...(cloud ? { cloud } : {}) };
}

function serviceEnvironment(...hiddenKeys) {
    const env = { ...process.env };
    for (const key of hiddenKeys.filter(Boolean)) delete env[key];
    return env;
}

async function checkLocalRuntime(profile, { requireZotero = false, checkManual = false } = {}) {
    const status = { zotero: '密钥未配置', notebooklm: '未启用', translation: '手动模式' };
    const { zotero, notebooklm, translation } = profile;
    if (zotero?.apiKeyEnv && process.env[zotero.apiKeyEnv]) status.zotero = '本机已提供密钥';
    else if (requireZotero) throw Error('当前桌面进程未提供 Zotero 密钥');
    if (notebooklm?.enabled) {
        try {
            await runLocal(notebooklm.python || 'python3', ['-c', 'from notebooklm_tools.cli.utils import get_client'],
                { timeout: 8000, windowsHide: true, env: serviceEnvironment(zotero?.apiKeyEnv, translation?.apiKeyEnv) });
        } catch { throw Error('配置的 Python 无法加载 NotebookLM 客户端'); }
        status.notebooklm = '本机客户端可用；登录和目标笔记本将在上传时验证';
    }
    if (translation?.mode === 'automatic' || checkManual && translation?.configPath) {
        if (!path.isAbsolute(translation.configPath ?? '')) throw Error('mdtx 配置须使用绝对路径');
        try {
            await readFile(translation.configPath);
            await runLocal(translation.executable, ['--help'], { timeout: 8000, windowsHide: true, env: serviceEnvironment(zotero?.apiKeyEnv) });
        } catch { throw Error('无法读取 mdtx 配置或启动 mdtx 命令'); }
        if (translation.apiKeyEnv && !process.env[translation.apiKeyEnv]) throw Error('当前桌面进程未提供翻译模型密钥');
        status.translation = '本机命令和配置可用；未调用模型';
    }
    return status;
}

function parse(argv) {
    const options = {};
    for (let i = 0; i < argv.length; i += 1) {
        const flag = argv[i];
        if (flag === '--execute') options.execute = true;
        else if (flag === '--local-only') options.localOnly = true;
        else if (flag === '--desktop') options.desktop = true;
        else if (flag === '--check-runtime') options.checkRuntime = true;
        else if (['--project', '--manifest', '--mcp-settings', '--zotero-config', '--receipt', '--python', '--profile'].includes(flag) && argv[i + 1]) options[flag.slice(2)] = argv[++i];
        else throw Error('未知参数或缺少参数值：' + flag);
    }
    if (options.checkRuntime && (!options.desktop || options.execute)) throw Error('运行环境检查只支持桌面只读模式');
    if (!options.checkRuntime && (!options.manifest || !options.receipt)) throw Error('须指定批次清单与项目收据');
    if (!options.desktop && (!options['mcp-settings'] || !options.profile && !options.project)) {
        throw Error('须指定思源连接配置，并选择文献设置或项目配置');
    }
    if ((options.desktop || options.profile) && (options.project || options['zotero-config'])) throw Error('不能混用两个项目配置来源');
    return options;
}

async function main(argv) {
    const options = parse(argv);
    let project, mcpSettings, zoteroConfig, cloudEnvironment;
    const manifest = options.checkRuntime ? null : await json(options.manifest);
    const localOnly = options.localOnly || manifest?.localOnly === true;
    if (options.desktop || options.profile) {
        let profile;
        if (options.desktop) {
            let input = '';
            for await (const chunk of process.stdin) input += chunk;
            ({ profile, mcpSettings } = JSON.parse(input));
        } else {
            [profile, mcpSettings] = await Promise.all([options.profile, options['mcp-settings']].map(json));
        }
        const { siyuan, zotero, notebooklm, translation } = profile;
        if (options.checkRuntime) {
            console.log(JSON.stringify(await checkLocalRuntime(profile, { checkManual: true })));
            return;
        }
        if (!localOnly) {
            if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(zotero?.apiKeyEnv ?? '')) throw Error('Zotero 密钥环境变量名无效');
            if (zotero.apiKeyEnv === translation?.apiKeyEnv) throw Error('Zotero 与翻译模型的密钥变量不能相同');
            await checkLocalRuntime(profile, { requireZotero: true });
            cloudEnvironment = serviceEnvironment(zotero.apiKeyEnv, translation?.apiKeyEnv);
            zoteroConfig = { baseUrl: zotero.baseUrl, apiKey: process.env[zotero.apiKeyEnv] };
            delete process.env[zotero.apiKeyEnv];
        }
        project = { siyuan, translation, ...(profile.projectName ? { name: profile.projectName } : {}), ...(notebooklm?.enabled ? { notebooklm: {
            notebookTitle: notebooklm.notebookTitle,
            ...(notebooklm.notebookId ? { notebookId: notebooklm.notebookId } : {}),
            ...(notebooklm.profile ? { profile: notebooklm.profile } : {}),
        } } : {}) };
        options.python ??= notebooklm?.python;
    } else {
        [project, mcpSettings] = await Promise.all([options.project, options['mcp-settings']].map(json));
        if (!localOnly) {
            if (!options['zotero-config']) throw Error('请提供 Zotero 配置或显式选择 --local-only');
            zoteroConfig = await json(options['zotero-config']);
        }
    }
    const receiptFile = path.resolve(options.receipt);
    const lockFile = receiptFile + '.lock';
    const lock = options.execute ? await open(lockFile, 'wx', 0o600) : null;
    try {
        if (lock) await lock.writeFile(String(process.pid) + '\n');
        let connection;
        const call = async (tool, args) => (await (connection ??= mcpConnection(mcpSettings)))(tool, args);
        const upload = async (request, cloudFile) => {
            const requestFile = receiptFile + '.notebooklm-request.json';
            await save(requestFile, request);
            await new Promise((resolve, reject) => {
                const child = spawn(options.python ?? 'python3', [fileURLToPath(new URL('./upload-notebooklm-literature.py', import.meta.url)),
                    '--request', requestFile, '--receipt', cloudFile, '--execute'], { stdio: ['ignore', 'ignore', 'inherit'], env: cloudEnvironment });
                child.on('error', reject);
                child.on('exit', code => code === 0 ? resolve() : reject(Error('NotebookLM 上传或回读未完成')));
            });
        };
        const result = await ingestLiteratureBatch({ project, manifest, mcpSettings, zoteroConfig, receiptFile, execute: options.execute, localOnly, call, upload });
        console.log(JSON.stringify(result, null, 2));
        if (result.complete === false) process.exitCode = 1;
    } finally {
        if (lock) { await lock.close(); await unlink(lockFile); }
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
    try { await main(process.argv.slice(2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
