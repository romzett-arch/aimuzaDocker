import { safeMediaFetch } from "../_shared/safe-media-fetch.ts";

// Порт службы внутри сети compose. 3100 — публикация на хосте, из контейнеров она недоступна.
const FFMPEG_INTERNAL_ORIGIN = "http://ffmpeg-api:3001";

// Адрес, по которому тот же ресурс доступен внутри сети compose: публичные адреса сайта
// (aimuza.ru, localhost) заменяются на siteOrigin, путь /api/ffmpeg — на службу FFmpeg.
export function toInternalAssetUrl(url: string, siteOrigin: string, ffmpegApiUrl?: string | null): string {
  const ffmpegInternalBase = ffmpegApiUrl
    ? ffmpegApiUrl.replace(/\/(clean-metadata|analyze|normalize|process-wav|convert-format)\/?$/, "")
    : FFMPEG_INTERNAL_ORIGIN;
  const site = siteOrigin.replace(/\/$/, "");

  if (url.startsWith("/")) {
    return `${site}${url}`;
  }

  if (url.includes("localhost")) {
    return url.replace("http://localhost", site);
  }

  if (/https?:\/\/(?:www\.)?aimuza\.ru\/api\/ffmpeg/.test(url)) {
    return url.replace(/https?:\/\/(?:www\.)?aimuza\.ru\/api\/ffmpeg/, ffmpegInternalBase);
  }

  if (/https?:\/\/(?:www\.)?aimuza\.ru/.test(url)) {
    return url.replace(/https?:\/\/(?:www\.)?aimuza\.ru/, site);
  }

  return url;
}

/**
 * Proxy a file URL through the edge function to avoid CORS issues.
 * Returns the file as binary with proper Content-Disposition header.
 */
export async function proxyFile(
  url: string,
  filename: string,
  corsHeaders: Record<string, string>,
  ffmpegApiUrl?: string,
): Promise<Response> {
  try {
    const internalUrl = toInternalAssetUrl(url, "http://nginx", ffmpegApiUrl);
    console.log("Proxy fetch:", internalUrl);
    const fileResponse = await safeMediaFetch(internalUrl);
    if (!fileResponse.ok) {
      throw new Error(`Failed to fetch file: ${fileResponse.status}`);
    }

    const fileData = await fileResponse.arrayBuffer();

    if (fileData.byteLength < 1000) {
      console.error(`Proxy: suspiciously small file (${fileData.byteLength} bytes)`);
    }

    const encodedFilename = encodeURIComponent(filename);
    const contentType = filename.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg';

    return new Response(fileData, {
      headers: {
        ...corsHeaders,
        "Content-Type": contentType,
        "Content-Disposition": `attachment; filename="${encodedFilename}"; filename*=UTF-8''${encodedFilename}`,
        "Content-Length": String(fileData.byteLength),
      },
    });
  } catch (err) {
    console.error("Proxy file error:", err);
    return new Response(
      JSON.stringify({ error: "Failed to proxy file" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
}
