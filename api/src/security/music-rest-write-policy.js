import { httpError, isMusicAdmin, isMusicTable, isTrackStaff, requireAuthenticated } from './music-rest-access.js';
import { ADMIN_RELEASE_DELETE_FILTER, USER_RELEASE_PROTECTED_COLUMNS } from './silk-release-rest-policy.js';

// Текст тот же, что поднимает триггер базы (P0001): по нему ошибка удаления получает статус 409.
const TRACK_DELETE_PROTECTED_MESSAGE = 'Сначала отмените дистрибуцию / связь с релизом и снимите метку «В релиз»';

export function markTrackDeleteError(error) {
  if (error?.code === 'P0001' && error.message === TRACK_DELETE_PROTECTED_MESSAGE) error.status = 409;
  return error;
}

const USER_TRACK_PROTECTED_COLUMNS = new Set([
  'generated_lyrics_id',
  'id', 'user_id', 'created_at', 'status', 'moderation_status', 'moderation_reviewed_by',
  'moderation_reviewed_at', 'moderation_notes', 'moderation_rejection_reason',
  'audio_url', 'cover_url', 'source_type', 'content_sha256',
  'copyright_check_status', 'copyright_check_result', 'copyright_checked_at',
  'plagiarism_check_status', 'plagiarism_check_result',
  'distribution_status', 'distribution_submitted_at',
  'distribution_reviewed_at', 'distribution_rejection_reason', 'distribution_platforms',
  'processing_stage', 'processing_progress', 'master_audio_url', 'isrc_code', 'upc_code',
  'provider_task_id', 'suno_audio_id', 'normalized_audio_url', 'original_audio_url',
  'wav_url', 'wav_expires_at',
  'blockchain_hash', 'blockchain_timestamp', 'certificate_url', 'deposit_id',
]);

export function assertMusicMutationAccess(table, user, operation, row = {}) {
  if (!isMusicTable(table)) return;
  requireAuthenticated(user);

  if (table === 'tracks') return;
  if (['copyright_requests', 'moderation_events', 'track_health_reports'].includes(table)) {
    if (user.role === 'service_role') return;
    throw httpError(403, 'Moderation data can only be changed through a server command', 'MODERATION_RPC_REQUIRED');
  }
  if (table === 'addon_services') {
    if (!isMusicAdmin(user)) throw httpError(403, 'Administrator access required', 'ADMIN_REQUIRED');
    return;
  }
  if (table === 'track_addons') {
    if (isMusicAdmin(user) || operation === 'insert') return;
    throw httpError(403, 'Track addons are server managed', 'TRACK_ADDON_SERVER_MANAGED');
  }
  if (
    table === 'silk_releases'
    && operation === 'update'
    && Object.prototype.hasOwnProperty.call(row, 'status')
    && user.role !== 'service_role'
  ) {
    throw httpError(403, 'Release status can only be changed through RPC', 'SILK_RPC_REQUIRED');
  }
  if (table === 'silk_release_requests' && user.role !== 'service_role') {
    throw httpError(403, 'Release requests can only be changed through RPC', 'SILK_RPC_REQUIRED');
  }
  if (isMusicAdmin(user)) return;

  if (table === 'silk_releases') {
    return;
  }
  if (table === 'silk_release_assets') return;
  if (table === 'silk_release_events' && operation === 'insert') {
    if (!['created', 'asset_uploaded'].includes(row?.event_type)) {
      throw httpError(403, 'Invalid user release event', 'INVALID_RELEASE_EVENT');
    }
    return;
  }
  if (table === 'silk_release_comments' && operation === 'insert') return;

  throw httpError(403, 'Administrator access required', 'ADMIN_REQUIRED');
}

export function applyMusicInsertOwnership(table, row, user) {
  if (!isMusicTable(table) || isMusicAdmin(user)) return row;
  if (table === 'silk_release_assets') {
    return {
      ...row,
      user_id: user.id,
      storage_bucket: 'tracks',
      public_url: null,
      validation_status: 'valid',
      validation_notes: null,
    };
  }
  if (table === 'track_addons') {
    return { ...row, user_id: user.id, status: 'pending', result_url: null };
  }
  if (table === 'tracks') {
    if (!row.audio_url) return { ...row, user_id: user.id };
    return {
      ...row,
      user_id: user.id,
      source_type: 'uploaded',
      status: 'pending',
      moderation_status: 'none',
      is_public: false,
      content_sha256: null,
      copyright_check_status: 'checking',
      copyright_check_result: null,
      plagiarism_check_status: 'pending',
      plagiarism_check_result: null,
    };
  }
  if (table === 'silk_releases' || table === 'silk_release_requests') {
    return { ...row, user_id: user.id };
  }
  if (table === 'silk_release_events') {
    return { ...row, actor_id: user.id, from_status: null, to_status: null };
  }
  if (table === 'silk_release_comments') return { ...row, author_id: user.id, is_admin_note: false };
  return row;
}

export function filterMusicMutationColumns(table, columns, user, isInsert = false) {
  if (!isMusicTable(table) || isMusicAdmin(user)) return columns;
  if (table === 'tracks') {
    const protectedColumns = isInsert
      ? new Set([...USER_TRACK_PROTECTED_COLUMNS].filter((column) => ![
        'user_id', 'audio_url', 'cover_url', 'source_type',
        'copyright_check_status', 'copyright_check_result', 'copyright_checked_at',
        'plagiarism_check_status', 'plagiarism_check_result',
      ].includes(column)))
      : USER_TRACK_PROTECTED_COLUMNS;
    return columns.filter((column) => !protectedColumns.has(column));
  }
  if (table === 'track_addons') {
    const allowed = new Set(['track_id', 'user_id', 'addon_service_id', 'status', 'result_url']);
    return columns.filter((column) => allowed.has(column));
  }
  if (table === 'silk_releases') {
    const protectedColumns = isInsert
      ? new Set([...USER_RELEASE_PROTECTED_COLUMNS].filter((column) => !['user_id'].includes(column)))
      : USER_RELEASE_PROTECTED_COLUMNS;
    return columns.filter((column) => !protectedColumns.has(column));
  }
  if (table === 'silk_release_assets') {
    const protectedColumns = new Set(['id', 'created_at', 'updated_at']);
    if (!isInsert) {
      protectedColumns.add('user_id');
      protectedColumns.add('validation_status');
      protectedColumns.add('validation_notes');
    }
    return columns.filter((column) => !protectedColumns.has(column));
  }
  if (table === 'silk_release_requests') {
    const allowed = new Set(['release_id', 'user_id', 'request_type', 'message', 'status']);
    return columns.filter((column) => allowed.has(column));
  }
  if (table === 'silk_release_events') {
    const allowed = new Set(['release_id', 'actor_id', 'event_type', 'payload']);
    return columns.filter((column) => allowed.has(column));
  }
  if (table === 'silk_release_comments') {
    const allowed = new Set(['release_id', 'author_id', 'is_admin_note', 'body']);
    return columns.filter((column) => allowed.has(column));
  }
  return [];
}

export function getMusicMutationScope(table, user, startIndex = 1, operation = 'update') {
  if (!isMusicTable(table)) return { sql: '', params: [] };
  requireAuthenticated(user);

  if (table === 'tracks') {
    if (isTrackStaff(user)) return { sql: '', params: [] };
    return { sql: `"user_id" = $${startIndex}`, params: [user.id] };
  }
  if (table === 'track_addons') {
    if (isMusicAdmin(user)) return { sql: '', params: [] };
    return {
      sql: `EXISTS (
        SELECT 1 FROM public.tracks music_track
        WHERE music_track.id = "track_id" AND music_track.user_id = $${startIndex}
      )`,
      params: [user.id],
    };
  }
  if (isMusicAdmin(user)) {
    if (table === 'silk_releases' && operation === 'delete') {
      return { sql: ADMIN_RELEASE_DELETE_FILTER, params: [] };
    }
    return { sql: '', params: [] };
  }
  if (table === 'silk_releases') {
    return {
      sql: `"user_id" = $${startIndex} AND "status" IN ('draft', 'ready', 'needs_changes', 'rejected')`,
      params: [user.id],
    };
  }
  if (table === 'silk_release_assets') {
    return {
      sql: `"user_id" = $${startIndex} AND EXISTS (
        SELECT 1 FROM public.silk_releases music_release
        WHERE music_release.id = "release_id"
          AND music_release.user_id = $${startIndex}
          AND music_release.status IN ('draft', 'ready', 'needs_changes', 'rejected')
      )`,
      params: [user.id],
    };
  }
  return { sql: 'FALSE', params: [] };
}
