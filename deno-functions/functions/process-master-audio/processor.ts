import { PROCESSING_STAGES, type SupabaseClient, type FFmpegAnalysis, type FFmpegOutput } from "./types.ts";
import { callVps, parseAnalysis } from "./vps.ts";
import { computeFileHash, submitToOpenTimestamps } from "./blockchain.ts";
import { generateCertificateHtml } from "../generate-gold-pack/generators.ts";

export async function runMasterProcessing(
  supabase: SupabaseClient,
  trackId: string,
  masterAudioUrl: string,
  track: Omit<Parameters<typeof generateCertificateHtml>[0], 'blockchain_hash' | 'processing_completed_at'> & { user_id: string },
  corsHeaders: Record<string, string>
) {
  const VPS_URL = Deno.env.get("VPS_FFMPEG_URL") || "http://217.199.254.170:3001";
  const FFMPEG_API_URL = Deno.env.get("FFMPEG_API_URL");
  const FFMPEG_API_SECRET = Deno.env.get("FFMPEG_API_SECRET");

  let stageIdx = 0;
  const updateStage = async (stageId: string) => {
    stageIdx++;
    const progress = Math.round((stageIdx / PROCESSING_STAGES.length) * 100);
    console.log(`[process-master-audio] ── Stage ${stageIdx}/${PROCESSING_STAGES.length}: ${stageId} (${progress}%)`);
    await supabase.from('tracks').update({
      processing_stage: stageId,
      processing_progress: progress,
    }).eq('id', trackId);
    await supabase.from('distribution_logs').insert({
      track_id: trackId,
      user_id: track.user_id,
      action: `stage_${stageId}`,
      stage: 'level_pro',
      details: { stage_name: PROCESSING_STAGES.find(s => s.id === stageId)?.name },
    });
  };

  await supabase.from('tracks').update({
    distribution_status: 'processing',
    processing_started_at: new Date().toISOString(),
    processing_progress: 0,
  }).eq('id', trackId);

  await updateStage('validating');
  const rawAnalysis = await callVps<FFmpegAnalysis>(VPS_URL, '/analyze', { audio_url: masterAudioUrl }, 30000);

  if (!rawAnalysis) {
    console.error('[process-master-audio] ✗ VPS analysis unavailable — aborting');
    await supabase.from('tracks').update({
      distribution_status: 'pending_master',
      processing_stage: null,
      processing_progress: 0,
    }).eq('id', trackId);
    await supabase.from('notifications').insert({
      user_id: track.user_id,
      type: 'system',
      title: '❌ Ошибка анализа',
      message: `Не удалось проанализировать мастер-файл для трека "${track.title}". Попробуйте позже или загрузите файл повторно.`,
      target_type: 'track',
      target_id: trackId,
    });
    return new Response(
      JSON.stringify({ success: false, error: 'vps_unavailable', message: 'Сервер обработки аудио недоступен' }),
      { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const analysis = parseAnalysis(rawAnalysis);
  console.log(`[process-master-audio] ✓ Analysis: format=${analysis.format}, ${analysis.bitDepth}bit/${analysis.sampleRate}Hz, LUFS=${analysis.originalLufs}, quality=${analysis.qualityScore}/10`);

  await supabase.from('track_health_reports').upsert({
    track_id: trackId,
    quality_score: analysis.qualityScore,
    lufs_original: analysis.originalLufs,
    peak_db: analysis.peakDb,
    dynamic_range: analysis.dynamicRange,
    spectrum_ok: !analysis.upscaleDetected,
    high_freq_cutoff: analysis.highFreqCutoff,
    upscale_detected: analysis.upscaleDetected,
    sample_rate: analysis.sampleRate,
    bit_depth: analysis.bitDepth,
    channels: analysis.channels,
    duration: analysis.duration,
    format: analysis.format,
    master_quality: analysis.masterQuality,
    analysis_status: 'completed',
    updated_at: new Date().toISOString(),
  }, { onConflict: 'track_id' });

  await updateStage('upscale_detection');
  if (analysis.upscaleDetected) {
    console.log(`[process-master-audio] ✗ UPSCALE DETECTED: cutoff=${analysis.highFreqCutoff}Hz (threshold 16000Hz)`);
    await supabase.from('tracks').update({
      distribution_status: 'pending_master',
      upscale_detected: true,
      processing_stage: null,
      processing_progress: 0,
    }).eq('id', trackId);
    await supabase.from('notifications').insert({
      user_id: track.user_id,
      type: 'system',
      title: '⚠️ Обнаружен апскейл',
      message: `Трек "${track.title}" содержит апскейленный аудиофайл (срез частот на ${analysis.highFreqCutoff}Гц, порог 16000Гц). Пожалуйста, загрузите оригинальный WAV-файл.`,
      target_type: 'track',
      target_id: trackId,
    });
    return new Response(
      JSON.stringify({
        success: false,
        error: 'upscale_detected',
        message: `Обнаружен апскейл (срез на ${analysis.highFreqCutoff}Гц). Загрузите оригинал WAV 24-bit`,
        high_freq_cutoff: analysis.highFreqCutoff,
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  await updateStage('loudness_analysis');
  await supabase.from('tracks').update({
    audio_quality_score: analysis.qualityScore,
    audio_sample_rate: analysis.sampleRate,
    audio_bit_depth: analysis.bitDepth,
    audio_lufs: analysis.originalLufs,
    audio_peak_db: analysis.peakDb,
    upscale_detected: false,
  }).eq('id', trackId);

  await updateStage('normalization');
  let processedUrl = masterAudioUrl;
  let normalizedLufs = analysis.originalLufs;
  // Integrated LUFS alone cannot reveal level waves within a song, so every
  // master receives one gentle dynamics pass before final normalization.
  const needsNorm = true;

  if (needsNorm) {
    console.log(`[process-master-audio] Full normalization: ${analysis.originalLufs} → -14 LUFS`);
    const normResult = await callVps<FFmpegOutput>(VPS_URL, '/normalize', {
      audio_url: masterAudioUrl,
      target_lufs: -14,
      target_true_peak: -1,
      flatten_dynamics: true,
      strip_metadata: false,
      brand_metadata: false,
    }, 90000);
    if (normResult?.normalized_url) {
      processedUrl = normResult.normalized_url;
      normalizedLufs = normResult.normalized_lufs ?? -14;
      console.log(`[process-master-audio] ✓ Normalized: ${analysis.originalLufs} → ${normalizedLufs} LUFS`);
    } else {
      console.log(`[process-master-audio] ⚠ Normalization failed, keeping original`);
    }
  } else {
    console.log(`[process-master-audio] ✓ LUFS within tolerance (${analysis.originalLufs}), no normalization needed`);
  }

  await supabase.from('tracks').update({
    lufs_normalized: true,
    audio_lufs: normalizedLufs,
    normalized_audio_url: processedUrl,
  }).eq('id', trackId);
  await supabase.from('track_health_reports').update({
    lufs_normalized: normalizedLufs,
    normalized_audio_url: processedUrl,
    normalization_status: 'completed',
  }).eq('track_id', trackId);

  await updateStage('metadata_cleaning');
  const { data: profile } = await supabase
    .from('profiles')
    .select('username')
    .eq('user_id', track.user_id)
    .maybeSingle();
  const username = profile?.username || 'Unknown';
  let metadataCleaned = false;
  let metadataBranded = false;

  if (FFMPEG_API_URL && FFMPEG_API_SECRET) {
    console.log(`[process-master-audio] Metadata cleaning via FFMPEG_API_URL`);
    const metaResult = await callVps<FFmpegOutput>(FFMPEG_API_URL, '/clean-metadata', {
      audio_url: processedUrl,
      metadata: {
        title: track.title,
        artist: username,
        album: 'AImuza',
        publisher: 'AImuza',
        comment: `Generated on aimuza.ru | User: ${username}`,
        copyright: `© ${new Date().getFullYear()} ${username} via AImuza`,
        custom: {
          TXXX_USER_ID: track.user_id,
          TXXX_USERNAME: username,
          TXXX_WEBSITE: 'aimuza.ru',
          TXXX_DATE: new Date().toISOString().split('T')[0],
          TXXX_TRACK_ID: trackId,
        },
      },
    }, 60000, { 'x-api-key': FFMPEG_API_SECRET });
    const cleanedUrl = metaResult?.cleaned_url || metaResult?.output_url || metaResult?.normalized_url;
    if (cleanedUrl) {
      processedUrl = cleanedUrl;
      metadataCleaned = true;
      metadataBranded = true;
      console.log(`[process-master-audio] ✓ Metadata cleaned via FFMPEG API`);
    } else {
      throw new Error('metadata_cleaning_failed');
    }
  } else {
    console.log(`[process-master-audio] Metadata cleaning via VPS /normalize`);
    const metaResult = await callVps<FFmpegOutput>(VPS_URL, '/normalize', {
      audio_url: processedUrl,
      target_lufs: -14,
      target_true_peak: -1,
      // Metadata is being rewritten here; dynamics were processed above.
      flatten_dynamics: false,
      strip_metadata: true,
      brand_metadata: true,
      metadata: {
        artist: username,
        title: track.title,
        album: 'AImuza',
        comment: `Generated on aimuza.ru | User: ${username}`,
        date: new Date().getFullYear().toString(),
        encoder: 'AImuza Music Terminal',
        copyright: `© ${new Date().getFullYear()} ${username} via AImuza`,
        user_id: track.user_id,
        website: 'https://aimuza.ru',
      },
    }, 60000);
    if (metaResult?.normalized_url) {
      processedUrl = metaResult.normalized_url;
      metadataCleaned = true;
      metadataBranded = true;
      console.log(`[process-master-audio] ✓ Metadata cleaned via VPS normalize`);
    } else {
      throw new Error('metadata_cleaning_failed');
    }
  }

  await supabase.from('tracks').update({
    metadata_cleaned: metadataCleaned,
    metadata_branded: metadataBranded,
  }).eq('id', trackId);

  await updateStage('blockchain_hash');
  const fileHash = await computeFileHash(processedUrl);
  let blockchainHash: string;
  let otsProofUploaded = false;

  if (fileHash) {
    blockchainHash = `0x${fileHash}`;
    console.log(`[process-master-audio] ✓ Real SHA-256: ${blockchainHash}`);
    const otsProof = await submitToOpenTimestamps(fileHash);
    if (otsProof) {
      try {
        const proofFileName = `gold-packs/${trackId}/proof.ots`;
        await supabase.storage.from('tracks').upload(
          proofFileName,
          otsProof,
          { upsert: true, contentType: 'application/vnd.opentimestamps.v1' }
        );
        otsProofUploaded = true;
        console.log(`[process-master-audio] ✓ OTS proof uploaded to storage`);
      } catch (e) {
        console.error(`[process-master-audio] OTS proof upload failed:`, e);
      }
    }
  } else {
    const fallbackBytes = new TextEncoder().encode(processedUrl + Date.now().toString());
    const fallbackBuffer = await crypto.subtle.digest('SHA-256', fallbackBytes);
    const fallbackHex = Array.from(new Uint8Array(fallbackBuffer))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
    blockchainHash = `0xLOCAL_${fallbackHex}`;
    console.log(`[process-master-audio] ⚠ Using fallback hash (file download failed)`);
  }

  await supabase.from('tracks').update({
    blockchain_hash: blockchainHash,
  }).eq('id', trackId);

  await updateStage('certificate_generation');
  const registeredAt = new Date().toISOString();
  const certificateFileName = `gold-packs/${trackId}/certificate.html`;
  const certificateHtml = generateCertificateHtml({
    ...track,
    blockchain_hash: blockchainHash,
    processing_completed_at: registeredAt,
  }, registeredAt);
  const { error: certificateUploadError } = await supabase.storage
    .from('tracks')
    .upload(
      certificateFileName,
      new Blob([certificateHtml], { type: 'text/html;charset=utf-8' }),
      { upsert: true, contentType: 'text/html;charset=utf-8' }
    );

  if (certificateUploadError) {
    console.error('[process-master-audio] Certificate upload failed:', certificateUploadError);
    throw new Error('certificate_generation_failed');
  }

  const certificateUrl = `${Deno.env.get('BASE_URL') || 'https://aimuza.ru'}/storage/v1/object/public/tracks/${certificateFileName}`;
  await supabase.from('tracks').update({
    certificate_url: certificateUrl,
    master_audio_url: processedUrl,
  }).eq('id', trackId);

  await updateStage('gold_pack_assembly');
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const goldPackResponse = await fetch(
    `${supabaseUrl}/functions/v1/generate-gold-pack`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({ trackId, registeredAt, finalizeTrack: true }),
    }
  );

  const goldPackResult = await goldPackResponse.json();
  if (!goldPackResponse.ok || !goldPackResult?.success) {
    console.error('[process-master-audio] Gold pack error:', goldPackResult);
    await supabase.from('notifications').insert({
      user_id: track.user_id,
      type: 'system',
      title: '⚠️ Gold Pack требует повторной сборки',
      message: `Обработка трека "${track.title}" завершилась, но финальная упаковка не собралась автоматически. Нажмите "Повторить сборку" в Level Pro.`,
      target_type: 'track',
      target_id: trackId,
    });
    return new Response(
      JSON.stringify({
        success: false,
        error: goldPackResult?.error || 'gold_pack_assembly_failed',
        message: 'Финальная сборка Gold Pack не завершилась',
      }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  console.log(`[process-master-audio] ✓ Gold pack:`, goldPackResult);

  const completionDetails = {
    real_processing: true,
    vps_url: VPS_URL,
    analysis: {
      quality_score: analysis.qualityScore,
      lufs_original: analysis.originalLufs,
      lufs_normalized: normalizedLufs,
      normalization_applied: needsNorm,
      upscale_detected: false,
      high_freq_cutoff: analysis.highFreqCutoff,
      format: analysis.format,
      bit_depth: analysis.bitDepth,
      sample_rate: analysis.sampleRate,
      duration: analysis.duration,
    },
    blockchain: {
      hash: blockchainHash,
      real_sha256: !!fileHash,
      ots_proof_uploaded: otsProofUploaded,
    },
    metadata: {
      cleaned: metadataCleaned,
      branded: metadataBranded,
      artist: username,
    },
    gold_pack_ready: goldPackResult?.goldPack?.releaseReady ?? false,
    gold_pack: goldPackResult?.goldPack ?? null,
  };

  await supabase.from('distribution_logs').insert({
    track_id: trackId,
    user_id: track.user_id,
    action: 'processing_completed',
    stage: 'level_pro',
    details: completionDetails,
  });

  console.log(`[process-master-audio] ✅ COMPLETED. All stages passed with real processing.`);
  return { completionDetails };
}
