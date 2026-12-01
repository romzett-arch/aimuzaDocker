import fs from 'node:fs';
import path from 'node:path';
import { httpError, isMusicAdmin, isSilkTable } from './music-rest-access.js';

const UPLOADS_DIR = path.resolve(process.env.UPLOADS_DIR || '/opt/aimuza/data/uploads');

function getManagedObjectPath(value, bucket) {
  if (!value) return null;
  let pathname;
  try {
    pathname = new URL(String(value), 'https://storage.invalid').pathname;
  } catch {
    return null;
  }
  const prefix = `/storage/v1/object/public/${bucket}/`;
  if (!pathname.startsWith(prefix)) return null;
  let objectPath;
  try {
    objectPath = decodeURIComponent(pathname.slice(prefix.length)).replace(/\\/g, '/');
  } catch {
    return null;
  }
  const segments = objectPath.split('/');
  if (!objectPath || segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  return objectPath;
}

function assertOwnedTrackAsset(value, bucket, user) {
  if (!value) return;
  const objectPath = getManagedObjectPath(value, bucket);
  if (!objectPath || !objectPath.startsWith(`${user.id}/`)) {
    throw httpError(403, `Invalid ${bucket} asset path`, 'INVALID_TRACK_ASSET_PATH');
  }
  const bucketRoot = path.resolve(UPLOADS_DIR, bucket);
  const fullPath = path.resolve(bucketRoot, objectPath);
  if (!fullPath.startsWith(`${bucketRoot}${path.sep}`) || !fs.existsSync(fullPath) || fs.statSync(fullPath).size <= 0) {
    throw httpError(400, `Uploaded ${bucket} asset was not found`, 'TRACK_ASSET_NOT_FOUND');
  }
}

export async function assertMusicInsertRelation(client, table, row, user) {
  if (isMusicAdmin(user)) return;

  if (table === 'tracks') {
    assertOwnedTrackAsset(row.audio_url, 'tracks', user);
    assertOwnedTrackAsset(row.cover_url, 'covers', user);
    return;
  }

  if (table === 'track_addons') {
    const relation = await client.query(
      `SELECT 1
       FROM public.tracks track
       JOIN public.addon_services service ON service.id = $2
       WHERE track.id = $1 AND track.user_id = $3
         AND service.is_active IS TRUE AND service.name <> 'short_video'`,
      [row.track_id, row.addon_service_id, user.id],
    );
    if (relation.rowCount !== 1) {
      throw httpError(403, 'Track ownership and an active addon service are required', 'TRACK_ADDON_RELATION_REQUIRED');
    }
    return;
  }

  if (!isSilkTable(table)) return;

  if (table === 'silk_releases') {
    if (row.status && !['draft', 'ready'].includes(row.status)) {
      throw httpError(403, 'Invalid initial release status', 'INVALID_RELEASE_STATUS');
    }
    if (row.source_track_id) {
      const track = await client.query(
        'SELECT 1 FROM public.tracks WHERE id = $1 AND user_id = $2',
        [row.source_track_id, user.id],
      );
      if (track.rowCount !== 1) throw httpError(403, 'Track ownership required', 'TRACK_OWNERSHIP_REQUIRED');
    }
    return;
  }

  if (['silk_release_assets', 'silk_release_requests', 'silk_release_events', 'silk_release_comments'].includes(table)) {
    const release = await client.query(
      `SELECT status FROM public.silk_releases WHERE id = $1 AND user_id = $2`,
      [row.release_id, user.id],
    );
    if (release.rowCount !== 1) throw httpError(403, 'Release ownership required', 'RELEASE_OWNERSHIP_REQUIRED');
    if (table === 'silk_release_assets' && !['draft', 'ready', 'needs_changes', 'rejected'].includes(release.rows[0].status)) {
      throw httpError(409, 'Release files are locked', 'RELEASE_LOCKED');
    }
    if (table === 'silk_release_assets') {
      const expectedPrefix = `silk-releases/${user.id}/${row.release_id}/`;
      const storagePath = String(row.storage_path || '').replace(/\\/g, '/');
      if (row.storage_bucket !== 'tracks' || !storagePath.startsWith(expectedPrefix)) {
        throw httpError(403, 'Invalid release asset path', 'INVALID_ASSET_PATH');
      }

      const allowedExtensions = {
        master_wav: new Set(['.wav']),
        reference_mp3: new Set(['.mp3']),
        cover_art: new Set(['.jpg', '.jpeg', '.png', '.webp']),
        package_zip: new Set(['.zip']),
      };
      const extension = path.extname(storagePath).toLowerCase();
      const allowed = allowedExtensions[row.asset_type];
      if (allowed && !allowed.has(extension)) {
        throw httpError(400, 'Invalid file type for release asset', 'INVALID_ASSET_TYPE');
      }

      const fullPath = path.resolve(UPLOADS_DIR, 'tracks', storagePath);
      if (!fullPath.startsWith(`${UPLOADS_DIR}${path.sep}`) || !fs.existsSync(fullPath)) {
        throw httpError(400, 'Uploaded release file was not found', 'ASSET_FILE_NOT_FOUND');
      }
      const actualSize = fs.statSync(fullPath).size;
      if (actualSize <= 0 || Number(row.file_size) !== actualSize) {
        throw httpError(400, 'Release file size does not match upload', 'ASSET_SIZE_MISMATCH');
      }
    }
    if (table === 'silk_release_requests' && row.status && row.status !== 'open') {
      throw httpError(403, 'Invalid request status', 'INVALID_REQUEST_STATUS');
    }
  }
}
