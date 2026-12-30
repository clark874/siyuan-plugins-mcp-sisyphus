import { extractTimelineDocumentId, isGlobalTimelineTag, TIMELINE_TAG_PREFIX, type TimelineSnapshot } from '../ui/version-control/timeline';

// 只展开当前范围内的标签。目录时间是标签更新时间，节点时间和备注必须来自快照本身。
export async function scopedTimelineTags(
    directory: () => Promise<{ name: string; isDir?: boolean; isSymlink?: boolean }[]>,
    read: (path: string) => Promise<Uint8Array>,
    fallback: () => Promise<{ snapshots: TimelineSnapshot[] }>,
    documentId?: string,
    includeLegacy = false,
): Promise<{ snapshots: TimelineSnapshot[] }> {
    try {
        const unpack = require('node:zlib').zstdDecompressSync;
        if (!unpack) return fallback();
        const entries = await directory();
        if (!Array.isArray(entries)) throw new Error('标签目录不可用');
        const names: string[] = [];
        for (const { name, isDir, isSymlink } of entries) {
            if (!name.startsWith(TIMELINE_TAG_PREFIX)) continue;
            if (isDir || isSymlink || /[/\\\x00-\x1f]/u.test(name)) throw new Error('标签格式异常');
            const owner = extractTimelineDocumentId(name);
            if (isGlobalTimelineTag(name) || (owner ? owner === documentId : includeLegacy)) names.push(name);
        }
        const snapshots: TimelineSnapshot[] = [];
        const indexes = new Map<string, Promise<TimelineSnapshot>>();
        const decode = new TextDecoder('utf-8', { fatal: true });
        async function metadata(id: string) {
            const bytes = await read('/repo/indexes/' + id);
            const index = JSON.parse(decode.decode(unpack(bytes, { maxOutputLength: 16 * 1024 * 1024 })));
            if (index.id !== id || !Number.isSafeInteger(index.created) || index.created <= 0 || typeof index.memo !== 'string') {
                throw new Error('快照索引不完整');
            }
            return { id, memo: index.memo, created: index.created };
        }
        for (let i = 0; i < names.length; i += 4) {
            snapshots.push(...await Promise.all(names.slice(i, i + 4).map(async tag => {
                const id = decode.decode(await read('/repo/refs/tags/' + tag)).trim();
                if (!/^[a-f0-9]{40}$/u.test(id)) throw new Error('标签指向异常');
                if (!indexes.has(id)) indexes.set(id, metadata(id));
                return { ...await indexes.get(id)!, tag };
            })));
        }
        return { snapshots };
    } catch {
        // 不支持压缩格式、目录受限或并发删除时，由内核完整核验，禁止返回残缺分页。
        return fallback();
    }
}
