import { pool } from '../../db.js';
import { assertGalleryPathAccess } from '../../security/storage-gallery-policy.js';
import { assertMediaSigningAccess } from '../../security/storage-sign-policy.js';
import { assertSilkPathAccess } from '../../security/storage-silk-policy.js';
import { signedStorageToken } from '../../security/storage-signed-token.js';

export async function signStorageDownload(req, res) {
  try {
    const bucket = req.params.bucket;
    const filePath = req.params[0];
    await assertSilkPathAccess(req, bucket, filePath);
    await assertGalleryPathAccess(req, bucket, filePath, true);
    await assertMediaSigningAccess(req.user, bucket, filePath, pool);

    const requestedLifetime = Number(req.body?.expiresIn || 3600);
    const lifetime = Math.min(Math.max(Math.floor(requestedLifetime), 60), 3600);
    const expires = Math.floor(Date.now() / 1000) + lifetime;
    const token = signedStorageToken(bucket, filePath, expires);
    const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
    res.json({
      signedURL: `/object/public/${encodeURIComponent(bucket)}/${encodedPath}?expires=${expires}&token=${encodeURIComponent(token)}`,
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not sign file URL' });
  }
}
