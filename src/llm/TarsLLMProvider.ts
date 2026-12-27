import "dotenv/config";

import * as http from "http";
import * as https from "https";

import { LLMMessage, LLMProvider, LLMResponse } from "./LLMProvider";

export interface TarsConfig {
  apiKey: string;
  baseUrl: string; // مثال: https://tars.chat/api/v1 (بدون اسلش اضافه)
  model: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  extraHeaders?: Record<string, string>;
}

export class TarsLLMProvider implements LLMProvider {
  private readonly config: TarsConfig;

  constructor(config: TarsConfig) {
    this.config = {
      temperature: 0,
      maxTokens: 2000,
      timeoutMs: 60_000,
      ...config,
    };
  }

  async chat(messages: LLMMessage[]): Promise<LLMResponse> {
    const normalizedBase = this.config.baseUrl.replace(/\/+$/, "");
    const endpoint = `${normalizedBase}/chat/completions`;
    const urlObj = new URL(endpoint);

    const payload = JSON.stringify({
      model: this.config.model,
      messages,
      max_tokens: this.config.maxTokens,
      temperature: this.config.temperature,
    });

    const isHttps = urlObj.protocol === "https:";
    const transport = isHttps ? https : http;

    return new Promise<LLMResponse>((resolve, reject) => {
      const req = transport.request(
        {
          hostname: urlObj.hostname,
          port: urlObj.port || (isHttps ? 443 : 80),
          path: `${urlObj.pathname}${urlObj.search}`,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.config.apiKey}`,
            "Content-Length": Buffer.byteLength(payload),
            ...(this.config.extraHeaders ?? {}),
          },
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            raw += chunk;
          });
          res.on("end", () => {
            const statusCode = res.statusCode ?? 0;
            let parsed: any;
            try {
              parsed = raw ? JSON.parse(raw) : {};
            } catch {
              return reject(
                new Error(
                  `TarsLLMProvider HTTP ${statusCode}: non-JSON response: ${raw.slice(0, 300)}`,
                ),
              );
            }

            if (statusCode < 200 || statusCode >= 300) {
              return reject(
                new Error(
                  `TarsLLMProvider HTTP ${statusCode}: ${JSON.stringify(parsed?.error ?? parsed)}`,
                ),
              );
            }

            if (parsed?.error) {
              return reject(
                new Error(
                  `TarsLLMProvider API error: ${JSON.stringify(parsed.error)}`,
                ),
              );
            }

            const content = parsed?.choices?.[0]?.message?.content ?? "";
            resolve({
              content,
              usage: parsed?.usage,
            });
          });
        },
      );

      req.setTimeout(this.config.timeoutMs ?? 60_000, () => {
        req.destroy(
          new Error(
            `TarsLLMProvider request timed out after ${this.config.timeoutMs}ms`,
          ),
        );
      });

      req.on("error", reject);
      req.write(payload);
      req.end();
    });
  }
}
