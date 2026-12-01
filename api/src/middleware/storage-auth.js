import { hasStorageUser } from '../security/storage-identity.js';

export function requireStorageAuth(req, res, next) {
  if (!hasStorageUser(req.user)) {
    return res.status(401).json({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
  }
  next();
}
