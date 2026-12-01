import { pool } from '../db.js';
import { isStorageAdmin, requireStorageUser } from './storage-identity.js';
import { isValidSignedStorageRequest } from './storage-signed-token.js';

function parseGalleryPath(bucket, filePath) {
  if (bucket !== 'gallery') return null;
  const parts = String(filePath || '').split('/').filter(Boolean);
  if (parts.length < 3) return null;
  return { userId: parts[0], assetId: parts[1] };
}

export async function assertGalleryPathAccess(req, bucket, filePath, requireExistingItem = false) {
  const galleryPath = parseGalleryPath(bucket, filePath);
  if (!galleryPath) return;
  requireStorageUser(req);
  if (!isStorageAdmin(req.user) && galleryPath.userId !== req.user.id) {
    const error = new Error('Gallery storage path does not belong to the authenticated user');
    error.status = 403;
    throw error;
  }
  if (requireExistingItem && !isStorageAdmin(req.user)) {
    const result = await pool.query(
      `SELECT 1 FROM public.gallery_items
       WHERE user_id = $1 AND storage_bucket = $2
         AND (storage_path = $3 OR thumbnail_storage_path = $3)`,
      [req.user.id, bucket, filePath],
    );
    if (result.rowCount !== 1) {
      const error = new Error('Gallery item not found');
      error.status = 404;
      throw error;
    }
  }
}

export async function canReadGalleryObject(req, bucket, filePath) {
  if (bucket!=='gallery') return true;
  if (!parseGalleryPath(bucket,filePath)) return false;
  if (isValidSignedStorageRequest(bucket, filePath, req.query)) return true;

  const result = await pool.query(
    `SELECT user_id, is_public, status, moderation_status
     FROM public.gallery_items
     WHERE storage_bucket = $1
       AND (storage_path = $2 OR thumbnail_storage_path = $2)
     LIMIT 1`,
    [bucket, filePath],
  );
  const item = result.rows[0];
  if (!item) return false;
  if (isStorageAdmin(req.user) || (req.user?.id && req.user.id === item.user_id)) return true;
  return item.is_public === true && item.status === 'ready' && item.moderation_status === 'approved';
}

export function assertValidGalleryVideo(file, ext) {
  const galleryVideoTypes = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
  const galleryVideoExtensions = new Set(['.mp4', '.webm', '.mov']);
  const isMp4Family = ['.mp4', '.mov'].includes(ext)
    && file.buffer.subarray(4, 12).toString('ascii').includes('ftyp');
  const isWebm = ext === '.webm'
    && file.buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (!galleryVideoTypes.has(file.mimetype) || !galleryVideoExtensions.has(ext) || (!isMp4Family && !isWebm)) {
    const error = new Error('Only valid MP4, MOV or WebM video files are allowed');
    error.status = 400;
    throw error;
  }
  if (file.size > 500 * 1024 * 1024) {
    const error = new Error('Gallery video exceeds the 500 MB limit');
    error.status = 413;
    throw error;
  }
}
