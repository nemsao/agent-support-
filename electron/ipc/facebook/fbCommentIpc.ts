import { ipcMain } from 'electron';
import BufferCommentService from '../../../src/services/facebook/buffer/BufferCommentService';
import Logger from '../../../src/utils/Logger';

/** IPC for answering Facebook Page comments through Buffer Community. */
export function registerFbCommentIpc(): void {
  const service = () => BufferCommentService.getInstance();
  const wrap = (name: string, fn: (args: any) => any) => {
    ipcMain.handle(`fbComment:${name}`, async (_e, args: any = {}) => {
      try { return { success: true, ...(await fn(args)) }; }
      catch (e: any) {
        Logger.warn(`[fbCommentIpc] ${name}: ${e.message}`);
        return { success: false, error: e.message };
      }
    });
  };

  wrap('getConfig', () => ({ config: service().getConfig(), status: service().getStatus() }));
  wrap('saveConfig', ({ config }) => ({ config: service().saveConfig(config) }));
  wrap('getStatus', () => ({ status: service().getStatus() }));
  wrap('listReplies', ({ limit, status }) => ({ replies: service().listReplies(limit, status || undefined) }));
  wrap('runNow', async () => ({ status: await service().runNow() }));
  wrap('connect', async () => ({ pages: await service().connect(), status: service().getStatus(), config: service().getConfig() }));
  wrap('approve', ({ key, reply }) => { service().approve(String(key), reply === undefined ? undefined : String(reply)); return {}; });
  wrap('updateReply', ({ key, reply }) => { service().updateReply(String(key), String(reply ?? '')); return {}; });
  wrap('skip', ({ key }) => { service().skip(String(key)); return {}; });
  wrap('allowResend', ({ key }) => { service().allowResend(String(key)); return {}; });
  wrap('confirmSent', ({ key }) => { service().confirmSent(String(key)); return {}; });
}
