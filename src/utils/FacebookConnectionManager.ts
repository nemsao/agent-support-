/**
 * FacebookConnectionManager.ts
 * Tương tự ConnectionManager.ts cho Zalo
 * Single Source of Truth cho tất cả Facebook connections
 */

import { FacebookService } from '../services/facebook/FacebookService';
import Logger from './Logger';

class FacebookConnectionManager {
  private static connections = new Map<string, FacebookService>();
  /** Accounts that should stay online (auto-reconnect); an explicit disconnect removes them. */
  private static wanted = new Set<string>();

  /**
   * Lấy hoặc tạo FacebookService instance
   * Nếu đã có instance với accountId này → trả về instance cũ
   */
  public static async getOrCreate(accountId: string, cookie: string, proxyId?: number | null): Promise<FacebookService> {
    this.wanted.add(accountId);
    if (this.connections.has(accountId)) {
      const existing = this.connections.get(accountId)!;
      const status = existing.getStatus();
      if (status === 'connected' || status === 'connecting') {
        if (proxyId !== undefined) existing.setProxy(proxyId);
        return existing;
      }
      // Dead (error / cookie_expired / disconnected): returning it would look like
      // success while nothing is connected, so rebuild it from scratch.
      Logger.log(`[FacebookConnectionManager] Recreating ${accountId} (status=${status})`);
      await this.drop(accountId);
    }
    const service = await FacebookService.getInstance(accountId, cookie, proxyId);
    this.connections.set(accountId, service);
    return service;
  }

  public static isWanted(accountId: string): boolean { return this.wanted.has(accountId); }
  public static markWanted(accountId: string): void { this.wanted.add(accountId); }
  public static wantedIds(): string[] { return Array.from(this.wanted); }

  /** Tear down an instance without forgetting that the account should be online. */
  private static async drop(accountId: string): Promise<void> {
    const service = this.connections.get(accountId);
    if (service) await service.disconnect().catch(() => {});
    FacebookService.removeInstance(accountId);
    this.connections.delete(accountId);
  }

  /**
   * Lấy existing instance (không tạo mới)
   */
  public static get(accountId: string): FacebookService | null {
    return this.connections.get(accountId) || null;
  }

  /**
   * Ngắt kết nối 1 account
   */
  public static async disconnect(accountId: string): Promise<void> {
    this.wanted.delete(accountId);
    const service = this.connections.get(accountId);
    if (service) {
      await service.disconnect();
      FacebookService.removeInstance(accountId);
      this.connections.delete(accountId);
      Logger.log(`[FacebookConnectionManager] Disconnected: ${accountId}`);
    }
  }

  /**
   * Ngắt tất cả connections
   */
  public static async disconnectAll(): Promise<void> {
    const ids = Array.from(this.connections.keys());
    await Promise.allSettled(ids.map(id => this.disconnect(id)));
    Logger.log(`[FacebookConnectionManager] All disconnected`);
  }

  /**
   * Lấy tất cả connected account IDs
   */
  public static getConnectedIds(): string[] {
    return Array.from(this.connections.entries())
      .filter(([, svc]) => svc.isConnected())
      .map(([id]) => id);
  }

  /**
   * Health check tất cả connections
   */
  public static async healthCheckAll(): Promise<Array<{
    accountId: string;
    alive: boolean;
    listenerConnected: boolean;
    reason?: string;
  }>> {
    const results = await Promise.allSettled(
      Array.from(this.connections.entries()).map(async ([id, svc]) => {
        const health = await svc.checkHealth();
        return { accountId: id, ...health };
      })
    );

    return results.map((r, i) => {
      const id = Array.from(this.connections.keys())[i];
      if (r.status === 'fulfilled') return r.value;
      return { accountId: id, alive: false, listenerConnected: false, reason: 'check_failed' };
    });
  }
}

export default FacebookConnectionManager;

