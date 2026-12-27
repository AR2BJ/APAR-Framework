import "dotenv/config";

import { LLMMessage, LLMProvider, LLMResponse } from "./LLMProvider";

export interface OpenAICompatibleConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  referer?: string;
  title?: string;
}

interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  usage?: RawUsage;
}

function normalizeUsage(usage?: RawUsage): LLMResponse["usage"] {
  if (!usage) {
    return undefined;
  }

  const promptTokens = usage.prompt_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? 0;
  const totalTokens = usage.total_tokens ?? promptTokens + completionTokens;

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
  };
}

export class OpenAICompatibleProvider implements LLMProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly maxTokens: number;
  private readonly temperature: number;
  private readonly timeoutMs: number;
  private readonly referer?: string;
  private readonly title?: string;

  constructor(config: OpenAICompatibleConfig = {}) {
    this.apiKey =
      config.apiKey ??
      process.env.IRANROUTER_API_KEY ??
      process.env.OPENAI_API_KEY ??
      "";
    this.baseUrl = (
      config.baseUrl ??
      process.env.OPENAI_BASE_URL ??
      "https://iranrouter.net/api/v1"
    ).replace(/\/+$/, "");
    this.model =
      config.model ?? process.env.FREE_LLM_MODEL ?? "iranrouter/free";
    this.maxTokens = config.maxTokens ?? 1024;
    this.temperature = config.temperature ?? 0;
    this.timeoutMs = config.timeoutMs ?? 100_000;
    this.referer = config.referer ?? process.env.IRANROUTER_HTTP_REFERER;
    this.title = config.title ?? process.env.IRANROUTER_APP_TITLE;
  }

  public async chat(messages: LLMMessage[]): Promise<LLMResponse> {
    if (!this.apiKey) {
      throw new Error(
        "Missing API key for OpenAICompatibleProvider (set IRANROUTER_API_KEY or OPENAI_API_KEY).",
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (this.referer) {
      headers["HTTP-Referer"] = this.referer;
    }
    if (this.title) {
      headers["X-Title"] = this.title;
    }

    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: this.model,
          messages,
          max_tokens: this.maxTokens,
          temperature: this.temperature,
        }),
      });

      const rawText = await response.text();
      if (!response.ok) {
        throw new Error(
          `OpenAICompatibleProvider HTTP ${response.status}: ${rawText.slice(0, 500)}`,
        );
      }

      let parsed: ChatCompletionResponse;
      try {
        parsed = JSON.parse(rawText) as ChatCompletionResponse;
      } catch (parseErr) {
        const preview = rawText.slice(0, 300);
        throw new Error(
          `OpenAICompatibleProvider invalid JSON response: ${preview} (${
            parseErr instanceof Error ? parseErr.message : String(parseErr)
          })`,
        );
      }

      const content = parsed.choices?.[0]?.message?.content ?? "";

      return {
        content,
        usage: normalizeUsage(parsed.usage),
      };
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(
          `OpenAICompatibleProvider request timed out after ${this.timeoutMs}ms`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
