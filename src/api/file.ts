import type { SiYuanClient } from './client';
import type {
    IReqExportMdContent,
    IResExportMdContent,
} from '../types/api';

/** 仅覆盖本次导出，省略的参数沿用内核默认行为。 */
export async function exportMdContent(
    client: SiYuanClient,
    request: IReqExportMdContent
): Promise<IResExportMdContent> {
    return client.requestRead<IResExportMdContent>('/api/export/exportMdContent', request);
}
