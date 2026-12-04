import path from 'node:path';

import type { SiYuanClient } from '../api/client';
import { resolveDocumentContextById } from '../tools/internal/context';
import { loadToolConfigFromApiFileWithStatus } from './config';
import { inspectKnowledgeFormula, loadKnowledgeSymbolGlossary,
    readKnowledgeVerificationAxes, validateKnowledgeVerificationDescriptor } from './knowledge-verification';
import { validatePriorArtDescriptor } from './knowledge-prior-art';
import { EVIDENCE_DIGESTS_ATTRIBUTE } from './knowledge-write-contract';
import type { PermissionManager } from './permissions';
import { normalizeProjectRelativePath, readExternalProjectArtifact, readProjectSource } from './project-sources';
import type { KnowledgeVerificationProof } from './types';

export const EXTERNAL_DIGESTS_ATTRIBUTE = 'custom-verification-external-artifact-digests';
export const EXCERPT_PROOF_ATTRIBUTE = 'custom-verification-source-excerpt';
export const VERIFICATION_OVERRIDE_ATTRIBUTE = 'custom-verification-override-reason';
export const STALE_VERIFICATION_ATTRIBUTE = 'custom-verification-stale';
const markdownExtension = /\.(?:md|markdown|mdx)$/iu;
const hashOf = (value: string) => 'sha256:' + value.replace(/^sha256:/iu, '').toLowerCase();

export function readLineRange(value?: string) {
    const match = /^\s*L?(\d+)(?:\s*[-–]\s*L?(\d+))?\s*$/iu.exec(value ?? '');
    if (!match) return undefined;
    const startLine = Number(match[1]);
    const endLine = Number(match[2] ?? match[1]);
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) return undefined;
    return { startLine, endLine };
}

export function describeKnowledgeProof(attrs: Record<string, string>, proof: KnowledgeVerificationProof) {
    validateKnowledgeVerificationDescriptor(attrs);
    validatePriorArtDescriptor(attrs);
    const main = proof.artifactDigests?.map(item => ({
        relativePath: normalizeProjectRelativePath(item.relativePath), sha256: hashOf(item.sha256),
    })).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    const external = proof.externalArtifactDigests?.map(item => ({
        ...item, sha256: hashOf(item.sha256),
    })).sort((a, b) => a.absolutePath.localeCompare(b.absolutePath));
    const excerpt = proof.sourceExcerpt && {
        ...proof.sourceExcerpt, relativePath: normalizeProjectRelativePath(proof.sourceExcerpt.relativePath),
        sha256: hashOf(proof.sourceExcerpt.sha256),
    };
    const status = attrs['custom-verification-status'] ?? 'draft';
    const mode = attrs['custom-derivation-mode'];
    const axes = readKnowledgeVerificationAxes(attrs['custom-verification-axes']);
    if (status === 'evidence-verified' && (!main?.length || !attrs['custom-knowledge-project-id']?.trim()
        || !attrs['custom-verification-evidence']?.trim() || !mode || !axes.length)) {
        throw new Error('evidence-verified 须提供转述方式、核验轴、项目 ID、核验依据及主项目产物 artifactDigests。');
    }
    if (main && status !== 'evidence-verified') throw new Error('主项目 artifactDigests 只用于 evidence-verified。');
    if (external && (status !== 'execution-verified' || !axes.includes('numeric'))) {
        throw new Error('跨项目产物须为 execution-verified，且带 numeric 核验轴。');
    }
    if (excerpt && (excerpt.endLine < excerpt.startLine || !main?.some(item => item.relativePath === excerpt.relativePath)
        || !markdownExtension.test(excerpt.relativePath))) {
        throw new Error('精确原文锚点须指向 artifactDigests 中的 Markdown，并提供有效行号。');
    }
    if (status === 'evidence-verified' && (mode === 'verbatim' || mode === 'excerpted' || axes.includes('source_quote'))
        && (!excerpt || !axes.includes('source_quote'))) {
        throw new Error('逐字或摘录证据须提交 source_quote 核验轴和 sourceExcerpt 精确原文锚点。');
    }
    if (new Set(main?.map(item => item.relativePath)).size !== (main?.length ?? 0)
        || new Set(external?.map(item => item.absolutePath)).size !== (external?.length ?? 0)) {
        throw new Error('同一原子中的同类产物路径不能重复。');
    }
    if (external?.some(item => /[\x00-\x1f\x7f]/u.test(item.absolutePath + item.commandSummary))
        || (proof.overrideReason && /[\x00-\x1f\x7f]/u.test(proof.overrideReason))) {
        throw new Error('核验凭据的绝对路径、记录命令或理由必须为无控制字符的单行文本。');
    }
    return {
        main, external, excerpt, overrideReason: proof.overrideReason,
        attributes: {
            ...(main && { [EVIDENCE_DIGESTS_ATTRIBUTE]: JSON.stringify(main) }),
            ...(external && { [EXTERNAL_DIGESTS_ATTRIBUTE]: JSON.stringify(external) }),
            ...(excerpt && { [EXCERPT_PROOF_ATTRIBUTE]: JSON.stringify(excerpt) }),
            ...(proof.overrideReason && { [VERIFICATION_OVERRIDE_ATTRIBUTE]: proof.overrideReason }),
        },
    };
}

type EvidenceRead = Awaited<ReturnType<typeof readProjectSource>>;
type ExternalRead = Awaited<ReturnType<typeof readExternalProjectArtifact>>;
export type KnowledgeEvidenceCache = {
    sourceEnabled?: Promise<boolean>;
    main: Map<string, Promise<EvidenceRead>>;
    external: Map<string, Promise<ExternalRead>>;
    glossaries: Map<string, Promise<ReadonlySet<string>>>;
};
export const createKnowledgeEvidenceCache = (): KnowledgeEvidenceCache => ({
    main: new Map(), external: new Map(), glossaries: new Map(),
});

export async function checkKnowledgeEvidence(
    client: SiYuanClient, permMgr: PermissionManager, markdown: string, attrs: Record<string, string>,
    proof: ReturnType<typeof describeKnowledgeProof>, cache = createKnowledgeEvidenceCache(),
) {
    const projectId = attrs['custom-knowledge-project-id'];
    const sourcePath = attrs['custom-source-path']?.trim();
    const excerpt = proof.excerpt;
    let sourceWindow: string | undefined;
    const authorizeAnchors = async (ids: string[]) => {
        if (!ids.length) throw new Error('项目源没有可核对的授权锚点。');
        for (const id of new Set(ids)) {
            const anchor = await resolveDocumentContextById(client, id);
            if (!anchor.notebook || !permMgr.canRead(anchor.notebook)) throw new Error('项目中枢或清单不可读。');
        }
    };
    if (proof.main || proof.external) {
        cache.sourceEnabled ??= loadToolConfigFromApiFileWithStatus(client).then(config =>
            config.ok && config.config.file.enabled && config.config.file.actions.read_project_source);
        if (!await cache.sourceEnabled) throw new Error('产物不可核验，项目源读取动作未启用或当前配置无法确认。');
    }
    for (const item of proof.main ?? []) {
        const excerptFile = excerpt?.relativePath === item.relativePath;
        const range = excerptFile ? excerpt : (markdownExtension.test(item.relativePath)
            && sourcePath?.split(/[\\/]/u).join('/').endsWith('/' + item.relativePath)
            ? readLineRange(attrs['custom-source-range']) : undefined);
        const key = JSON.stringify([projectId, item.relativePath, range]);
        let reading = cache.main.get(key);
        if (!reading) {
            reading = readProjectSource(client, { projectId, relativePath: item.relativePath, limit: 1 }, {
                authorizeAnchors, verification: { range },
            });
            cache.main.set(key, reading);
        }
        const verified = await reading.catch(() => undefined);
        if (!verified?.contentRead || verified.hashSource !== 'current'
            || verified.contentHashVerified !== true || verified.hash !== item.sha256) {
            throw new Error('主项目产物不可核验或 SHA-256 不匹配：' + item.relativePath + '。须与当前登记清单及磁盘内容一致。');
        }
        if (range && (excerptFile || verified.verifiedAbsolutePath === sourcePath)) {
            if (!verified.evidenceWindow) throw new Error('无法按原文行号读出未脱敏的核验窗口。');
            sourceWindow = (sourceWindow ? sourceWindow + '\n\n' : '') + verified.evidenceWindow.context;
        }
        if (excerptFile) {
            if (sourcePath && sourcePath !== verified.verifiedAbsolutePath) throw new Error('原文精确锚点与 custom-source-path 指向不同文件。');
            if (verified.evidenceWindow?.sha256 !== excerpt.sha256) throw new Error('原文指定行的 SHA-256 不匹配。');
            const normalized = (value: string) => value.replace(/\r?\n[ \t]*/gu, ' ').trim();
            const body = normalized(markdown);
            const original = normalized(verified.evidenceWindow.excerpt);
            const mode = attrs['custom-derivation-mode'];
            if ((mode === 'verbatim' && body !== original) || (mode === 'excerpted' && !original.includes(body))) {
                throw new Error('原子正文与核验的原文行不一致，不能使用逐字或摘录核验。');
            }
        }
    }

    for (const item of proof.external ?? []) {
        const key = JSON.stringify([projectId, item.absolutePath]);
        let reading = cache.external.get(key);
        if (!reading) {
            reading = readExternalProjectArtifact(client, projectId, item.absolutePath, authorizeAnchors);
            cache.external.set(key, reading);
        }
        if ((await reading).hash !== item.sha256) throw new Error('跨项目产物 SHA-256 不匹配：' + item.absolutePath + '。');
    }

    let glossary: ReadonlySet<string> | undefined;
    if (projectId && /[$\\]/u.test(markdown)) {
        let loading = cache.glossaries.get(projectId);
        if (!loading) {
            loading = loadKnowledgeSymbolGlossary(client, permMgr, projectId);
            cache.glossaries.set(projectId, loading);
        }
        glossary = await loading;
    }
    const diagnostics = inspectKnowledgeFormula(markdown, attrs, { glossary, sourceWindow, overrideReason: proof.overrideReason });
    const derived = ['paraphrased', 'synthesized'].includes(attrs['custom-derivation-mode']);
    if (attrs['custom-verification-status'] === 'evidence-verified' && derived) {
        if (diagnostics.some(item => item.code === 'symbolic_unverified')) diagnostics.push({
            code: 'symbolic_verification_required', severity: 'error', message: '二次转述涉及公式断言，申领证据核验须登记 symbolic 轴。',
        });
        if (diagnostics.some(item => item.code === 'formula_symbol_without_definition') && !excerpt) diagnostics.push({
            code: 'formula_evidence_missing', severity: 'error', message: '转述含局部复合符号，请提供可核对的定义或原文精确锚点。',
        });
        if (!excerpt && proof.main?.some(item => markdownExtension.test(item.relativePath)) && /[$\\]/u.test(markdown)
            && (!readLineRange(attrs['custom-source-range']) || !sourceWindow)) diagnostics.push({
            code: 'formula_source_range_required', severity: 'error', message: '公式转述须定位到本次核验的来源 Markdown 行号，或提供原文精确锚点。',
        });
    }
    if (diagnostics.some(item => item.severity === 'error')) throw Object.assign(
        new Error(diagnostics.find(item => item.severity === 'error')!.message), { diagnostics },
    );
    return diagnostics;
}
