import { randomUUID } from 'node:crypto';
import { createJsonResult, type ToolResult } from '../tools/internal/shared';
import { hashWriteState, parseWriteHashCredential } from './write-safety-hash';

const APPROVAL_MS = 120_000;
const MAX_APPROVALS = 32;
const MAX_PREVIEW_BYTES = 24 * 1024;

export type ProjectSourceApprovalAction = 'register_project_source' | 'scan_project_manifest';

export interface ProjectSourceApprovalPrompt {
    kind: 'sisyphus-project-source-approval';
    id: string;
    action: ProjectSourceApprovalAction;
    preview: string;
    expiresAt: number;
}

type ApprovalStatus = 'pending' | 'approved' | 'declined';

export function isProjectSourceApprovalAction(category: string, action: string): action is ProjectSourceApprovalAction {
    return category === 'file' && (action === 'register_project_source' || action === 'scan_project_manifest');
}

export class ProjectSourceApprovalQueue {
    private readonly requests = new Map<string, { id: string; status: ApprovalStatus; expiresAt: number }>();

    constructor(private readonly showPrompt: (prompt: ProjectSourceApprovalPrompt) => void) {}

    check(action: ProjectSourceApprovalAction, args: Record<string, unknown>) {
        const now = Date.now();
        for (const [key, item] of this.requests) {
            if (item.expiresAt <= now) this.requests.delete(key);
        }
        if (typeof args.requestId !== 'string' || !parseWriteHashCredential(args.expectedStateHash ?? args.expectedHash)) {
            return { status: 'preflight_required' } as const;
        }
        const key = hashWriteState({ action, args });
        const existing = this.requests.get(key);
        if (existing) return { status: existing.status, expiresAt: existing.expiresAt };
        if (this.requests.size >= MAX_APPROVALS || [...this.requests.values()].some(item => item.status === 'pending')) {
            return { status: 'busy' } as const;
        }
        const preview = JSON.stringify(args, null, 2);
        if (Buffer.byteLength(preview) > MAX_PREVIEW_BYTES) return { status: 'preview_too_large' } as const;
        const expiresAt = now + APPROVAL_MS;
        const id = randomUUID();
        this.requests.set(key, { id, status: 'pending', expiresAt });
        try {
            this.showPrompt({ kind: 'sisyphus-project-source-approval', id, action, preview, expiresAt });
        } catch {
            this.requests.delete(key);
            return { status: 'unavailable' } as const;
        }
        return { status: 'pending', expiresAt } as const;
    }

    decide(id: string, approved: boolean): void {
        const pending = [...this.requests.values()].find(item => item.id === id && item.status === 'pending');
        if (pending && pending.expiresAt > Date.now()) pending.status = approved ? 'approved' : 'declined';
    }
}

export function checkProjectSourceApproval(
    queue: ProjectSourceApprovalQueue | undefined,
    action: ProjectSourceApprovalAction,
    args: Record<string, unknown>,
): ToolResult | undefined {
    const approval = queue?.check(action, args);
    const status = approval?.status ?? 'unavailable';
    if (status === 'approved') return undefined;
    const messages = {
        pending: '请在思源桌面确认这项操作。批准后原样续接同一请求，保留原编号及预检凭据。',
        declined: '用户已拒绝本次操作。没有执行写入。',
        busy: '已有项目源操作等待桌面确认，请先处理该操作。',
        unavailable: '此连接没有可用的确认通道。请使用支持表单的 MCP 客户端，或连接思源桌面插件网关并启用严格写入。',
        preflight_required: '请先执行预检，再原样提交预检凭据和签发的请求编号。',
        preview_too_large: '操作参数过长，桌面无法完整展示。请缩小变更范围，或使用支持表单的 MCP 客户端。',
    };
    const payload = {
        success: false, action, writeAttempted: false, writeExecuted: false,
        error: { code: `project_source_approval_${status}`, message: messages[status] },
        approval: { status, ...(approval && 'expiresAt' in approval ? { expiresAt: approval.expiresAt } : {}) },
    };
    return { ...createJsonResult(payload), structuredContent: payload, isError: true };
}

export function createDesktopProjectSourceApproval(): ProjectSourceApprovalQueue | undefined {
    if (!process.send || !process.connected) return undefined;
    const queue = new ProjectSourceApprovalQueue(prompt => {
        if (!process.connected) throw new Error('思源桌面确认通道已关闭。');
        process.send!(prompt);
    });
    process.on('message', (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        const { kind, id, approved } = value as { kind?: unknown; id?: unknown; approved?: unknown };
        if (kind === 'sisyphus-project-source-approval-result' && typeof id === 'string' && typeof approved === 'boolean') {
            queue.decide(id, approved);
        }
    });
    return queue;
}
