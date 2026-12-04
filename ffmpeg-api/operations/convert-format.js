const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { fetchAudio, removeFile } = require('../utils');
const { getPublicFfmpegBaseUrl, normalizeDownloadCacheKey, appendMetadataArgs } = require('./audio-output');

function createConvertFormatHandler(UPLOAD_DIR, OUTPUT_DIR) {
  return async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || typeof body.audio_url !== 'string' || !body.audio_url.trim()) {
      return res.status(400).json({ error: 'Bad Request', message: 'audio_url is required' });
    }
    const format = body.format === 'flac' ? 'flac' : body.format === 'wav' ? 'wav' : null;
    if (!format) return res.status(400).json({ error: 'Bad Request', message: 'format must be wav or flac' });
    const cacheKey = normalizeDownloadCacheKey(body.cache_key);
    if (!cacheKey) return res.status(400).json({ error: 'Bad Request', message: 'cache_key must be SHA-256' });
    let parsedUrl;
    try { parsedUrl = new URL(body.audio_url); } catch (_) {
      return res.status(400).json({ error: 'Bad Request', message: 'audio_url is not a valid URL' });
    }
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const inputFile = path.join(UPLOAD_DIR, `format_in_${suffix}${path.extname(parsedUrl.pathname) || '.mp3'}`);
    const outName = `distribution_${cacheKey}.${format}`;
    const outputFile = path.join(OUTPUT_DIR, outName);
    const writingFile = path.join(OUTPUT_DIR, `.distribution_${cacheKey}_${suffix}.tmp.${format}`);
    try {
      if (fs.statSync(outputFile).size > 1000) {
        const now = new Date();
        fs.utimesSync(outputFile, now, now);
        return res.json({ output_url: `${getPublicFfmpegBaseUrl()}/output/${outName}`, format, cache_hit: true });
      }
    } catch {
      // Cache miss: a file that is absent or still being written is built below.
    }
    try {
      await fetchAudio(req, body.audio_url, inputFile);
    } catch (error) {
      return res.status(400).json({ error: 'Bad Request', message: 'Failed to download audio: ' + (error.message || String(error)) });
    }
    const args = ['-i', inputFile, '-map_metadata', '-1'];
    appendMetadataArgs(args, body.metadata && typeof body.metadata === 'object' ? body.metadata : {});
    if (format === 'wav') args.push('-c:a', 'pcm_s24le', '-ar', '44100', '-ac', '2');
    else args.push('-c:a', 'flac', '-sample_fmt', 's32', '-ar', '44100', '-ac', '2');
    args.push('-y', writingFile);
    return new Promise((resolve) => {
      execFile('ffmpeg', args, { timeout: 180000 }, (err, stdout, stderr) => {
        removeFile(inputFile);
        if (err) {
          removeFile(writingFile);
          return resolve(res.status(500).json({ error: 'Format conversion failed', message: stderr || err.message || String(err) }));
        }
        try { fs.renameSync(writingFile, outputFile); } catch (renameError) {
          if (!fs.existsSync(outputFile)) return resolve(res.status(500).json({ error: 'Cache publish failed', message: renameError.message || String(renameError) }));
          // Another request has published the same file; this copy is redundant.
          removeFile(writingFile);
        }
        return resolve(res.json({ output_url: `${getPublicFfmpegBaseUrl()}/output/${outName}`, format, cache_hit: false }));
      });
    });
  };
}

module.exports = { createConvertFormatHandler };
