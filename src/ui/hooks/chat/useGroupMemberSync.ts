/**
 * useGroupMemberSync — LOCAL-ONLY build.
 *
 * Upstream scans group members through the Deplao server (POST deplaoapp.com/api/scan/group, sends the Zalo cookie).
 * In this build that cloud scan is disabled: syncMembers always runs the normal local sync (syncZaloGroups →
 * getGroupInfo + member enrichment through the Zalo API on this machine). No consent dialog, no data leaves the machine.
 */
import { useCallback } from 'react';
import { buildZaloAuth } from '@/lib/ipc';
import { useAccountStore } from '@/store/accounts/accountStore';
import { useAppStore } from '@/store/app/appStore';
import { syncZaloGroups } from '@/lib/zalo/zaloGroupUtils';
import { tr } from '../../../shared/i18n';

interface UseGroupMemberSyncOptions {
  accountId: string;
  groupId: string;
  onMembersSynced?: () => void;
}

/** synced = scanned + saved; declined = the user refused; skipped = not agreed and not asked; failed = error. */
export type GroupMemberSyncOutcome = 'synced' | 'declined' | 'skipped' | 'failed';

interface UseGroupMemberSyncResult {
  /**
   * Syncs the group members with the local Zalo API.
   * `askConsent`: kept for upstream API compatibility. true = an explicit user action → run the local sync;
   * false = a passive refresh (e.g. the members panel reload button, which already refreshes on its own) → 'skipped'.
   */
  syncMembers: (options?: { askConsent?: boolean }) => Promise<GroupMemberSyncOutcome>;
}

export function useGroupMemberSync({
  accountId,
  groupId,
  onMembersSynced,
}: UseGroupMemberSyncOptions): UseGroupMemberSyncResult {
  const syncMembers = useCallback(async (options: { askConsent?: boolean } = {}): Promise<GroupMemberSyncOutcome> => {
    if (!accountId || !groupId) return 'failed';
    if (!options.askConsent) return 'skipped';

    // The correct account of the group (not the account selected elsewhere)
    const accountState = useAccountStore.getState();
    const account = accountState.accounts.find((item) => item.zalo_id === accountId) ?? accountState.getActiveAccount();
    if (!account || account.zalo_id !== accountId) return 'failed';

    try {
      const auth = buildZaloAuth(account, accountId);
      await syncZaloGroups({
        activeAccountId: accountId,
        auth,
        groupId,
        onPhase1Done: async () => { onMembersSynced?.(); },
        onGroupEnriched: async () => { onMembersSynced?.(); },
      });
      onMembersSynced?.();
      return 'synced';
    } catch (err: any) {
      console.warn('[useGroupMemberSync] local sync failed:', err?.message || err);
      useAppStore.getState().showNotification(
        tr('Không quét được thành viên: {{error}}', { error: err?.message || String(err) }), 'error');
      return 'failed';
    }
  }, [accountId, groupId, onMembersSynced]);

  return { syncMembers };
}
