import { loggedTimewebFetch, type AuditContext } from "./timeweb-audit.ts";

export type TextProvider = "timeweb" | "deepseek";
export type TextModelSettings = {
  provider: TextProvider;
  model: string;
  agentId: string;
  enabled: boolean;
};
type StoredModel = TextModelSettings & { sealedKey: string; updatedAt?: string };
export type TextModelConnection = { provider: TextProvider; model: string; url: string; token: string };

const encoder = new TextEncoder();
const defaultAgentId = "df42cd86-5e91-459e-a95a-a7befb625292";

function serviceKey() {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!key) throw new Error("Хранилище текстовой модели недоступно");
  return key;
}

async function encryptionKey() {
  const secret = Deno.env.get("SITE_TEXT_MODEL_ENCRYPTION_KEY") || Deno.env.get("JWT_SECRET") || "";
  if (secret.length < 32) throw new Error("Серверный ключ шифрования модели недоступен");
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`aimuza:site-text-model:v1:${secret}`));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function sealToken(token: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await encryptionKey(), encoder.encode(token)));
  return btoa(String.fromCharCode(...iv, ...ciphertext));
}

async function openToken(value: string) {
  const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await encryptionKey(), bytes.slice(12));
  return new TextDecoder().decode(plaintext);
}

async function modelConfig(config?: StoredModel): Promise<StoredModel | null> {
  const api = Deno.env.get("SUPABASE_URL");
  if (!api) throw new Error("Хранилище текстовой модели недоступно");
  const key = serviceKey();
  const response = await fetch(`${api}/rest/v1/rpc/security_site_text_model`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(config ? { p_config: config } : {}),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Хранилище текстовой модели недоступно");
  return await response.json();
}

function makeConnection(settings: TextModelSettings, token: string): TextModelConnection {
  if (settings.provider !== "deepseek" && settings.provider !== "timeweb") throw new Error("Выберите провайдера модели");
  if (settings.provider === "timeweb" && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(settings.agentId)) {
    throw new Error("Укажите UUID агента Timeweb");
  }
  if (!/^[\w./:-]{1,120}$/.test(settings.model)) throw new Error("Укажите идентификатор модели");
  if (!/^[\x21-\x7e]{8,2048}$/.test(token)) throw new Error("Укажите API-ключ провайдера");
  const url = settings.provider === "timeweb"
    ? `https://agent.timeweb.cloud/api/v1/cloud-ai/agents/${settings.agentId}/v1/chat/completions`
    : "https://api.deepseek.com/v1/chat/completions";
  return { provider: settings.provider, model: settings.model, url, token };
}

function legacyConnection(): TextModelConnection | null {
  const timeweb = Deno.env.get("TIMEWEB_AGENT_TOKEN")?.trim();
  if (timeweb) return {
    provider: "timeweb", model: "qwen3.5-flash", token: timeweb,
    url: `https://agent.timeweb.cloud/api/v1/cloud-ai/agents/${Deno.env.get("TIMEWEB_AGENT_ID") || defaultAgentId}/v1/chat/completions`,
  };
  const deepseek = Deno.env.get("DEEPSEEK_API_KEY")?.trim();
  return deepseek ? { provider: "deepseek", model: "deepseek-chat", token: deepseek, url: "https://api.deepseek.com/v1/chat/completions" } : null;
}

export async function resolveSiteTextModel() {
  const stored = await modelConfig();
  if (!stored) return legacyConnection();
  return stored.enabled ? makeConnection(stored, await openToken(stored.sealedKey)) : null;
}

export async function getTextModelStatus() {
  const stored = await modelConfig();
  if (stored) {
    const { provider, model, agentId, enabled, updatedAt } = stored;
    return { provider, model, agentId, enabled, updatedAt, source: "admin", hasKey: !!stored.sealedKey };
  }
  const legacy = legacyConnection();
  return {
    provider: legacy?.provider ?? "timeweb",
    model: legacy?.model ?? "",
    agentId: Deno.env.get("TIMEWEB_AGENT_ID") || defaultAgentId,
    enabled: Boolean(legacy),
    source: legacy ? "server" : "none",
    hasKey: false,
  };
}

async function testConnection(connection: TextModelConnection) {
  const response = await fetch(connection.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${connection.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: connection.model, messages: [{ role: "user", content: "Ответь одним словом: OK." }], max_tokens: 64 }),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  }).catch(() => { throw new Error("Сервер модели недоступен"); });
  if (!response.ok) throw new Error(`Провайдер отклонил проверку (HTTP ${response.status})`);
  const payload = await response.json().catch(() => null);
  if (typeof payload?.choices?.[0]?.message?.content !== "string" || !payload.choices[0].message.content.trim()) {
    throw new Error("Модель вернула пустой или неподдерживаемый ответ");
  }
}

export async function checkTextModel() {
  const connection = await resolveSiteTextModel();
  if (!connection) throw new Error("Подключите текстовую модель");
  await testConnection(connection);
}

export async function saveTextModel(settings: TextModelSettings, newToken: string) {
  const stored = await modelConfig();
  if (!settings.enabled) {
    const { provider, model, agentId } = stored ?? settings;
    return modelConfig({ provider, model, agentId, enabled: false, sealedKey: stored?.sealedKey ?? "" });
  }
  const token = newToken || (stored?.sealedKey && stored.provider === settings.provider
    ? await openToken(stored.sealedKey).catch(() => { throw new Error("Введите API-ключ заново"); })
    : "");
  const connection = makeConnection(settings, token);
  await testConnection(connection);
  await modelConfig({ ...settings, sealedKey: await sealToken(token) });
}

export function siteTextFetch(connection: TextModelConnection, context: AuditContext, payload: Record<string, unknown>, timeout = 25000) {
  return loggedTimewebFetch(context, connection.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${connection.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, model: connection.model }),
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  }, connection.provider);
}
