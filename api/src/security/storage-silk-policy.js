import { pool } from '../db.js';
import { isStorageAdmin, requireStorageUser } from './storage-identity.js';

export function parseSilkPath(bucket, filePath) {
  if (bucket !== 'tracks') return null;
  const parts = String(filePath || '').split('/').filter(Boolean);
  if (parts[0] !== 'silk-releases' || parts.length < 4) return null;
  return { userId: parts[1], releaseId: parts[2] };
}

export async function assertSilkPathAccess(req, bucket, filePath) {
  const silkPath = parseSilkPath(bucket, filePath);
  if (!silkPath) return;
  requireStorageUser(req);
  if (isStorageAdmin(req.user)) return;
  if (silkPath.userId !== req.user.id) {
    const error = new Error('Storage path does not belong to the authenticated user');
    error.status = 403;
    throw error;
  }
  const result = await pool.query(
    'SELECT 1 FROM public.silk_releases WHERE id = $1 AND user_id = $2',
    [silkPath.releaseId, req.user.id],
  );
  if (result.rowCount !== 1) {
    const error = new Error('Release not found');
    error.status = 404;
    throw error;
  }
}
