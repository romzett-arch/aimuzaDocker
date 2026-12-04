const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { fetchAudio, removeFile } = require('../utils');
const { getPublicFfmpegBaseUrl, normalizeDownloadCacheKey, appendMetadataArgs } = require('./audio-output');

function createCleanMetadataHandler(UPLOAD_DIR, OUTPUT_DIR) {
  return async (req, res) => {
    let body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'Body must be JSON object with audio_url and metadata'
      });
    }
    const { audio_url, metadata } = body;
    if (audio_url === undefined || audio_url === null) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'Missing required field: audio_url'
      });
    }
    if (typeof audio_url !== 'string' || !audio_url.trim()) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'audio_url must be a non-empty string'
      });
    }
    if (metadata === undefined || metadata === null) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'Missing required field: metadata'
      });
    }
    if (typeof metadata !== 'object' || Array.isArray(metadata)) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'metadata must be an object'
      });
    }

    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const downloadCacheKey = normalizeDownloadCacheKey(body.cache_key);
    const inputPath = path.join(UPLOAD_DIR, `in_${suffix}`);
    let parsedCleanUrl;
    try { parsedCleanUrl = new URL(audio_url); } catch (_) {
      return res.status(400).json({ error: 'Bad Request', message: 'audio_url is not a valid URL' });
    }
    const ext = path.extname(parsedCleanUrl.pathname) || '.mp3';
    const inputFile = inputPath + ext;
    const outName = downloadCacheKey ? `download_${downloadCacheKey}${ext}` : `out_${suffix}${ext}`;
    const outputFile = path.join(OUTPUT_DIR, outName);
    const writingFile = downloadCacheKey
      ? path.join(OUTPUT_DIR, `.download_${downloadCacheKey}_${suffix}.tmp${ext}`)
      : outputFile;

    if (downloadCacheKey) {
      try {
        if (fs.statSync(outputFile).size > 1000) {
          const now = new Date();
          fs.utimesSync(outputFile, now, now);
          const output_url = `${getPublicFfmpegBaseUrl()}/output/${outName}`;
          return res.json({ output_url, cleaned_url: output_url, metadata, cache_hit: true });
        }
      } catch (_) {
        // Cache miss: the file is absent or still being written; it is built below.
      }
    }

    try {
      await fetchAudio(req, audio_url, inputFile);
    } catch (e) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'Failed to download audio from audio_url: ' + (e.message || String(e)),
        details: e.status === 403 ? 'Access denied (e.g. Supabase: check bucket is public or send Authorization)' : undefined
      });
    }

    const metaArgs = [
      '-i', inputFile,
      '-map_metadata', '-1',
      '-id3v2_version', '3',
    ];
    appendMetadataArgs(metaArgs, metadata);
    metaArgs.push('-c', 'copy', '-y', writingFile);

    return new Promise((resolve) => {
      execFile('ffmpeg', metaArgs, { timeout: 120000 }, (err, stdout, stderr) => {
        removeFile(inputFile);
        if (err) {
          removeFile(writingFile);
          return resolve(res.status(500).json({
            error: 'Processing failed',
            message: 'FFmpeg error: ' + (stderr || err.message || String(err))
          }));
        }
        if (writingFile !== outputFile) {
          try {
            fs.renameSync(writingFile, outputFile);
          } catch (renameError) {
            if (!fs.existsSync(outputFile)) {
              return resolve(res.status(500).json({ error: 'Cache publish failed', message: renameError.message || String(renameError) }));
            }
            // Another request published the same file first; this copy is redundant.
            removeFile(writingFile);
          }
        }
        const baseUrl = getPublicFfmpegBaseUrl();
        const output_url = `${baseUrl}/output/${outName}`;
        resolve(res.json({ output_url, cleaned_url: output_url, metadata, cache_hit: false }));
      });
    });
  };
}

module.exports = { createCleanMetadataHandler };
