const MUSIC_TABLES = new Set([
  'tracks',
  'copyright_requests',
  'moderation_events',
  'track_health_reports',
  'addon_services',
  'track_addons',
  'silk_releases',
  'silk_release_assets',
  'silk_release_requests',
  'silk_release_events',
  'silk_release_comments',
  'silk_royalty_statements',
  'silk_royalty_lines',
]);

const SILK_TABLES = new Set([...MUSIC_TABLES].filter((table) => table.startsWith('silk_')));

export function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

export function requireAuthenticated(user) {
  if (!user?.id || user.role === 'anon') {
    throw httpError(401, 'Authentication required', 'AUTH_REQUIRED');
  }
}

export function isMusicTable(table) {
  return MUSIC_TABLES.has(table);
}

export function isMusicAdmin(user) {
  if (user?.role === 'service_role') return true;
  const role = String(user?.app_role || '').toLowerCase();
  return role === 'admin' || role === 'super_admin' || role === 'superadmin';
}

export function isTrackStaff(user) {
  if (isMusicAdmin(user)) return true;
  return String(user?.app_role || '').toLowerCase() === 'moderator'
    && user?.permissions?.includes('moderation');
}

export function isSilkTable(table) {
  return SILK_TABLES.has(table);
}
