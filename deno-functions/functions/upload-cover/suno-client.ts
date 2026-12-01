const SUNO_API_KEY = Deno.env.get("SUNO_API_KEY");
const SUNO_API_BASE = "https://api.sunoapi.org";

export async function requestSunoCover(sunoPayload: Record<string, unknown>) {
  console.log("Sending to Suno upload-cover API:", JSON.stringify(sunoPayload));

  const sunoResponse = await fetch(`${SUNO_API_BASE}/api/v1/generate/upload-cover`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${SUNO_API_KEY}`,
    },
    body: JSON.stringify(sunoPayload),
  });

  const sunoData = await sunoResponse.json();
  console.log("Suno upload-cover response:", JSON.stringify(sunoData));

  return { sunoResponse, sunoData };
}
