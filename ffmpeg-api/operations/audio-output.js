function getPublicFfmpegBaseUrl() {
  const rawBaseUrl = process.env.BASE_URL || 'https://aimuza.ru';
  return rawBaseUrl.endsWith('/api/ffmpeg') ? rawBaseUrl : `${rawBaseUrl}/api/ffmpeg`;
}

function normalizeDownloadCacheKey(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(normalized) ? normalized : null;
}

function appendMetadataArgs(args, metadata) {
  for (const [key, value] of Object.entries(metadata)) {
    if (key === 'custom') continue;
    if (value != null && value !== '' && typeof value !== 'object') {
      args.push('-metadata', `${String(key)}=${String(value)}`);
    }
  }

  const custom = metadata.custom;
  if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
    for (const [key, value] of Object.entries(custom)) {
      if (value != null && value !== '' && typeof value !== 'object') {
        args.push('-metadata', `${String(key)}=${String(value)}`);
      }
    }
  }
}

module.exports = { getPublicFfmpegBaseUrl, normalizeDownloadCacheKey, appendMetadataArgs };
