import { createHash, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export type RobokassaMode = "live" | "test" | "off";
export const ROBOKASSA_MODE_KEY = "robokassa_mode";

export function getRobokassaCredentials(
  mode: Exclude<RobokassaMode, "off">,
  read = (key: string) => Deno.env.get(key),
) {
  const merchantLogin = read("ROBOKASSA_MERCHANT_LOGIN") || "";
  const livePasswords = ["ROBOKASSA_PASSWORD1", "ROBOKASSA_PASSWORD2"].map((key) => read(key) || "");
  const passwords = mode === "test"
    ? ["ROBOKASSA_TEST_PASSWORD1", "ROBOKASSA_TEST_PASSWORD2"].map((key) => read(key) || "")
    : livePasswords;
  const [password1, password2] = passwords;

  if (!merchantLogin.trim() || !password1.trim() || !password2.trim()) return null;
  if (mode === "test" && passwords.some((password) => livePasswords.includes(password))) return null;
  return { merchantLogin, password1, password2 };
}

export async function getRobokassaMode(client: SupabaseClient): Promise<RobokassaMode> {
  const { data, error } = await client.from("settings").select("value").eq("key", ROBOKASSA_MODE_KEY).maybeSingle();
  if (error) throw error;
  if (!data) return Deno.env.get("ROBOKASSA_TEST_MODE") === "true" ? "test" : "live";
  if (data.value === "live" || data.value === "test" || data.value === "off") return data.value;
  throw new Error("Invalid Robokassa mode");
}

export function robokassaMd5(value: string) {
  return createHash("md5").update(value, "utf8").digest("hex");
}

export function matchesRobokassaSignature(signature: string, value: string) {
  if (!/^[0-9a-f]{32}$/i.test(signature)) return false;
  const encoder = new TextEncoder();
  return timingSafeEqual(encoder.encode(signature.toLowerCase()), encoder.encode(robokassaMd5(value)));
}

// Live invoices use the existing signed 32-bit range.
export function isRobokassaTestInvoice(invId: string) {
  return /^3[0-9]{9}$/.test(invId);
}
