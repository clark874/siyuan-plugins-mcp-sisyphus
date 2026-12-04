import type { SiYuanClient } from '../../api/client';
import * as blockApi from '../../api/block';
import type { PermissionManager } from '../../core/permissions';
import { BlockPatchTableSchema } from '../../core/types';
import { hashWriteState } from '../../core/write-safety-hash';
import { ensurePermissionForDocumentId } from '../internal/context';
import { compareInlineReadback, hasDynamicReadbackRefs } from '../internal/inline-readback';
import { decodeHtml, escapeHtml } from '../internal/kramdown-safe';
import { normalizeMarkdownInputRefs } from '../internal/markdown-input';
import { createSemanticError } from '../internal/validation';

type Input = ReturnType<typeof BlockPatchTableSchema.parse>;
type Span = { start: number; end: number; value: string };
type Cell = { opening: string; inner: Span };
type Row = { html: string; start: number; cells: Cell[] };

function reject(message: string): never {
    throw createSemanticError('invalid_arguments', message);
}

function parseRows(html: string, offset: number, cellTag: 'th' | 'td'): Row[] {
    const rowPattern = /(<tr\b[^>]*>)([\s\S]*?)<\/tr>/gu;
    const cellPattern = new RegExp(`(<${cellTag}\\b[^>]*>)([\\s\\S]*?)<\\/${cellTag}>`, 'gu');
    if (html.replace(rowPattern, '').trim()) reject('表格存在无法识别的行结构。');
    return Array.from(html.matchAll(rowPattern), match => {
        const [raw, opening, body] = match;
        if (body.replace(cellPattern, '').trim()) reject('表格存在无法识别的单元格结构。');
        const start = offset + match.index;
        return {
            html: raw,
            start,
            cells: Array.from(body.matchAll(cellPattern), match => {
                if (/\b(?:rowspan|colspan)=/u.test(match[1])) reject('合并单元格的表格暂不支持局部更新。');
                const cellStart = start + opening.length + match.index + match[1].length;
                return { opening: match[1], inner: { start: cellStart, end: cellStart + match[2].length, value: match[2] } };
            }),
        };
    });
}

function parseTable(dom: string, id: string) {
    const opening = dom.match(/^\s*<div\b[^>]*>/u)?.[0] ?? '';
    if (!opening.includes(`data-node-id="${id}"`) || !opening.includes('data-type="NodeTable"')
        || (dom.match(/<table\b/gu)?.length ?? 0) !== 1) {
        reject('块 ID 必须指向一个普通思源表格。');
    }
    const head = /<thead\b[^>]*>([\s\S]*?)<\/thead>/u.exec(dom);
    const body = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/u.exec(dom);
    if (!head) reject('未找到原生表头。');
    const [header, ...extra] = parseRows(head[1], head.index + head[0].indexOf('>') + 1, 'th');
    const rows = body ? parseRows(body[1], body.index + body[0].indexOf('>') + 1, 'td') : [];
    if (!header?.cells.length || extra.length || rows.some(row => row.cells.length !== header.cells.length)) {
        reject('表头与数据列结构不一致。');
    }
    const tail = body ? body.index + body[0].lastIndexOf('</tbody>') : dom.indexOf('</table>');
    if (tail < 0) reject('未找到表格末尾。');
    return { header, rows, tail, hasBody: Boolean(body) };
}

function applySpans(dom: string, spans: Span[]): string {
    let patched = dom;
    for (const { start, end, value } of spans.sort((left, right) => right.start - left.start)) {
        patched = patched.slice(0, start) + value + patched.slice(end);
    }
    return patched;
}

function appendSpan(table: ReturnType<typeof parseTable>, rows: string): Span {
    return { start: table.tail, end: table.tail, value: table.hasBody ? rows : `<tbody>${rows}</tbody>` };
}

function visibleText(html: string): string {
    return decodeHtml(html.replace(/<[^>]*>/gu, '')).replace(/[\u200B\u200C\u200D\u2060\uFEFF]/gu, '');
}

export async function loadTablePatch(client: SiYuanClient, permMgr: PermissionManager, input: Input) {
    const { denied, context } = await ensurePermissionForDocumentId(client, permMgr, input.id, 'write');
    if (denied) throw createSemanticError('permission_denied', '无权编辑目标表格。');
    const { dom } = await blockApi.getBlockDOM(client, input.id);
    const table = parseTable(dom, input.id);
    const hash = hashWriteState(dom.replace(/^\s*<div\b([^>]*)>/u, (_match, attrs: string) =>
        attrs.match(/[^\s=]+="[^"]*"/gu)?.sort().join(' ') ?? attrs));
    return { input, context, dom, table, hash };
}

async function renderValue(client: SiYuanClient, permMgr: PermissionManager, value: string): Promise<string> {
    if (/<\/?[a-z!][^>]*>/iu.test(value) || /!\[[^\]]*\]\(/u.test(value)) reject('单元格只接受纯文本和行内 Markdown。');
    return escapeHtml(await normalizeMarkdownInputRefs(client, permMgr, value, 'block.patch_table', { preserveQuotedRefs: true }));
}

export async function planTablePatch(client: SiYuanClient, permMgr: PermissionManager, loaded: Awaited<ReturnType<typeof loadTablePatch>>) {
    const { input, table, dom } = loaded;
    const extraRows = input.appendRows ?? [];
    const columns = table.header.cells.length;
    if (extraRows.some(row => row.length !== columns)) reject(`每个新增行必须提供 ${columns} 列。`);

    const selected = new Set<string>();
    const edits = (input.updateCells ?? []).map(({ rowIndex, matchRow, col, value }) => {
        const matched = matchRow ? table.rows.flatMap((row, index) => {
            const cell = row.cells[matchRow.col - 1];
            return cell && visibleText(cell.inner.value) === matchRow.equals ? [index + 1] : [];
        }) : [rowIndex!];
        if (matched.length !== 1) reject('指定条件必须匹配原表中的唯一数据行。');
        const row = matched[0] - 1;
        const column = col - 1;
        const cell = table.rows[row]?.cells[column];
        if (!cell) reject('单元格行列号超出原表范围。');
        const key = `${row}:${column}`;
        if (selected.has(key)) reject('同一个单元格不能在同次请求中更新两次。');
        selected.add(key);
        return { row, column, cell, value };
    });

    const spans = await Promise.all(edits.map(async ({ cell, value }) => ({
        ...cell.inner, value: await renderValue(client, permMgr, value),
    })));
    const newRows = await Promise.all(extraRows.map(async row => {
        const cells = await Promise.all(row.map((value) => renderValue(client, permMgr, value)));
        return '<tr>' + cells.map((value, column) => {
            const alignment = table.header.cells[column].opening.match(/text-align:\s*(left|center|right)\b/u)?.[1];
            return alignment ? `<td style="text-align: ${alignment};">${value}</td>` : `<td>${value}</td>`;
        }).join('') + '</tr>';
    }));
    if (newRows.length) spans.push(appendSpan(table, newRows.join('')));
    const { dom: spun } = await client.requestRead<{ dom: string }>('/api/lute/spinBlockDOM', { dom: applySpans(dom, spans) });
    if (!spun) reject('内核未返回可核对的表格。');
    const rendered = parseTable(spun, input.id);
    if (rendered.rows.length !== table.rows.length + extraRows.length || rendered.header.cells.length !== columns) {
        reject('修改内容改变了表格的行列结构。');
    }
    // 仅合入已编译的目标单元格和新增行，原有未修改 DOM 直接沿用。
    const replacements = edits.map(({ row, column, cell }) => ({ ...cell.inner, value: rendered.rows[row].cells[column].inner.value }));
    if (extraRows.length) replacements.push(appendSpan(table, rendered.rows.slice(table.rows.length).map(row => row.html).join('')));
    const patched = applySpans(dom, replacements);
    const willCanonicalizeRefs = replacements.some(({ value }) => hasDynamicReadbackRefs(value));
    return {
        patched,
        table: parseTable(patched, input.id),
        selectedCells: selected,
        summary: {
            columns,
            previousRows: table.rows.length,
            appendedRows: extraRows.length,
            updatedCells: edits.map(({ row, column }) => ({ rowIndex: row + 1, col: column + 1 })),
            ...(willCanonicalizeRefs && { willCanonicalizeRefs }),
        },
    };
}

export function verifyTablePatch(readbackDom: string, id: string, plan: Awaited<ReturnType<typeof planTablePatch>>) {
    const readback = parseTable(readbackDom, id);
    if (readback.header.html !== plan.table.header.html || readback.rows.length !== plan.table.rows.length) return;
    const canonicalizedDiff: Array<{ rowIndex: number; col: number; rules: string[] }> = [];
    const normalizePipes = (html: string) => html.replace(/&#(?:124|x7c);/giu, '|');
    for (const [index, actual] of readback.rows.entries()) {
        const expected = plan.table.rows[index];
        if (actual.html === expected.html) continue;
        const columns = expected.cells.flatMap((_cell, column) => index >= plan.summary.previousRows
            || plan.selectedCells.has(`${index}:${column}`) ? [column] : []);
        const withoutEditedCells = (row: Row) => applySpans(row.html, columns.map(column => {
            const { start, end } = row.cells[column].inner;
            return { start: start - row.start, end: end - row.start, value: '' };
        }));
        if (withoutEditedCells(actual) !== withoutEditedCells(expected)) return;
        for (const column of columns) {
            const left = actual.cells[column].inner.value;
            const right = expected.cells[column].inner.value;
            const rules = compareInlineReadback(normalizePipes(left), normalizePipes(right));
            if (rules === undefined) return;
            if (rules.length > 0) canonicalizedDiff.push({ rowIndex: index + 1, col: column + 1, rules });
        }
    }
    return canonicalizedDiff;
}
