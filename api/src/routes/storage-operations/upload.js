import fs from 'node:fs';
import path from 'node:path';
import { assertAdvertisingFile, assertAdvertisingStorageAccess } from '../../security/storage-advertising-policy.js';
import { assertGalleryPathAccess, assertValidGalleryVideo } from '../../security/storage-gallery-policy.js';
import { assertOwnedMediaPath } from '../../security/storage-path-policy.js';
import { assertSilkPathAccess } from '../../security/storage-silk-policy.js';
import { safePath } from '../../services/storage-paths.js';

const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  '.mp3', '.wav', '.ogg', '.flac', '.aac',
  '.mp4', '.webm', '.mov',
  '.jpg', '.jpeg', '.jfif', '.png', '.gif', '.webp',
  '.pdf', '.zip', '.json', '.txt', '.csv', '.xml', '.xlsx',
  '.html', // сертификаты депонирования (lyrics-deposit, track-deposit)
]);

// Создаём директорию если нет
function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

async function writeStorageObject(req, res, upsert) {
  try {
    const bucket = req.params.bucket;
    const filePath = req.params[0] || (!upsert ? req.body?.path : undefined);

    if (!bucket || !filePath) {
      return res.status(400).json({ error: 'Bucket and path required' });
    }

    await assertSilkPathAccess(req, bucket, filePath);
    await assertGalleryPathAccess(req, bucket, filePath);
    assertAdvertisingStorageAccess(req, bucket);
    assertOwnedMediaPath(req.user, bucket, filePath);

    if (!upsert && !/^[a-zA-Z0-9_-]+$/.test(bucket)) {
      return res.status(400).json({ error: 'Invalid bucket name' });
    }

    const ext = path.extname(filePath).toLowerCase();
    const isCertificatesBucket = bucket === 'certificates';
    const isAllowedExt = ALLOWED_UPLOAD_EXTENSIONS.has(ext) || isCertificatesBucket;
    if (ext && !isAllowedExt) {
      return res.status(400).json({ error: 'File type not allowed' });
    }

    const file = req.files?.[0];
    assertAdvertisingFile(req, file, bucket);
    const fullPath = safePath(bucket, filePath);
    if (!fullPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }
    ensureDir(path.dirname(fullPath));

    if (file) {
      if (bucket === 'gallery') assertValidGalleryVideo(file, ext);
      fs.writeFileSync(fullPath, file.buffer);
    } else if (Buffer.isBuffer(req.body)) {
      fs.writeFileSync(fullPath, req.body);
    } else {
      if (!upsert && req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
        // Try to detect if body has data (non-JSON upload)
        const ct = req.headers['content-type'] || '';
        if (ct.startsWith('image/') || ct.startsWith('audio/') || ct.startsWith('video/') || ct === 'application/octet-stream') {
          // Body should be a buffer — express raw parser would handle this
          return res.status(400).json({ error: 'File body not readable. Check Content-Type.' });
        }
      }
      return res.status(400).json({ error: 'No file provided' });
    }

    res.json({
      Key: `${bucket}/${filePath}`,
      data: { path: `${bucket}/${filePath}` },
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Upload failed' });
  }
}

export function uploadStorageObject(req, res) {
  return writeStorageObject(req, res, false);
}

export function upsertStorageObject(req, res) {
  return writeStorageObject(req, res, true);
}
