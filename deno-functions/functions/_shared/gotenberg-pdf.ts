// HTML → PDF through Gotenberg: one renderer for the deposit and gold-pack certificates.
export async function renderHtmlToPdf(
  html: string,
  { label, errorMessage }: { label: string; errorMessage: string },
): Promise<Uint8Array> {
  const gotenbergUrl = Deno.env.get("GOTENBERG_URL") || "http://gotenberg:3000";
  const formData = new FormData();
  formData.append(
    "files",
    new Blob([new TextEncoder().encode(html)], { type: "text/html;charset=utf-8" }),
    "index.html",
  );
  formData.append("preferCssPageSize", "true");
  formData.append("printBackground", "true");

  const response = await fetch(`${gotenbergUrl}/forms/chromium/convert/html`, {
    method: "POST",
    body: formData,
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    console.error(`[${label}] Gotenberg error:`, response.status, errorText);
    throw new Error(errorMessage);
  }

  return new Uint8Array(await response.arrayBuffer());
}
