export function isStorageAdmin(user) {
  if (user?.role === 'service_role') return true;
  const role = String(user?.app_role || '').toLowerCase();
  return role === 'admin' || role === 'super_admin' || role === 'superadmin';
}

export function hasStorageUser(user) {
  return Boolean(user?.id) && user.id !== 'anon';
}

export function requireStorageUser(req) {
  if (!hasStorageUser(req.user)) {
    const error = new Error('Authentication required');
    error.status = 401;
    throw error;
  }
}
