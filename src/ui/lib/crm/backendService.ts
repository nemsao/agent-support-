/**
 * backendService.ts — LOCAL-ONLY build.
 *
 * Upstream calls the deplaoapp.com server for the Zalo group CRM:
 *   POST /api/scan/group           → hidden group member scan (sends the Zalo cookie + IMEI)
 *   POST /api/shared-groups/submit → share a group into the public shared library
 *   GET  /api/shared-groups/list   → shared group library list
 * In this build ALL of them are disabled: no function here makes a network call. The signatures are kept so upstream
 * code still compiles; they return "disabled" results that callers already handle (success: false / empty list).
 * Group member scans run locally instead (hooks/chat/useGroupMemberSync.ts, GroupMembersTab handleScanTab).
 *
 * Only the shared group-category taxonomy is used for real (BulkImportGroupsModal classifies imported groups with it).
 */

import { tr } from '../../../shared/i18n';

interface ScanGroupResult {
  success: boolean;
  groupId: string;
  /** CONSENT_REQUIRED / NO_SESSION kept from upstream; DISABLED = cloud scan is off in the LOCAL-ONLY build. */
  code?: 'CONSENT_REQUIRED' | 'NO_SESSION' | 'DISABLED';
  totalMembers: number;
  members: Array<{
    userId: string;
    displayName: string;
    zaloName: string;
    avatar: string;
    accountStatus: number;
    type: number;
    lastUpdateTime: number;
    globalId: string;
    id: string;
  }>;
  error?: string;
}

// ─── API Methods (disabled) ─────────────────────────────────────────────────

/** LOCAL-ONLY: the cloud hidden-member scan is disabled; never sends anything. Use the local sync instead. */
export async function scanGroupViaBackend(params: {
  pageId: string;
  cookie: string;
  imei: string;
  groupId: string;
}): Promise<ScanGroupResult> {
  return {
    success: false, code: 'DISABLED', groupId: params.groupId, totalMembers: 0, members: [],
    error: tr('Tính năng máy chủ Deplao (deplaoapp.com) đã bị tắt trong bản LOCAL-ONLY'),
  };
}

// ─── Shared Groups Types ────────────────────────────────────────────────────

export interface SharedGroupCategory {
  id: number;
  name: string;
  icon: string;
  count?: number;
}

export const DEFAULT_CATEGORIES: SharedGroupCategory[] = [
  { id: 1, name: 'Kinh doanh', icon: '💼' },
  { id: 2, name: tr('Bất động sản'), icon: '🏠' },
  { id: 3, name: tr('Giáo dục'), icon: '📚' },
  { id: 4, name: tr('Công nghệ'), icon: '💻' },
  { id: 5, name: tr('Sức khỏe'), icon: '🏥' },
  { id: 6, name: tr('Du lịch'), icon: '✈️' },
  { id: 7, name: tr('Ẩm thực'), icon: '🍜' },
  { id: 8, name: tr('Thời trang'), icon: '👗' },
  { id: 9, name: tr('Mỹ phẩm'), icon: '💄' },
  { id: 10, name: tr('Thực phẩm chức năng'), icon: '💊' },
  { id: 11, name: tr('Mẹ và bé'), icon: '👶' },
  { id: 12, name: tr('Nội thất'), icon: '🛋️' },
  { id: 13, name: tr('Ô tô - Xe máy'), icon: '🚗' },
  { id: 14, name: tr('Điện tử'), icon: '📱' },
  { id: 15, name: tr('Thể thao'), icon: '⚽' },
  { id: 16, name: tr('Thú cưng'), icon: '🐾' },
  { id: 17, name: tr('Nhà hàng - Khách sạn'), icon: '🏨' },
  { id: 99, name: tr('Khác'), icon: '📁' },
];

export interface SharedGroupItem {
  shareId: string;
  groupId: string;
  groupName: string;
  groupAvatar: string;
  groupLink: string;           // Zalo group link (https://zalo.me/g/...)
  memberCount: number;
  category: SharedGroupCategory;
  note?: string;               // Note when sharing
  submittedBy: string;         // Display name
  submittedByUid?: string;     // UID Zalo
  submittedByAvatar?: string;  // Avatar
  approvedAt?: string;
  status: 'pending' | 'approved' | 'rejected';
}

export interface SharedGroupsListResponse {
  success: boolean;
  items: SharedGroupItem[];
  pagination: { page: number; limit: number; total: number };
  categories: SharedGroupCategory[];
}

// ─── Shared Groups API (disabled) ───────────────────────────────────────────

/** LOCAL-ONLY: sharing a group to the cloud library is disabled; never sends anything. */
export async function submitSharedGroup(_params: {
  pageId: string;
  groupId: string;
  groupName: string;
  groupAvatar: string;
  groupLink: string;
  memberCount: number;
  categoryId: number;
  note?: string;
}): Promise<{ success: boolean; shareId: string; status: string; message: string }> {
  return { success: false, shareId: '', status: 'disabled', message: tr('Tính năng máy chủ Deplao (deplaoapp.com) đã bị tắt trong bản LOCAL-ONLY') };
}

/** LOCAL-ONLY: the cloud shared group library is disabled; always an empty list. */
export async function getSharedGroups(params: {
  pageId: string;
  categoryId?: number;
  page?: number;
  limit?: number;
}): Promise<SharedGroupsListResponse> {
  return {
    success: false,
    items: [],
    pagination: { page: params.page || 1, limit: params.limit || 0, total: 0 },
    categories: DEFAULT_CATEGORIES,
  };
}
