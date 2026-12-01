import {
  FORUM_IMMUTABLE_USER_COLUMNS,
  FORUM_PROTECTED_INSERT_COLUMNS,
  filterForumStaffUpdateColumns,
  isForumAdmin,
  isForumStaff,
  isForumTable,
} from '../../security/forum-rest-policy.js';
import { filterMarketplaceMutationColumns } from '../../security/marketplace-rest-policy.js';
import { filterEconomyMutationColumns } from '../../security/economy-rest-policy.js';
import { filterSupportQaMutationColumns } from '../../security/support-qa-rest-policy.js';
import { filterMusicMutationColumns } from '../../security/music-rest-write-policy.js';
import { filterGalleryMutationColumns } from '../../security/gallery-rest-policy.js';

const PROTECTED_COLUMNS = new Set([
  'role', 'is_super_admin', 'balance', 'likes_count', 'plays_count',
  'moderation_status', 'moderation_reviewed_by', 'moderation_reviewed_at',
  'voting_result', 'voting_likes_count', 'voting_dislikes_count',
  'chart_position', 'chart_score', 'weighted_likes_sum', 'weighted_dislikes_sum',
  'created_at', 'downloads_count', 'shares_count', 'xp', 'level', 'tier',
  'vote_weight', 'reputation_score', 'authority_score',
  'is_verified', 'verified_at', 'verified_by', 'verification_type',
  'is_blocked', 'blocked_at', 'blocked_by', 'blocked_reason',
]);

function isAdminUser(user) {
  if (user?.role === 'service_role') return true;
  const r = (user?.app_role || '').toLowerCase();
  return r === 'admin' || r === 'super_admin' || r === 'superadmin';
}

function filterProtectedCols(cols, user) {
  if (isAdminUser(user)) return cols;
  return cols.filter(c => !PROTECTED_COLUMNS.has(c));
}

function filterUpdateCols(cols, user, table) {
  const filtered = filterProtectedCols(cols, user);
  if (!isForumTable(table) || isForumAdmin(user)) return filtered;
  if (isForumStaff(user)) return filterForumStaffUpdateColumns(table, cols, user);
  return filtered.filter(c => !FORUM_IMMUTABLE_USER_COLUMNS.has(c));
}

function filterInsertCols(cols, user, table) {
  const filtered = filterProtectedCols(cols, user);
  if (!isForumTable(table) || isForumAdmin(user)) return filtered;
  if (table === 'forum_warning_appeals') {
    return filtered.filter(c => !FORUM_PROTECTED_INSERT_COLUMNS.has(c)
      && c !== 'resolved_by' && c !== 'moderator_response');
  }
  if (isForumStaff(user)) return filtered;
  return filtered.filter(c => !FORUM_PROTECTED_INSERT_COLUMNS.has(c));
}

export function getMutationColumns(table, row, user, operation) {
  const isInsert = operation === 'insert';
  const validCols = Object.keys(row).filter(c => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(c));
  let columns = isInsert ? filterInsertCols(validCols, user, table) : filterUpdateCols(validCols, user, table);
  columns = filterMarketplaceMutationColumns(table, columns, user, isInsert);
  columns = filterEconomyMutationColumns(table, columns, user, operation);
  columns = filterSupportQaMutationColumns(table, columns, user, operation);
  columns = filterMusicMutationColumns(table, columns, user, isInsert);
  return filterGalleryMutationColumns(table, columns, user, isInsert);
}
