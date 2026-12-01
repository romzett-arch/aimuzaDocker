import { isMusicAdmin, isMusicTable, isTrackStaff } from './music-rest-access.js';

export function getMusicReadScope(table, user, startIndex = 1) {
  if (!isMusicTable(table)) return { sql: '', params: [] };

  if (table === 'tracks') {
    if (isTrackStaff(user)) return { sql: '', params: [] };
    const publicTrack = `(
      "is_public" IS TRUE
      AND "status" = 'completed'
      AND COALESCE("is_in_my_releases", FALSE) IS FALSE
    )`;
    if (!user?.id) return { sql: publicTrack, params: [] };
    return {
      sql: `("user_id" = $${startIndex} OR ${publicTrack})`,
      params: [user.id],
    };
  }

  if (table === 'copyright_requests') {
    if (isTrackStaff(user)) return { sql: '', params: [] };
    if (!user?.id) return { sql: 'FALSE', params: [] };
    return { sql: `"user_id" = $${startIndex}`, params: [user.id] };
  }

  if (table === 'track_health_reports') {
    if (isTrackStaff(user)) return { sql: '', params: [] };
    if (!user?.id) return { sql: 'FALSE', params: [] };
    return {
      sql: `EXISTS (SELECT 1 FROM public.tracks moderation_track WHERE moderation_track.id = "track_id" AND moderation_track.user_id = $${startIndex})`,
      params: [user.id],
    };
  }

  if (table === 'moderation_events') {
    if (isTrackStaff(user)) return { sql: '', params: [] };
    if (!user?.id) return { sql: 'FALSE', params: [] };
    return { sql: `"track_user_id" = $${startIndex}`, params: [user.id] };
  }

  if (table === 'addon_services') {
    if (isMusicAdmin(user)) return { sql: '', params: [] };
    return { sql: '"is_active" IS TRUE', params: [] };
  }

  if (table === 'track_addons') {
    if (isMusicAdmin(user)) return { sql: '', params: [] };
    if (!user?.id) return { sql: 'FALSE', params: [] };
    return {
      sql: `EXISTS (
        SELECT 1 FROM public.tracks music_track
        WHERE music_track.id = "track_id" AND music_track.user_id = $${startIndex}
      )`,
      params: [user.id],
    };
  }

  if (isMusicAdmin(user)) return { sql: '', params: [] };
  if (!user?.id) return { sql: 'FALSE', params: [] };

  if (['silk_releases', 'silk_release_assets', 'silk_release_requests', 'silk_royalty_statements'].includes(table)) {
    return { sql: `"user_id" = $${startIndex}`, params: [user.id] };
  }
  if (table === 'silk_release_events' || table === 'silk_release_comments') {
    return {
      sql: `EXISTS (
        SELECT 1 FROM public.silk_releases music_release
        WHERE music_release.id = "release_id" AND music_release.user_id = $${startIndex}
      )`,
      params: [user.id],
    };
  }
  if (table === 'silk_royalty_lines') {
    return {
      sql: `EXISTS (
        SELECT 1 FROM public.silk_royalty_statements music_statement
        WHERE music_statement.id = "statement_id" AND music_statement.user_id = $${startIndex}
      )`,
      params: [user.id],
    };
  }
  return { sql: 'FALSE', params: [] };
}
