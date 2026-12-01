import type { SiYuanResponse } from '../types/shared';
import { AsyncLocalStorage } from 'node:async_hooks';

export interface SiYuanClientConfig {
    baseUrl?: string;
    timeout?: number;
}

export type { SiYuanResponse } from '../types/shared';

export type RequestSemantics = 'read' | 'write';

export class WriteOutcomeUnknownError extends Error {
    readonly code = 'outcome_unknown';
    readonly endpoint: string;

    constructor(endpoint: string, cause: unknown) {
        const message = cause instanceof Error ? cause.message : String(cause);
        super(`Write outcome is unknown for ${endpoint}: ${message}`);
        this.name = 'WriteOutcomeUnknownError';
        this.endpoint = endpoint;
        (this as Error & { cause?: unknown }).cause = cause;
    }
}

export interface LimitedTextReadResult {
    content: string;
    byteLength: number;
}

export interface LimitedBinaryReadResult {
    content: Uint8Array;
    byteLength: number;
}

export class SiYuanClient {
    private readonly writeGuards = new AsyncLocalStorage<(endpoint: string, data: object) => Promise<void>>();
    private baseUrl: string;
    private timeout: number;
    private token: string = '';

    constructor(config: SiYuanClientConfig = {}) {
        const rawBaseUrl = config.baseUrl
            || process.env.SIYUAN_API_URL
            || 'http://127.0.0.1:6806';
        this.baseUrl = rawBaseUrl.replace(/\/+$/, '');
        this.timeout = config.timeout || 5000;
    }

    setToken(token: string): void {
        this.token = token;
    }

    /** 每次工具执行独享防护上下文，内部同步任务继承同一权限检查。 */
    withWriteGuard<T>(guard: (endpoint: string, data: object) => Promise<void>, execute: () => Promise<T>): Promise<T> {
        return this.writeGuards.run(guard, execute);
    }

    getBaseUrl(): string {
        return this.baseUrl;
    }

    getAuthHeaders(): Record<string, string> {
        const headers: Record<string, string> = {
            'Connection': 'close',
        };
        if (this.token) {
            headers['Authorization'] = `Token ${this.token}`;
        }
        return headers;
    }

    private async fetchWithTimeout<T>(
        url: string,
        init: RequestInit,
        semantics: RequestSemantics,
        consume: (response: Response) => T | Promise<T>,
        timeoutMs = this.timeout,
    ): Promise<T> {
        const DEFAULT_MAX_RETRIES = 3;
        const DEFAULT_RETRY_BASE_DELAY_MS = 300;
        let lastError: Error | null = null;

        const maxRetries = semantics === 'read' ? DEFAULT_MAX_RETRIES : 0;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

            try {
                const response = await fetch(url, { ...init, signal: controller.signal });
                if (!response.ok) {
                    // Do not retry 4xx (except 429).
                    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
                        throw Object.assign(
                            new Error(`HTTP error: ${response.status} ${response.statusText}`),
                            { retryable: false },
                        );
                    }
                    // 连接不会复用，无需等待错误响应的正文。
                    void response.body?.cancel().catch(() => undefined);
                    lastError = new Error(`HTTP error: ${response.status} ${response.statusText}`);
                    if (attempt < maxRetries) continue;
                    throw lastError;
                }
                // 普通请求的时限覆盖正文。流式读取另有停顿和字节上限。
                return await consume(response);
            } catch (error) {
                if (error && typeof error === 'object' && (error as { retryable?: unknown }).retryable === false) {
                    throw error;
                }
                if (error instanceof Error && error.name === 'AbortError') {
                    // 客户端取消不会终止内核工作，超时后重放只会放大负载。
                    throw new Error(`Request timeout after ${timeoutMs}ms`);
                } else {
                    lastError = error instanceof Error ? error : new Error(String(error));
                }
                if (attempt >= maxRetries) throw lastError;
            } finally {
                clearTimeout(timeoutId);
            }

            // Exponential backoff: 0.3s, 0.6s, 0.9s (matches siyuan-agent-bridge).
            const delay = DEFAULT_RETRY_BASE_DELAY_MS * (attempt + 1);
            await new Promise((resolve) => setTimeout(resolve, delay));
        }

        throw lastError ?? new Error('Unknown fetch error');
    }

    private async readRemoteFile<T>(path: string, consume: (response: Response) => T | Promise<T>): Promise<T> {
        return this.fetchWithTimeout(`${this.baseUrl}/api/file/getFile`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...this.getAuthHeaders() },
            body: JSON.stringify({ path }),
        }, 'read', consume);
    }

    private async readEnvelope<T>(url: string, init: RequestInit, semantics: RequestSemantics, timeoutMs = this.timeout): Promise<SiYuanResponse<T>> {
        const { response, rawText } = await this.fetchWithTimeout(url, init, semantics, async (response) => ({
            response,
            rawText: await response.text(),
        }), timeoutMs);
        if (rawText.trim() === '') {
            return { code: 0, msg: '', data: null as T };
        }

        let result: SiYuanResponse<T>;
        try {
            result = JSON.parse(rawText) as SiYuanResponse<T>;
        } catch {
            const snippet = rawText.length > 200 ? `${rawText.slice(0, 200)}...` : rawText;
            const status = [response.status, response.statusText].filter(Boolean).join(' ');
            throw new Error(`Invalid SiYuan API response from ${url}${status ? ` (HTTP ${status})` : ''}: ${snippet}`);
        }

        if (result.code !== 0) {
            const data = result.data && typeof result.data === 'object' ? result.data as Record<string, unknown> : {};
            const error = new Error(`SiYuan API error: ${result.code} - ${result.msg}`);
            // 保留内核的歧义、索引及部分提交语义，调用方不能降级为另一种寻址。
            throw Object.assign(semantics === 'write' && ['committed', 'unknown'].includes(String(data.commitState))
                ? new WriteOutcomeUnknownError(url, error) : error,
            { apiCode: result.code, reason: data.reason, data: result.data });
        }

        return result;
    }

    private async readData<T>(url: string, init: RequestInit, semantics: RequestSemantics, timeoutMs = this.timeout): Promise<T> {
        return (await this.readEnvelope<T>(url, init, semantics, timeoutMs)).data;
    }

    async readFile(path: string): Promise<string> {
        return this.readRemoteFile(path, (response) => response.text());
    }

    private async readResponseBytesLimited(response: Response, maxBytes: number): Promise<LimitedBinaryReadResult> {
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
            throw new Error('maxBytes must be a positive safe integer.');
        }
        const declaredLength = Number(response.headers?.get('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`File exceeds the ${maxBytes}-byte read limit.`);
        }

        if (!response.body) {
            const buffer = new Uint8Array(await response.arrayBuffer());
            if (buffer.byteLength > maxBytes) {
                throw new Error(`File exceeds the ${maxBytes}-byte read limit.`);
            }
            return {
                content: buffer,
                byteLength: buffer.byteLength,
            };
        }

        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let byteLength = 0;
        try {
            while (true) {
                let timeoutID: ReturnType<typeof setTimeout> | undefined;
                const idleTimeout = new Promise<never>((_, reject) => {
                    timeoutID = setTimeout(() => reject(new Error(`File response body stalled for ${this.timeout}ms.`)), this.timeout);
                });
                let chunk: ReadableStreamReadResult<Uint8Array>;
                try {
                    chunk = await Promise.race([reader.read(), idleTimeout]);
                } catch (error) {
                    await reader.cancel(error).catch(() => undefined);
                    throw error;
                } finally {
                    if (timeoutID !== undefined) clearTimeout(timeoutID);
                }
                const { done, value } = chunk;
                if (done) break;
                if (!value) continue;
                byteLength += value.byteLength;
                if (byteLength > maxBytes) {
                    await reader.cancel().catch(() => undefined);
                    throw new Error(`File exceeds the ${maxBytes}-byte read limit.`);
                }
                chunks.push(value);
            }
        } finally {
            reader.releaseLock();
        }

        const contentBytes = new Uint8Array(byteLength);
        let offset = 0;
        for (const chunk of chunks) {
            contentBytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return {
            content: contentBytes,
            byteLength,
        };
    }

    async readFileBinaryLimited(path: string, maxBytes: number): Promise<LimitedBinaryReadResult> {
        const response = await this.readRemoteFile(path, (response) => response);
        return this.readResponseBytesLimited(response, maxBytes);
    }

    async readFileTextLimited(path: string, maxBytes: number): Promise<LimitedTextReadResult> {
        const result = await this.readFileBinaryLimited(path, maxBytes);
        return {
            content: new TextDecoder('utf-8', { fatal: true }).decode(result.content),
            byteLength: result.byteLength,
        };
    }

    async readFileBinary(path: string): Promise<Uint8Array> {
        return this.readRemoteFile(path, async (response) => new Uint8Array(await response.arrayBuffer()));
    }

    async writeFile(path: string, content: string): Promise<void> {
        const formData = new FormData();
        const file = new File([content], 'content');
        formData.append('path', path);
        formData.append('isDir', 'false');
        formData.append('modTime', String(Date.now()));
        formData.append('file', file);

        await this.requestFormDataWrite<null>('/api/file/putFile', formData);
    }

    async createDirectory(path: string): Promise<void> {
        const formData = new FormData();
        formData.append('path', path);
        formData.append('isDir', 'true');
        formData.append('modTime', String(Date.now()));
        await this.requestFormDataWrite<null>('/api/file/putFile', formData);
    }

    async requestFormData<T>(endpoint: string, formData: FormData): Promise<T> {
        return this.requestFormDataWrite(endpoint, formData);
    }

    async requestFormDataRead<T>(endpoint: string, formData: FormData): Promise<T> {
        return this.requestFormDataWithSemantics(endpoint, formData, 'read');
    }

    async requestFormDataWrite<T>(endpoint: string, formData: FormData): Promise<T> {
        await this.writeGuards.getStore()?.(endpoint, formData);
        try {
            return await this.requestFormDataWithSemantics(endpoint, formData, 'write');
        } catch (error) {
            if (isAmbiguousTransportFailure(error)) throw new WriteOutcomeUnknownError(endpoint, error);
            throw error;
        }
    }

    private async requestFormDataWithSemantics<T>(endpoint: string, formData: FormData, semantics: RequestSemantics): Promise<T> {
        // Do not set Content-Type manually for FormData: fetch must add the multipart boundary.
        return this.readData<T>(`${this.baseUrl}${endpoint}`, {
            method: 'POST',
            headers: this.getAuthHeaders(),
            body: formData,
        }, semantics);
    }

    async request<T>(endpoint: string, data?: object): Promise<T> {
        return this.requestWrite(endpoint, data);
    }

    async requestRead<T>(endpoint: string, data?: object, options?: { timeoutMs: number }): Promise<T> {
        return this.readData<T>(`${this.baseUrl}${endpoint}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...this.getAuthHeaders() },
            body: encodeKernelJson(endpoint, data),
        }, 'read', options?.timeoutMs);
    }

    async requestReadEnvelope<T>(endpoint: string, data?: object): Promise<SiYuanResponse<T>> {
        return this.readEnvelope<T>(`${this.baseUrl}${endpoint}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...this.getAuthHeaders() },
            body: encodeKernelJson(endpoint, data),
        }, 'read');
    }

    async requestWrite<T>(endpoint: string, data?: object, options?: { timeoutMs: number }): Promise<T> {
        const body = encodeKernelJson(endpoint, data);
        await this.writeGuards.getStore()?.(endpoint, data ?? {});
        try {
            return await this.readData<T>(`${this.baseUrl}${endpoint}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...this.getAuthHeaders() },
                body,
            }, 'write', options?.timeoutMs);
        } catch (error) {
            if (isAmbiguousTransportFailure(error)) throw new WriteOutcomeUnknownError(endpoint, error);
            throw error;
        }
    }
}

/** 与 3.8.11 内核的 JSON 契约使用同一字节上限。表单和附件上传走独立通道。 */
export function encodeKernelJson(endpoint: string, data?: object): string {
    const body = JSON.stringify(data ?? {});
    const limit = endpoint === '/api/system/loginAuth' ? 64 * 1024 : 32 * 1024 * 1024;
    if (body.length <= limit / 3) return body;
    const bytes = new TextEncoder().encode(body).length;
    if (bytes > limit) {
        throw Object.assign(new Error(`内核 JSON 请求为 ${bytes} 字节，超过 ${limit} 字节上限。请缩小内容或拆成可独立回读的批次。`), {
            code: 'request_body_too_large',
        });
    }
    return body;
}

function isAmbiguousTransportFailure(error: unknown): boolean {
    if (!(error instanceof Error)) return true;
    return error.message.startsWith('Request timeout')
        || !error.message.startsWith('SiYuan API error:')
            && !error.message.startsWith('HTTP error: 4');
}
