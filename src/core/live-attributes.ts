import type { SiYuanClient } from '../api/client';
import * as blockApi from '../api/block';
import PromiseLimitPool from '../shared/promise-pool';

type Attrs = Record<string, string>;

// 每次都读取实时属性，写入后的核验不得复用写入前的数据。
export async function readLiveBlockAttrs(client: SiYuanClient, ids: string[], strictScan = false): Promise<Record<string, Attrs>> {
    const unique = [...new Set(ids)];
    const result: Record<string, Attrs> = Object.create(null);
    for (let offset = 0; offset < unique.length; offset += 128) {
        const batch = unique.slice(offset, offset + 128);
        const values = batch.length === 1 && !strictScan ? undefined
            : await blockApi.batchGetBlockAttrs(client, batch).catch(() => undefined);
        const pool = new PromiseLimitPool<void>(8);
        for (const id of batch) {
            const attrs = values && Object.prototype.hasOwnProperty.call(values, id) && values[id];
            if (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) {
                result[id] = attrs;
            } else if (values !== undefined && strictScan) {
                // 覆盖文档时，批读缺项可能意味着扫描期间文档发生变化，直接停止。
                throw new Error(`fs.write overwrite safety scan could not read live attributes for block ${id}; refusing to continue.`);
            } else {
                pool.add(async () => {
                    const current = await blockApi.getBlockAttrs(client, id);
                    if (!current || typeof current !== 'object' || Array.isArray(current)) throw new Error(`无法读取块 ${id} 的实时属性。`);
                    result[id] = current;
                });
            }
        }
        await pool.awaitAll();
    }
    return result;
}
