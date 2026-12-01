export type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

type Toggle = { enabled?: boolean };
export interface AutomodSettings {
  stopwords?: Toggle & { words?: string[] };
  link_filter?: Toggle & { max_links?: number; blacklist_domains?: string[] };
  regex_filters?: Toggle & { patterns?: string[] };
  newbie_premod?: Toggle & { max_trust_level?: number };
  ad_policy?: Toggle & {
    whitelist_domains?: string[];
    blacklist_domains?: string[];
    max_links_per_post?: number;
    min_trust_level_links?: number;
    min_trust_level_promo?: number;
    max_promo_per_day?: number;
    action?: string;
    ai_ad_detection?: boolean;
  };
  ai_moderation?: Toggle & {
    min_text_length?: number;
    confidence_threshold?: number;
    skip_trust_level?: number;
    spam_detection?: boolean;
    quality_check?: boolean;
  };
}

export interface AutomodRequest {
  content: string;
  title?: string;
  type: "post" | "topic";
}

export interface AutomodResult {
  allowed: boolean;
  reason?: string;
  message?: string;
  flags?: string[];
  human_flags?: string[];
  auto_hidden?: boolean;
  hidden_reason?: string;
}

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};
