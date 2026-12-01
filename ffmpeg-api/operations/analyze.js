const fs = require('fs');
const path = require('path');
const { execFileAsync, fetchAudio } = require('../utils');
const { parseDecodedDuration } = require('../duration');
const { parseLoudnormJson, safeNumber } = require('./loudness');

function createAnalyzeHandler(UPLOAD_DIR) {
  return async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'Bad Request', message: 'Body must be JSON with audio_url' });
    }

    const audio_url = body.audio_url;
    if (typeof audio_url !== 'string' || !audio_url.trim()) {
      return res.status(400).json({ error: 'Bad Request', message: 'audio_url is required (string)' });
    }

    let parsedUrl;
    try { parsedUrl = new URL(audio_url); } catch (_) {
      return res.status(400).json({ error: 'Bad Request', message: 'audio_url is not a valid URL' });
    }

    const ext = path.extname(parsedUrl.pathname) || '.bin';
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const inputFile = path.join(UPLOAD_DIR, `analyze_in_${suffix}${ext}`);

    try {
      await fetchAudio(req, audio_url, inputFile);

      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        inputFile,
      ], { timeout: 30000 });

      const probe = JSON.parse(stdout || '{}');
      const { stdout: progressOutput, stderr } = await execFileAsync('ffmpeg', [
        '-i', inputFile,
        '-af', 'loudnorm=I=-10:TP=-1:LRA=11:print_format=json',
        '-progress', 'pipe:1', '-nostats',
        '-f', 'null', '-'
      ], { timeout: 120000 });

      const loudnorm = parseLoudnormJson(stderr);
      const decodedDuration = parseDecodedDuration(progressOutput);
      const audioStream = probe?.streams?.find((stream) => stream.codec_type === 'audio') || {};
      const sampleRate = safeNumber(audioStream.sample_rate, 44100);

      return res.json({
        format: probe?.format || {},
        streams: probe?.streams || [],
        decoded_duration: decodedDuration,
        lufs: loudnorm ? {
          integrated: safeNumber(loudnorm.input_i, -14),
          true_peak: safeNumber(loudnorm.input_tp, -1),
          range: safeNumber(loudnorm.input_lra, 0),
          threshold: safeNumber(loudnorm.input_thresh, 0),
          target_offset: safeNumber(loudnorm.target_offset, 0),
        } : null,
        spectrum: {
          // Conservative fallback: exact spectral cutoff analysis is not implemented yet.
          high_freq_cutoff: Math.round(sampleRate / 2),
        },
      });
    } catch (e) {
      return res.status(500).json({
        error: 'Analyze failed',
        message: e.message || String(e),
      });
    } finally {
      try { fs.unlinkSync(inputFile); } catch (_) {}
    }
  };
}

module.exports = { createAnalyzeHandler };
