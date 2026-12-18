export const ATOM_WRITE_ATTRIBUTES = [
    'name', 'alias', 'memo',
    'custom-atom-type', 'custom-verification-status', 'custom-verification-evidence', 'custom-verification-context',
    'custom-knowledge-project-id', 'custom-knowledge-workstream', 'custom-reuse-scope',
    'custom-source-manifest', 'custom-source-path', 'custom-source-url', 'custom-source-hash',
    'custom-source-revision', 'custom-source-range', 'custom-source-checked', 'custom-source-id',
    'custom-derivation-mode', 'custom-verification-axes', 'custom-symbol-defs', 'custom-symbol-glossary',
    'custom-prior-art-anchors', 'custom-claim-scope', 'custom-source-archive-state',
    'custom-theorem-key', 'custom-primary-paper', 'custom-reusing-papers', 'custom-collision-boundary',
    'custom-erratum-id', 'custom-erratum-acked', 'custom-reuse-conditions', 'custom-reusable-part', 'custom-non-inheritable',
];

export const EVIDENCE_DIGESTS_ATTRIBUTE = 'custom-verification-artifact-digests';

export const KNOWLEDGE_RELATION_KINDS = ['produced-by', 'supports', 'constrained-by', 'implements', 'part-of', 'reuses',
    'supersedes', 'active-reuse', 'compatibility-reference', 'historical-compatibility', 'erratum-for', 'refines', 'corroborates',
    'derived-from', 'extends', 'inspired-by', 'assumes', 'proves', 'specializes', 'equivalent-to',
    'refutes', 'separates', 'resolves'] as const;

// 从依据到受影响成果的走向，独立于原记录的书写方向。反例、分离只作提示。
export function knowledgeDependencyDirection(kind: string): 'forward' | 'reverse' | 'both' | 'related' {
    if (kind === 'equivalent-to') return 'both';
    if (['supports', 'proves', 'resolves'].includes(kind)) return 'forward';
    if (['reuses', 'active-reuse', 'derived-from', 'extends', 'constrained-by', 'produced-by', 'implements',
        'refines', 'assumes', 'specializes'].includes(kind)) return 'reverse';
    return 'related';
}

const evidenceTypes = ['evidence', 'output', 'result'];
const methodTypes = ['recipe', 'process', 'method'];
const conclusionTypes = ['decision', 'claim', 'summary'];
const projectTypes = ['summary', 'subline', 'subproject', 'project-overview'];
const reuseTypes = [...projectTypes, ...methodTypes, 'implementation'];
const verifiedSummary = {
    from: ['decision', 'warning', 'method'],
    to: ['summary'],
    toVerificationStatuses: ['source-checked', 'evidence-verified'],
};

interface RelationDirection {
    from: string[];
    to: string[];
    toVerificationStatuses?: string[];
}

const reuseDirection = { from: reuseTypes, to: methodTypes };
const statements = ['theorem', 'claim', 'result'];
const theory = ['definition', 'assumption', 'theorem', 'proof', 'claim', 'result', 'evidence', 'method', 'decision'];
const research = [...theory, 'open_problem', 'recipe', 'process', 'implementation', 'algorithm', 'dataset', 'simulation', 'counterexample', 'output'];
const directions: Record<typeof KNOWLEDGE_RELATION_KINDS[number], RelationDirection[]> = {
    assumes: [{ from: research, to: ['assumption', 'definition'] }],
    proves: [{ from: ['proof'], to: statements }],
    specializes: [{ from: statements, to: statements }, { from: ['definition'], to: ['definition'] }],
    'equivalent-to': [{ from: statements, to: statements }, { from: ['definition'], to: ['definition'] }],
    refutes: [{ from: ['counterexample', 'proof'], to: [...statements, 'assumption'] }],
    separates: [{ from: ['counterexample', 'proof', 'theorem'], to: [...statements, 'method', 'algorithm', 'definition', 'assumption'] }],
    resolves: [{ from: ['proof', 'theorem', 'counterexample', 'result'], to: ['open_problem'] }],
    'produced-by': [{ from: evidenceTypes, to: methodTypes }],
    supports: [{ from: evidenceTypes, to: conclusionTypes }],
    'constrained-by': [{
        from: [...new Set([...research, ...conclusionTypes])],
        to: ['warning', 'constraint', 'boundary', 'counterexample'],
    }, verifiedSummary],
    implements: [{ from: [...methodTypes, 'implementation'], to: methodTypes }],
    'part-of': [{ from: projectTypes, to: projectTypes }],
    'active-reuse': [reuseDirection],
    'compatibility-reference': [reuseDirection],
    'historical-compatibility': [reuseDirection],
    reuses: [reuseDirection, verifiedSummary, { from: research, to: ['theorem', 'proof', 'algorithm', 'dataset', 'simulation'] },
        { from: ['theorem', 'proof'], to: methodTypes }],
    'derived-from': [{ from: research, to: theory }],
    extends: [{ from: research, to: research }],
    'inspired-by': [{ from: research, to: [...research, 'summary', 'warning'] }],
    supersedes: [],
    'erratum-for': [{ from: ['warning', 'evidence'], to: [...research, 'summary'] }],
    refines: ['decision', 'method', 'claim', 'evidence'].map(type => ({ from: [type], to: [type] })),
    corroborates: [{ from: evidenceTypes, to: ['evidence'] }],
};

export function knowledgeRelationMatrix() {
    return Object.fromEntries(KNOWLEDGE_RELATION_KINDS.map(kind => [kind, kind === 'supersedes'
        ? { sameType: true, typeAliases: successionTypeAliases, dependencyDirection: knowledgeDependencyDirection(kind) }
        : { directions: directions[kind], dependencyDirection: knowledgeDependencyDirection(kind), ...(isReuseKind(kind) && { excludedTargetScope: 'public-candidate' }) }]));
}

export function isKnowledgeRelationKind(kind: string): kind is keyof typeof directions {
    return Object.prototype.hasOwnProperty.call(directions, kind);
}

const successionTypeAliases: Record<string, string> = { result: 'evidence', method: 'recipe' };
const isReuseKind = (kind: string) => ['reuses', 'active-reuse', 'compatibility-reference', 'historical-compatibility'].includes(kind);

export function describeKnowledgeRelationPairs(kind: keyof typeof directions) {
    if (kind === 'supersedes') return [{ sameType: true, typeAliases: successionTypeAliases }];
    return directions[kind].flatMap(({ from, to, toVerificationStatuses }) => from.flatMap(fromAtomType => to.map(toAtomType => ({
        fromAtomType, toAtomType, ...(toVerificationStatuses && { toVerificationStatuses }),
    }))));
}

export function isKnowledgeRelationDirectionAllowed(kind: string, from: string, to: string, toScope?: string, toStatus?: string): boolean {
    if (!isKnowledgeRelationKind(kind)) return false;
    if (kind === 'supersedes') {
        const canonical = (type: string) => Object.prototype.hasOwnProperty.call(successionTypeAliases, type) ? successionTypeAliases[type] : type;
        return Boolean(from && to && canonical(from) === canonical(to));
    }
    if (isReuseKind(kind) && toScope === 'public-candidate') return false;
    return directions[kind].some(direction => direction.from.includes(from) && direction.to.includes(to)
        && (!direction.toVerificationStatuses || direction.toVerificationStatuses.includes(toStatus ?? '')));
}

export function formatKnowledgeRelationHelp(): string {
    return KNOWLEDGE_RELATION_KINDS.map(kind => {
        if (kind === 'supersedes') {
            const aliases = Object.entries(successionTypeAliases).map(([type, canonical]) => `${type}=${canonical}`).join('、');
            return `${kind}：同类型（${aliases}）`;
        }
        const matches = directions[kind].map(({ from, to, toVerificationStatuses }) =>
            `${from.join('/')} → ${to.join('/')}${toVerificationStatuses ? `（目标为 ${toVerificationStatuses.join('/')}）` : ''}`);
        return `${kind}：${matches.join('，')}${isReuseKind(kind) ? '（目标不能是 public-candidate）' : ''}`;
    }).join('；');
}
