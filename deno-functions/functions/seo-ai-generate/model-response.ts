interface SeoGenerateResponse {
  title: string;
  description: string;
  og_title: string;
  og_description: string;
  keywords: string[];
  alt_text?: string;
}

interface ChatCompletionMessage {
  content?: string | Array<{ type?: string; text?: string }>;
  role?: string;
  reasoning_content?: string;
  provider_specific_fields?: {
    reasoning_content?: string;
  };
}

export interface ChatCompletionResponse {
  choices?: Array<{
    finish_reason?: string;
    index?: number;
    message?: ChatCompletionMessage;
  }>;
}

function extractMessageContent(message?: ChatCompletionMessage): string {
  if (!message?.content) return "";

  if (typeof message.content === "string") {
    return message.content.trim();
  }

  return message.content
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("")
    .trim();
}

export function extractReasoningContent(message?: ChatCompletionMessage): string {
  return (
    message?.reasoning_content?.trim() ||
    message?.provider_specific_fields?.reasoning_content?.trim() ||
    ""
  );
}

export function getFallbackContent(message?: ChatCompletionMessage): string {
  const directContent = extractMessageContent(message);
  if (directContent) return directContent;

  const reasoningContent = extractReasoningContent(message);
  if (reasoningContent.includes("{")) {
    return reasoningContent;
  }

  return "";
}

export function parseJsonFromResponse(text: string): SeoGenerateResponse | null {
  try {
    const fencedJsonMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fencedJsonMatch?.[1]) {
      return JSON.parse(fencedJsonMatch[1].trim()) as SeoGenerateResponse;
    }

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]) as SeoGenerateResponse;
    }
  } catch {
    // fallback
  }
  return null;
}
