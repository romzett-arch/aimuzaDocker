export async function generateHashFromBytes(data: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = new Uint8Array(data);
  const hashBuffer = await crypto.subtle.digest("SHA-256", bytes);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function generateHash(data: string): Promise<string> {
  const encoder = new TextEncoder();
  return generateHashFromBytes(encoder.encode(data));
}
