import { isStorageAdmin } from './storage-identity.js';

export function assertAdvertisingStorageAccess(req, bucket) {
  if (bucket !== 'ad-creatives') return;
  if (!isStorageAdmin(req.user)) {
    const error = new Error('Administrator access required for advertising assets');
    error.status = 403;
    error.code = 'ADMIN_REQUIRED';
    throw error;
  }
}

export function assertAdvertisingFile(req, file, bucket) {
  if (bucket !== 'ad-creatives') return;
  const mime = String(file?.mimetype || req.headers['content-type'] || '').split(';')[0].toLowerCase();
  const size = Number(file?.size ?? (Buffer.isBuffer(req.body) ? req.body.length : 0));
  const maxBytes = mime.startsWith('video/')
    ? 100 * 1024 * 1024
    : mime.startsWith('audio/')
      ? 30 * 1024 * 1024
      : 10 * 1024 * 1024;
  if (!/^(image|audio|video)\//.test(mime)) {
    const error = new Error('Only image, audio or video advertising assets are allowed');
    error.status = 400;
    throw error;
  }
  if (size <= 0) {
    const error = new Error('Advertising asset is empty or unreadable');
    error.status = 400;
    throw error;
  }
  if (size > maxBytes) {
    const error = new Error('Advertising asset exceeds its size limit');
    error.status = 413;
    throw error;
  }
}
