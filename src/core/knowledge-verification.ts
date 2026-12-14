import type { SiYuanClient } from '../api/client';
import type { PermissionManager } from './permissions';

const DERIVATION_MODES = ['verbatim', 'excerpted', 'paraphrased', 'synthesized'];
export const VERIFICATION_AXES = ['numeric', 'symbolic', 'prior_art', 'source_quote', 'program_rerun',
    'counterexample_search', 'proof_review', 'independent_replication', 'peer_review'];
const PRIORITY_CLAIM = /首次|首创|全球第一|普遍定律|从未被研究|彻底解决|first[- ]ever|never been studied/iu;
const SYMBOL = '(?:\\\\[A-Za-z]+|[A-Za-z])(?:_\\{(?:[A-Za-z0-9]+|\\\\[A-Za-z]+(?:\\{[A-Za-z0-9-]+\\})?)\\}|_[A-Za-z0-9])';
const DEFINITION = new RegExp('(' + SYMBOL + ')\\s*(?:\\\\equiv\\b|:=)\\s*([^=$;；。]+)', 'gu');
const GENERAL_SYMBOL = /^(?:[A-Za-z]|\\[A-Za-z]+)_[ijktsnNT0-9]$/u;

type FormulaDiagnostic = {
    code: string;
    severity: 'error' | 'warning';
    message: string;
    symbols?: string[];
};

function canonicalSymbol(symbol: string): string {
    return symbol.replace(/_\{\\(?:text|mathrm)\{([A-Za-z0-9-]+)\}\}/gu, '_$1')
        .replace(/_\{([^{}]+)\}/gu, '_$1').trim();
}

export function readKnowledgeVerificationAxes(value?: string): string[] {
    return value?.split(';').map(axis => axis.trim()).filter(Boolean) ?? [];
}

export function readKnowledgeSymbolDefinitions(value?: string): Record<string, string> {
    if (!value) return {};
    let entries: unknown;
    try {
        entries = JSON.parse(value);
    } catch {
        throw new Error('custom-symbol-defs 须为符号到定义的 JSON 对象。');
    }
    if (!entries || typeof entries !== 'object' || Array.isArray(entries) || Object.keys(entries).length > 64) {
        throw new Error('custom-symbol-defs 须为至多 64 个符号的 JSON 对象。');
    }
    return Object.fromEntries(Object.entries(entries).map(([key, definition]) => {
        const symbol = canonicalSymbol(key);
        if (!/^(?:[A-Za-z]|\\[A-Za-z]+)(?:_[A-Za-z0-9\\-]+)?$/u.test(symbol) || typeof definition !== 'string' || !definition.trim()) {
            throw new Error('custom-symbol-defs 的键须为数学符号，值须为非空定义。');
        }
        return [symbol, definition.trim()];
    }));
}

export function validateKnowledgeVerificationDescriptor(attrs: Record<string, string>): void {
    const mode = attrs['custom-derivation-mode'];
    const axes = readKnowledgeVerificationAxes(attrs['custom-verification-axes']);
    if (mode && !DERIVATION_MODES.includes(mode)) throw new Error('custom-derivation-mode 须为 verbatim、excerpted、paraphrased 或 synthesized。');
    if (attrs['custom-verification-axes'] && (!axes.length || new Set(axes).size !== axes.length
        || axes.some(axis => !VERIFICATION_AXES.includes(axis)))) {
        throw new Error(`custom-verification-axes 须用分号连接不同的核验轴：${VERIFICATION_AXES.join('、')}。`);
    }
    if (attrs['custom-symbol-glossary'] && !['true', 'false'].includes(attrs['custom-symbol-glossary'])) {
        throw new Error('custom-symbol-glossary 须为 true 或 false。');
    }
    readKnowledgeSymbolDefinitions(attrs['custom-symbol-defs']);
}

function mathExpressions(markdown: string) {
    const expressions: string[] = [];
    let opener: string | undefined;
    let start = 0;
    let code: number | undefined;
    for (const match of markdown.matchAll(/(?:\\[()[\]]|\x60+|\$\$?)/gu)) {
        const token = match[0];
        const index = match.index!;
        let escapes = 0;
        for (let i = index - 1; i >= 0 && markdown[i] === '\\'; i--) escapes++;
        if (escapes % 2) continue;
        if (token.startsWith('\x60') && !opener) {
            if (code === token.length) code = undefined;
            else code ??= token.length;
            continue;
        }
        if (code) continue;
        const closer = opener === '\\(' ? '\\)' : opener === '\\[' ? '\\]' : opener;
        if (opener) {
            if (token !== closer || (token === '$' && /\s/u.test(markdown[index - 1] ?? ' '))) continue;
            expressions.push(markdown.slice(start, index));
            opener = undefined;
        } else if (token === '\\)' || token === '\\]') {
            return { expressions, unbalanced: true };
        } else if (token === '$$' || token === '\\(' || token === '\\['
            || (token === '$' && !/\s/u.test(markdown[index + 1] ?? ' ')
                && !/^\$\d+(?:,\d{3})*(?:\.\d+)?(?![\d$]|[.,](?=\d))(?=\s|[,.，。！？]|$)/u.test(markdown.slice(index)))) {
            opener = token;
            start = index + token.length;
        }
    }
    return { expressions, unbalanced: Boolean(opener) };
}

function definitionsIn(expressions: string[]): Map<string, string> {
    return new Map(expressions.flatMap(expression => Array.from(expression.matchAll(DEFINITION), match =>
        [canonicalSymbol(match[1]), match[2].trim()] as const)));
}

function canonicalDefinition(value: string): string {
    return value.trim().replace(/^\$([\s\S]*)\$$/u, '$1').replace(/\s/gu, '');
}

export function inspectKnowledgeFormula(
    markdown: string,
    attrs: Record<string, string>,
    options: { glossary?: ReadonlySet<string>; sourceWindow?: string; overrideReason?: string } = {},
): FormulaDiagnostic[] {
    const result: FormulaDiagnostic[] = [];
    const math = mathExpressions(markdown);
    if (math.unbalanced) result.push({ code: 'unbalanced_math_delimiter', severity: 'error', message: '公式定界符未配对，请校对行内和块级公式。' });
    const axes = readKnowledgeVerificationAxes(attrs['custom-verification-axes']);
    if (!axes.includes('symbolic') && (math.expressions.some(formula => /(?:=|\\equiv\b)/u.test(formula))
        || /(?:^|[。；：;:]\s*)\s*(?:定理|命题|引理)\s*(?:[\d一二三四五六七八九十]|[:：])/u.test(markdown))) {
        result.push({ code: 'symbolic_unverified', severity: 'warning', message: '正文包含公式断言，但未登记符号核验轴。' });
    }
    if (attrs['custom-atom-type'] === 'claim' && !axes.includes('prior_art')
        && !options.overrideReason?.trim() && PRIORITY_CLAIM.test(markdown.replace(/\x60+[^\x60]*\x60+/gu, ''))) {
        result.push({ code: 'claim_inflation_warning', severity: 'warning', message: '主张含优先权或普适性用语，但未登记先例核验轴。' });
    }
    const declared = readKnowledgeSymbolDefinitions(attrs['custom-symbol-defs']);
    const inAtom = definitionsIn(math.expressions);
    const symbols = new Set(math.expressions.flatMap(formula => Array.from(formula.matchAll(new RegExp(SYMBOL, 'gu')), match => canonicalSymbol(match[0]))));
    const source = definitionsIn(mathExpressions(options.sourceWindow ?? '').expressions);
    const dropped = [...source].filter(([symbol, definition]) => {
        if (!symbols.has(symbol) || options.glossary?.has(symbol)) return false;
        const current = inAtom.get(symbol) ?? declared[symbol];
        return !current || canonicalDefinition(current) !== canonicalDefinition(definition);
    }).map(([symbol]) => symbol);
    if (dropped.length) result.push({
        code: 'formula_definition_dropped',
        severity: attrs['custom-verification-status'] === 'evidence-verified' ? 'error' : 'warning',
        message: '原子引用了来源中明确界定的局部符号，但未携带一致的定义。', symbols: dropped,
    });
    const unresolved = [...symbols].filter(symbol => !dropped.includes(symbol) && !GENERAL_SYMBOL.test(symbol) && symbol !== 'F_ML'
        && !options.glossary?.has(symbol) && !inAtom.has(symbol) && !Object.prototype.hasOwnProperty.call(declared, symbol));
    if (unresolved.length && ['paraphrased', 'synthesized'].includes(attrs['custom-derivation-mode'])) {
        result.push({ code: 'formula_symbol_without_definition', severity: 'warning',
            message: '这些复合符号未在同块属性或项目符号表中找到定义。', symbols: unresolved });
    }
    return result;
}

export async function loadKnowledgeSymbolGlossary(client: SiYuanClient, permMgr: PermissionManager, projectId: string): Promise<ReadonlySet<string>> {
    const quote = (value: string) => value.replace(/'/gu, "''");
    const rows = await client.requestRead<Array<{ box: string; definitions: string }>>('/api/query/sql', {
        stmt: "SELECT b.box, d.value AS definitions FROM blocks b JOIN attributes d ON d.block_id=b.id AND d.name='custom-symbol-defs' "
            + "JOIN attributes p ON p.block_id=b.id AND p.name='custom-knowledge-project-id' "
            + "LEFT JOIN attributes g ON g.block_id=b.id AND g.name='custom-symbol-glossary' "
            + "LEFT JOIN attributes t ON t.block_id=b.id AND t.name='custom-atom-type' "
            + "WHERE p.value='" + quote(projectId) + "' AND (g.value='true' OR t.value='glossary') LIMIT 129",
    });
    if (!Array.isArray(rows) || rows.length > 128) throw new Error('项目符号表超出核验范围，请先整理重复条目。');
    const result = new Set<string>();
    for (const row of rows) {
        if (!row?.box || !permMgr.canRead(row.box)) continue;
        try {
            for (const symbol of Object.keys(readKnowledgeSymbolDefinitions(row.definitions))) result.add(symbol);
        } catch {
            // 历史记录的无效定义不作为豁免凭据。
        }
    }
    return result;
}
