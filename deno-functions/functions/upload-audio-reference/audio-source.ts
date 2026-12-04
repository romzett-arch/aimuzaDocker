export function inferAudioExtension(source: string, mimeType?: string): "mp3" | "wav" {
  const normalizedMimeType = mimeType?.toLowerCase();
  if (normalizedMimeType === "audio/wav" || normalizedMimeType === "audio/wave" || normalizedMimeType === "audio/x-wav") {
    return "wav";
  }
  if (normalizedMimeType === "audio/mpeg" || normalizedMimeType === "audio/mp3") {
    return "mp3";
  }

  try {
    const path = new URL(source).pathname;
    const extension = decodeURIComponent(path).match(/\.(mp3|wav|wave)$/i)?.[1]?.toLowerCase();
    return extension === "wav" || extension === "wave" ? "wav" : "mp3";
  } catch {
    const extension = source.split(/[?#]/)[0].match(/\.(mp3|wav|wave)$/i)?.[1]?.toLowerCase();
    return extension === "wav" || extension === "wave" ? "wav" : "mp3";
  }
}

export function createSafeProviderFileName(source: string, mimeType?: string): string {
  const extension = inferAudioExtension(source, mimeType);
  const transliteration: Record<string, string> = {
    а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "yo", ж: "zh", з: "z", и: "i", й: "y",
    к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f",
    х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
  };

  let sourceName = source;
  try {
    const pathParts = decodeURIComponent(new URL(source).pathname).split("/");
    sourceName = pathParts.at(-1) || source;
  } catch {
    sourceName = source.split(/[?#]/)[0].split(/[\\/]/).at(-1) || source;
  }

  const baseName = sourceName.replace(/\.(mp3|wav|wave)$/i, "");
  const transliterated = Array.from(baseName.toLowerCase())
    .map((character) => transliteration[character] ?? character)
    .join("")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28)
    .replace(/-+$/g, "");
  const safeBaseName = transliterated || "audio-reference";
  const uniqueSuffix = crypto.randomUUID().slice(0, 6);

  return `${safeBaseName}-${uniqueSuffix}.${extension}`;
}

export async function resolvePublicAudioUrl(audioUrl: string): Promise<{ fileUrl: string; fileName: string }> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(audioUrl);
  } catch {
    throw new Error("Некорректная ссылка на аудио");
  }

  const host = parsedUrl.hostname.toLowerCase();
  const isYandexDisk = host === "disk.yandex.ru" || host.endsWith(".disk.yandex.ru") || host === "yadi.sk";

  if (!isYandexDisk) {
    return {
      fileUrl: audioUrl,
      fileName: createSafeProviderFileName(audioUrl),
    };
  }

  let publicKey = audioUrl;
  let resourcePath = "";
  const yandexParts = parsedUrl.pathname.split("/").filter(Boolean);
  if ((yandexParts[0] === "d" || yandexParts[0] === "i") && yandexParts[1]) {
    publicKey = `${parsedUrl.origin}/${yandexParts[0]}/${yandexParts[1]}`;
    const restPath = yandexParts.slice(2).join("/");
    if (restPath) {
      resourcePath = `/${decodeURIComponent(restPath)}`;
    }
  }

  const apiUrl = new URL("https://cloud-api.yandex.net/v1/disk/public/resources/download");
  apiUrl.searchParams.set("public_key", publicKey);
  if (resourcePath) {
    apiUrl.searchParams.set("path", resourcePath);
  }

  console.log(`Resolving Yandex Disk URL: publicKey=${publicKey}, path=${resourcePath || "/"}`);
  const response = await fetch(apiUrl);

  if (!response.ok) {
    console.error("Yandex Disk resolve failed:", response.status, await response.text());
    throw new Error("Не удалось получить прямую ссылку на файл Яндекс.Диска. Проверьте, что доступ открыт по ссылке.");
  }

  const data = await response.json();
  if (!data?.href) {
    console.error("Yandex Disk resolve returned no href:", data);
    throw new Error("Яндекс.Диск не вернул прямую ссылку на аудиофайл");
  }

  return {
    fileUrl: data.href,
    fileName: createSafeProviderFileName(String(data.name || parsedUrl.pathname)),
  };
}
