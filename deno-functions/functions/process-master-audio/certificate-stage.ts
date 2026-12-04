import type { SupabaseClient } from "./types.ts";
import { generateCertificateHtml } from "../generate-gold-pack/certificate-html.ts";

export type MasterProcessingTrack = Omit<Parameters<typeof generateCertificateHtml>[0], 'blockchain_hash' | 'processing_completed_at'> & { user_id: string };

export async function runCertificateStage(
  supabase: SupabaseClient,
  trackId: string,
  track: MasterProcessingTrack,
  blockchainHash: string,
  processedUrl: string,
): Promise<{ certificateUrl: string; registeredAt: string }> {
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

  return { certificateUrl, registeredAt };
}
