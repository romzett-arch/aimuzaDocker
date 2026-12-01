import fs from 'node:fs';
import { assertAdvertisingStorageAccess } from '../../security/storage-advertising-policy.js';
import { assertGalleryPathAccess } from '../../security/storage-gallery-policy.js';
import { assertOwnedMediaPath } from '../../security/storage-path-policy.js';
import { assertSilkPathAccess } from '../../security/storage-silk-policy.js';
import { safePath } from '../../services/storage-paths.js';

export async function deleteStorageObjects(req, res) {
  try {
    const bucket = req.params.bucket;
    assertAdvertisingStorageAccess(req, bucket);
    let body = req.body;
    if (Buffer.isBuffer(body)) {
      try { body = JSON.parse(body.toString()); } catch { body = []; }
    }
    const paths = Array.isArray(body) ? body : (body?.prefixes || []);

    let deleted = 0;
    for (const p of paths) {
      if (typeof p !== 'string' || !p) continue;
      await assertSilkPathAccess(req, bucket, p);
      await assertGalleryPathAccess(req, bucket, p);
      assertOwnedMediaPath(req.user, bucket, p);
      const fullPath = safePath(bucket, p);
      if (fullPath && fs.existsSync(fullPath)) {
        fs.unlinkSync(fullPath);
        deleted++;
      }
    }

    res.json({ message: 'Deleted', deleted });
  } catch (err) {
    console.error('[Storage DELETE]', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Delete failed' });
  }
}
