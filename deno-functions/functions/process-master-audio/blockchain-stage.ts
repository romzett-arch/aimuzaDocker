import type { SupabaseClient } from "./types.ts";
import { computeFileHash, submitToOpenTimestamps } from "./blockchain.ts";

export async function runBlockchainHashStage(
  supabase: SupabaseClient,
  trackId: string,
  processedUrl: string,
): Promise<{ blockchainHash: string; fileHash: string | null; otsProofUploaded: boolean }> {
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

  return { blockchainHash, fileHash, otsProofUploaded };
}
