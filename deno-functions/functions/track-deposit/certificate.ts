import QRCode from "npm:qrcode@1.5.4";
import { generateHashFromBytes } from "./utils.ts";
import { buildCertificateHtml } from "./certificate-html.ts";
import type { CertificateAuthorData, CertificateBlockchainData } from "./certificate-html.ts";
import { renderHtmlToPdf } from "../_shared/gotenberg-pdf.ts";

interface TrackForCertificate {
  title: string;
  [key: string]: unknown;
}

interface CertificateArtifactsResult {
  certificateUrl: string;
  pdfUrl: string;
  registryUrl: string;
  certificateHtmlHash: string;
  certificatePdfHash: string;
  certificateGeneratedAt: string;
}

function buildStorageUrl(baseUrl: string, fileName: string): string {
  return `${baseUrl}/storage/v1/object/public/certificates/${fileName}`;
}

async function buildQrSvg(registryUrl: string): Promise<string> {
  return QRCode.toString(registryUrl, {
    type: "svg",
    margin: 0,
    width: 68,
    color: {
      dark: "#1a1a1a",
      light: "#ffffff",
    },
  });
}

export async function generatePdfCertificate(
  supabase: {
    storage: {
      from: (
        bucket: string,
      ) => {
        upload: (
          path: string,
          bytes: Uint8Array,
          opts: Record<string, string | boolean>,
        ) => Promise<{ error: unknown }>;
      };
    };
  },
  track: TrackForCertificate,
  hash: string,
  depositId: string,
  authorData: CertificateAuthorData,
  blockchain: CertificateBlockchainData = {},
): Promise<CertificateArtifactsResult> {
  const baseUrl = Deno.env.get("BASE_URL") || "https://aimuza.ru";
  const certificateFileName = `certificate_${depositId}.html`;
  const pdfFileName = `certificate_${depositId}.pdf`;
  const certificateUrl = buildStorageUrl(baseUrl, certificateFileName);
  const pdfUrl = buildStorageUrl(baseUrl, pdfFileName);
  const registryUrl = `${baseUrl}/registry/${encodeURIComponent(depositId)}`;
  const generatedAt = new Date().toISOString();
  const formattedDate = `${new Date(generatedAt).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })}`;
  const qrSvg = await buildQrSvg(registryUrl);
  const htmlContent = buildCertificateHtml({
    authorData,
    blockchain,
    depositId,
    fileHash: hash,
    formattedDate,
    pdfUrl,
    proofUrl: blockchain.blockchainProofUrl ?? null,
    qrSvg,
    registryUrl,
    title: track.title || "Сертификат",
  });

  const htmlBytes = new TextEncoder().encode(htmlContent);
  const pdfBytes = await renderHtmlToPdf(htmlContent, {
    label: "track-deposit",
    errorMessage: "Не удалось сгенерировать PDF сертификата",
  });

  const { error: htmlUploadError } = await supabase.storage
    .from("certificates")
    .upload(certificateFileName, htmlBytes, {
      contentType: "text/html;charset=utf-8",
      cacheControl: "0",
      upsert: true,
    });

  if (htmlUploadError) {
    console.error("Error uploading HTML certificate:", htmlUploadError);
    throw new Error("Не удалось сохранить HTML сертификат");
  }

  const { error: pdfUploadError } = await supabase.storage
    .from("certificates")
    .upload(pdfFileName, pdfBytes, {
      contentType: "application/pdf",
      cacheControl: "31536000",
      upsert: true,
    });

  if (pdfUploadError) {
    console.error("Error uploading PDF certificate:", pdfUploadError);
    throw new Error("Не удалось сохранить PDF сертификат");
  }

  return {
    certificateUrl,
    pdfUrl,
    registryUrl,
    certificateHtmlHash: await generateHashFromBytes(htmlBytes),
    certificatePdfHash: await generateHashFromBytes(pdfBytes),
    certificateGeneratedAt: generatedAt,
  };
}
