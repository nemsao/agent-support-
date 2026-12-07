import { ipcMain, shell } from 'electron';
import QuotePipelineService from '../../../src/services/quote/QuotePipelineService';
import Logger from '../../../src/utils/Logger';

/** IPC for the multi-agent quote pipeline (config, request list, approval). */
export function registerQuotePipelineIpc(): void {
  const pipeline = () => QuotePipelineService.getInstance();
  const wrap = (name: string, fn: (args: any) => any) => {
    ipcMain.handle(`quote:${name}`, async (_e, args: any = {}) => {
      try { return { success: true, ...(await fn(args)) }; }
      catch (e: any) {
        Logger.warn(`[quotePipelineIpc] ${name}: ${e.message}`);
        return { success: false, error: e.message };
      }
    });
  };

  wrap('getConfig', () => ({ config: pipeline().getConfig() }));
  wrap('saveConfig', ({ config }) => ({ config: pipeline().saveConfig(config) }));
  wrap('listRequests', ({ limit }) => ({ requests: pipeline().listRequests(limit) }));
  wrap('getRequest', ({ requestId }) => ({ request: pipeline().getRequestDetail(String(requestId)) }));
  wrap('approve', async ({ requestId }) => { await pipeline().approve(String(requestId)); return {}; });
  wrap('reject', ({ requestId, reason }) => { pipeline().reject(String(requestId), String(reason || '')); return {}; });
  wrap('setItemPrice', async ({ requestId, itemId, unitPrice }) => {
    await pipeline().setItemPrice(String(requestId), String(itemId), Number(unitPrice));
    return {};
  });
  wrap('regenerate', async ({ requestId }) => { await pipeline().regenerate(String(requestId)); return {}; });
  wrap('openDocument', async ({ requestId }) => {
    const request = pipeline().getRequestDetail(String(requestId));
    if (!request?.document_path) throw new Error('Chưa có file báo giá.');
    const error = await shell.openPath(request.document_path);
    if (error) throw new Error(error);
    return {};
  });
}
