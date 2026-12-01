const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { execFileAsync, fetchAudio } = require('../utils');
const { parseDecodedDuration, durationsMatch } = require('../duration');
const { parseLoudnormJson, safeNumber } = require('./loudness');
const { getPublicFfmpegBaseUrl, normalizeDownloadCacheKey, appendMetadataArgs } = require('./audio-output');

function pickMp3Bitrate(inputBitrate) {
  const allowed = [96, 128, 160, 192, 224, 256, 320];
  if (!inputBitrate || Number.isNaN(inputBitrate)) return 192;
  const inputKbps = inputBitrate / 1000;
  return allowed.find((rate) => rate >= inputKbps) || 320;
}

// This is intentionally conservative: it corrects accidental level waves
// without erasing the musical contrast between sections of a song.
function buildDynamicsFilter(enabled) {
  if (!enabled) return '';

  return [
    // Long windows plus a modest gain limit avoid audible gain chasing.
    'dynaudnorm=framelen=2000:gausssize=101:maxgain=1.5:targetrms=0.18:coupling=true',
    // Gentle bus compression. Loudnorm, not makeup gain, sets final loudness.
    'acompressor=threshold=0.25:ratio=2:attack=25:release=250:knee=3:makeup=1',
    // Fixed look-ahead ceiling; disabling auto-level prevents a second gain stage.
    'alimiter=limit=0.891:attack=5:release=250:level=false',
  ].join(',');
}

function joinAudioFilters(...filters) {
  return filters.filter(Boolean).join(',');
}

function createNormalizeHandler(UPLOAD_DIR, OUTPUT_DIR) {
  return async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'Bad Request', message: 'Body must be JSON with audio_url' });
    }
    const audio_url = body.audio_url;
    if (typeof audio_url !== 'string' || !audio_url.trim()) {
      return res.status(400).json({ error: 'Bad Request', message: 'audio_url is required (string)' });
    }
    let target_lufs = body.target_lufs;
    if (typeof target_lufs === 'number' && !isNaN(target_lufs)) { }
    else if (typeof target_lufs === 'string') { target_lufs = parseFloat(target_lufs); }
    else { target_lufs = -10; }
    if (typeof target_lufs !== 'number' || isNaN(target_lufs)) target_lufs = -10;
    let target_true_peak = body.target_true_peak;
    if (typeof target_true_peak === 'string') target_true_peak = parseFloat(target_true_peak);
    if (typeof target_true_peak !== 'number' || isNaN(target_true_peak) || target_true_peak > -0.1 || target_true_peak < -9) {
      target_true_peak = -1;
    }
    const strip_metadata = body.strip_metadata !== false;
    const brand_metadata = body.brand_metadata !== false;
    const flatten_dynamics = body.flatten_dynamics !== false;
    const metadata = body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata) ? body.metadata : {};
    const downloadCacheKey = normalizeDownloadCacheKey(body.cache_key);

    let parsedUrl;
    try { parsedUrl = new URL(audio_url); } catch (_) {
      return res.status(400).json({ error: 'Bad Request', message: 'audio_url is not a valid URL' });
    }
    const ext = path.extname(parsedUrl.pathname) || '.mp3';
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const inputFile = path.join(UPLOAD_DIR, `norm_in_${suffix}${ext}`);
    const outName = downloadCacheKey
      ? `download_${downloadCacheKey}.mp3`
      : `normalized_${suffix}.mp3`;
    const outputFile = path.join(OUTPUT_DIR, outName);
    const encodingOutputFile = downloadCacheKey
      ? path.join(OUTPUT_DIR, `.download_${downloadCacheKey}_${suffix}.tmp.mp3`)
      : outputFile;

    if (downloadCacheKey) {
      try {
        const cached = fs.statSync(outputFile);
        if (cached.isFile() && cached.size >= 1000) {
          const now = new Date();
          fs.utimesSync(outputFile, now, now);
          const baseUrl = getPublicFfmpegBaseUrl();
          const output_url = `${baseUrl}/output/${outName}`;
          return res.json({ output_url, normalized_url: output_url, cache_hit: true });
        }
      } catch (_) {
        // Cache miss: generate the deterministic download variant below.
      }
    }

    try {
      await fetchAudio(req, audio_url, inputFile);
    } catch (e) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'Failed to download audio: ' + (e.message || String(e)),
        details: e.status === 403 ? 'Access denied (e.g. Supabase: check bucket is public or send Authorization)' : undefined
      });
    }

    let sourceProbe = null;
    try {
      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        inputFile,
      ], { timeout: 30000 });
      sourceProbe = JSON.parse(stdout || '{}');
    } catch (e) {
      console.warn('[normalize] ffprobe failed, using safe MP3 defaults:', e.message || String(e));
    }

    const dynamicsFilter = buildDynamicsFilter(flatten_dynamics);
    let analysis = null;
    let sourceDecodedDuration = null;
    try {
      const { stdout: progressOutput, stderr } = await execFileAsync('ffmpeg', [
        '-i', inputFile,
        '-af', joinAudioFilters(
          dynamicsFilter,
          `loudnorm=I=${target_lufs}:TP=${target_true_peak}:LRA=11:print_format=json`
        ),
        '-progress', 'pipe:1', '-nostats',
        '-f', 'null', '-'
      ], { timeout: 120000 });
      analysis = parseLoudnormJson(stderr);
      sourceDecodedDuration = parseDecodedDuration(progressOutput);
    } catch (e) {
      try { fs.unlinkSync(inputFile); } catch (_) {}
      return res.status(500).json({
        error: 'Analysis failed',
        message: 'Loudnorm analysis failed: ' + (e.message || String(e))
      });
    }

    if (!analysis || analysis.input_i === undefined) {
      try { fs.unlinkSync(inputFile); } catch (_) {}
      return res.status(500).json({
        error: 'Analysis failed',
        message: 'Could not parse loudnorm JSON from ffmpeg output'
      });
    }

    // Dynamic mode performs the compression/limiting needed to reach a loud
    // target without clipping. Supplying linear measured values here can make
    // FFmpeg fall back inconsistently and undershoot the requested loudness.
    const filter = joinAudioFilters(
      dynamicsFilter,
      `loudnorm=I=${target_lufs}:TP=${target_true_peak}:LRA=11:linear=false`
    );
    const args = ['-i', inputFile, '-af', filter];
    const audioStream = sourceProbe?.streams?.find((stream) => stream.codec_type === 'audio') || {};
    const inputBitrate = parseInt(audioStream.bit_rate || sourceProbe?.format?.bit_rate || '0', 10);
    const targetBitrateKbps = pickMp3Bitrate(inputBitrate);
    if (strip_metadata) args.push('-map_metadata', '-1');
    args.push('-id3v2_version', '3');
    if (brand_metadata && Object.keys(metadata).length) {
      appendMetadataArgs(args, metadata);
    }
    args.push(
      '-c:a', 'libmp3lame',
      '-b:a', `${targetBitrateKbps}k`,
      '-ar', String(audioStream.sample_rate || 44100),
      '-ac', String(audioStream.channels || 2),
      '-y', encodingOutputFile
    );

    return new Promise((resolve) => {
      execFile('ffmpeg', args, { timeout: 180000 }, async (err, stdout, stderr) => {
        try { fs.unlinkSync(inputFile); } catch (_) {}
        if (err) {
          try { fs.unlinkSync(encodingOutputFile); } catch (_) {}
          return resolve(res.status(500).json({
            error: 'Normalization failed',
            message: 'FFmpeg: ' + (stderr || err.message || String(err))
          }));
        }
        if (downloadCacheKey) {
          try {
            fs.renameSync(encodingOutputFile, outputFile);
          } catch (renameError) {
            try { fs.unlinkSync(encodingOutputFile); } catch (_) {}
            return resolve(res.status(500).json({
              error: 'Cache publish failed',
              message: renameError.message || String(renameError)
            }));
          }
        }

        let outputDuration = null;
        try {
          const { stdout: durationOutput } = await execFileAsync('ffprobe', [
            '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            outputFile,
          ], { timeout: 30000 });
          outputDuration = safeNumber(durationOutput);
        } catch (probeError) {
          try { fs.unlinkSync(outputFile); } catch (_) {}
          return resolve(res.status(500).json({
            error: 'Duration validation failed',
            message: 'Could not measure normalized output: ' + (probeError.message || String(probeError))
          }));
        }

        if (!durationsMatch(sourceDecodedDuration, outputDuration)) {
          try { fs.unlinkSync(outputFile); } catch (_) {}
          return resolve(res.status(500).json({
            error: 'Duration validation failed',
            message: `Normalized output duration ${outputDuration ?? 'unknown'}s does not match decoded source duration ${sourceDecodedDuration ?? 'unknown'}s`
          }));
        }

        const baseUrl = getPublicFfmpegBaseUrl();
        const output_url = `${baseUrl}/output/${outName}`;
        const normalized_url = output_url;
        const original_lufs = parseFloat(analysis.input_i);
        const normalized_lufs = target_lufs;
        const peak_before = parseFloat(analysis.input_tp);
        const peak_after = parseFloat(analysis.output_tp);
        return resolve(res.json({
          output_url,
          normalized_url,
          original_lufs,
          normalized_lufs,
          input_bitrate: Number.isNaN(inputBitrate) ? undefined : inputBitrate,
          output_bitrate: targetBitrateKbps * 1000,
          peak_before: isNaN(peak_before) ? undefined : peak_before,
          peak_after: isNaN(peak_after) ? undefined : peak_after,
          dynamics_flattened: flatten_dynamics,
          decoded_duration: sourceDecodedDuration,
          output_duration: outputDuration,
          cache_hit: false
        }));
      });
    });
  };
}

module.exports = { createNormalizeHandler, buildDynamicsFilter, joinAudioFilters };
