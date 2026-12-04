import { safeMediaFetch } from "../_shared/safe-media-fetch.ts";
import { TRACKS_BUCKET } from "./storage.ts";

export const DEFAULT_BASE_URL = "https://aimuza.ru";

export function buildPublicUrl(baseUrl: string, fileName: string): string {
  return `${baseUrl}/storage/v1/object/public/${TRACKS_BUCKET}/${fileName}`;
}

export function inferFileExtension(rawUrl: string | null | undefined, fallback: string): string {
  if (!rawUrl) return fallback;

  try {
    const pathname = new URL(rawUrl, DEFAULT_BASE_URL).pathname;
    const cleanPathname = pathname.split("?")[0] ?? pathname;
    const parts = cleanPathname.split(".");
    const ext = parts.length > 1 ? parts.at(-1)?.toLowerCase() : "";
    return ext ? `.${ext}` : fallback;
  } catch {
    return fallback;
  }
}

function toStorageFetchUrl(rawUrl: string, storageOrigin: string): string {
  const normalizedStorageOrigin = storageOrigin.replace(/\/$/, "");
  const target = new URL(rawUrl, normalizedStorageOrigin);

  if (target.pathname.startsWith("/storage/v1/object/public/")) {
    return `${normalizedStorageOrigin}${target.pathname}${target.search}`;
  }

  return target.toString();
}

export async function fetchAssetBytes(rawUrl: string, label: string, storageOrigin: string): Promise<Uint8Array> {
  const response = await safeMediaFetch(toStorageFetchUrl(rawUrl, storageOrigin));
  if (!response.ok) {
    throw new Error(`${label}: asset_download_failed (${response.status})`);
  }

  return new Uint8Array(await response.arrayBuffer());
}
