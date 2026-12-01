/**
 * Storage Routes — замена Supabase Storage
 * Файлы: /opt/aimuza/data/uploads/
 *
 * GET    /storage/v1/bucket/:id     — конфиг бакета (allowed_mime_types)
 * POST   /storage/v1/object/:bucket/*path  — загрузка
 * PUT    /storage/v1/object/:bucket/*path  — upsert
 * GET    /storage/v1/object/public/:bucket/*path  — скачивание
 * DELETE /storage/v1/object/:bucket  — удаление (body: paths[])
 */
import { Router } from 'express';
import { parseStorageUpload } from '../middleware/storage-multipart.js';
import { requireStorageAuth } from '../middleware/storage-auth.js';
import { registerQaScreenshotStorage } from './qa-screenshot-storage.js';
import { getStoragePublicUrl, sendStorageObject } from './storage-operations/download.js';
import { deleteStorageObjects } from './storage-operations/delete.js';
import { signStorageDownload } from './storage-operations/sign.js';
import { uploadStorageObject, upsertStorageObject } from './storage-operations/upload.js';

const router = Router();

// Bucket config (storage-js проверяет allowed_mime_types перед загрузкой)
router.get('/bucket/:bucketId', (req, res) => {
  const { bucketId } = req.params;
  const buckets = {
    certificates: {
      id: bucketId,
      name: bucketId,
      public: true,
      allowed_mime_types: ['text/html', 'text/html;charset=utf-8', 'application/pdf', 'application/octet-stream'],
      file_size_limit: 5242880,
    },
  };
  const config = buckets[bucketId] || {
    id: bucketId,
    name: bucketId,
    public: false,
    allowed_mime_types: null,
    file_size_limit: 1073741824,
  };
  res.json(config);
});

// ─── Signed download URL ────────────────────
// Must be registered before the generic POST /object/:bucket/* upload route.
router.post('/object/sign/:bucket/*', requireStorageAuth, signStorageDownload);

// ─── Upload ─────────────────────────────────
router.post('/object/:bucket/*', requireStorageAuth, parseStorageUpload, uploadStorageObject);

// ─── Upload via PUT (upsert) ─────────────────
router.put('/object/:bucket/*', requireStorageAuth, parseStorageUpload, upsertStorageObject);

registerQaScreenshotStorage(router);

// ─── Public/signed download ─────────────────
router.get('/object/public/:bucket/*', sendStorageObject);

// ─── getPublicUrl ────────────────────────────
router.post('/object/public-url/:bucket/*', getStoragePublicUrl);

// ─── Delete ─────────────────────────────────
router.delete('/object/:bucket', requireStorageAuth, deleteStorageObjects);

export default router;
