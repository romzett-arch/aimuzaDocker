import fs from 'node:fs';
import path from 'node:path';
import { canReadGalleryObject } from '../../security/storage-gallery-policy.js';
import { parseSilkPath } from '../../security/storage-silk-policy.js';
import { isValidSignedStorageRequest } from '../../security/storage-signed-token.js';
import { publicCacheControl } from '../../services/storage-cache-policy.js';
import { safePath } from '../../services/storage-paths.js';

export async function sendStorageObject(req, res) {
  try {
    const bucket = req.params.bucket;
    const filePath = req.params[0];
    if (!['tracks','covers','avatars','forum-files','gallery','certificates','ad-creatives','release-packages'].includes(bucket)) return res.status(404).json({error:'Not found'});
    if (
      parseSilkPath(bucket, filePath)
      && !isValidSignedStorageRequest(bucket, filePath, req.query)
    ) {
      return res.status(401).json({ error: 'A valid signed URL is required', code: 'SIGNED_URL_REQUIRED' });
    }
    if (!(await canReadGalleryObject(req, bucket, filePath))) {
      return res.status(401).json({ error: 'A valid signed URL is required', code: 'SIGNED_URL_REQUIRED' });
    }
    const fullPath = safePath(bucket, filePath);
    if (!fullPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Not found' });
    }

    // Определяем content-type
    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.jfif': 'image/jpeg',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.pdf': 'application/pdf',
      '.json': 'application/json',
      '.zip': 'application/zip',
      '.txt': 'text/plain; charset=utf-8',
      '.csv': 'text/csv; charset=utf-8',
      '.xml': 'application/xml',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.html': 'text/html; charset=utf-8',
    };

    const mime = mimeTypes[ext] || 'application/octet-stream';
    if (['.html','.svg','.xml'].includes(ext)) {
      res.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: https:");
    }
    res.set('Content-Type', mime);
    res.set('Cache-Control', publicCacheControl(bucket, filePath, ext));
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('Access-Control-Allow-Origin', '*');
    res.set('X-Content-Type-Options', 'nosniff');
    if (ext === '.html') {
      res.set(
        'Content-Security-Policy',
        "sandbox; default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; " +
        "script-src 'none'; " +
        "style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data:; " +
        "font-src 'self' data:; " +
        "connect-src 'none'; " +
        "frame-src 'none';"
      );
    }
    if (ext === '.svg') {
      res.set('Content-Disposition', 'attachment');
      res.set('Content-Security-Policy', "default-src 'none'");
    }
    res.sendFile(fullPath);
  } catch (err) {
    res.status(500).json({ error: 'Download failed' });
  }
}

export function getStoragePublicUrl(req, res) {
  const bucket = req.params.bucket;
  const filePath = req.params[0];
  res.json({
    publicUrl: `/storage/v1/object/public/${bucket}/${filePath}`,
  });
}
