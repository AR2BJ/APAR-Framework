import type {
  LLMMessage,
  LLMProvider,
  LLMResponse,
} from "../llm/LLMProvider.js";

import type { BCRecord } from "./RecordValidator.js";
import type { TscError } from "./TypeValidator.js";

export interface ErrorGroup {
  bc_id: string | null;
  error_codes: string[];
  files: string[];
  suggested_fix: string;
}

export interface InterpretedFeedback {
  summary: string;
  groups: ErrorGroup[];
  model?: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface ErrorInterpreterOptions {
  maxRetries?: number;
  maxErrorsInPrompt?: number;
  model?: string;
}

export interface InterpretOptions {
  model?: string;
  iteration?: number;
}

export class ErrorInterpreter {
  private readonly maxRetries: number;
  private readonly maxErrorsInPrompt: number;
  private readonly defaultModel?: string;

  constructor(
    private readonly llm: LLMProvider,
    options: ErrorInterpreterOptions = {},
  ) {
    this.maxRetries = options.maxRetries ?? 1;
    this.maxErrorsInPrompt = options.maxErrorsInPrompt ?? 50;
    this.defaultModel = options.model;
  }

  private addUsage(
    acc: {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
    },
    usage?: LLMResponse["usage"],
  ): boolean {
    if (!usage) return false;
    const prompt = usage.prompt_tokens ?? 0;
    const completion = usage.completion_tokens ?? 0;
    const total = usage.total_tokens ?? prompt + completion;
    acc.prompt_tokens += prompt;
    acc.completion_tokens += completion;
    acc.total_tokens += total;
    return true;
  }

  /**
   * خطاهای tsc را با LLM تفسیر و گروه‌بندی می‌کند.
   */
  public async interpret(
    errors: TscError[],
    bcRecords: BCRecord[],
    options?: InterpretOptions,
  ): Promise<InterpretedFeedback> {
    console.log(`[ErrorInterpreter] Interpreting ${errors.length} errors...`);

    const requestedModel = options?.model ?? this.defaultModel;

    if (errors.length === 0) {
      return {
        summary: "No errors to interpret.",
        groups: [],
        model: requestedModel,
      };
    }

    const truncatedErrors = errors.slice(0, this.maxErrorsInPrompt);
    const errorList = truncatedErrors
      .map((e, i) => {
        const loc = `${e.file_path.replace(/\\/g, "/")}:${e.line}:${e.character}`;
        const ctx = e.context_code
          ? `\n     ctx: ${e.context_code.replace(/\s+/g, " ").slice(0, 180)}`
          : "";
        return `${i + 1}. [${e.error_code}] ${loc} → ${e.message_text}${ctx}`;
      })
      .join("\n");

    const truncationNote =
      errors.length > truncatedErrors.length
        ? `\n... (and ${errors.length - truncatedErrors.length} more errors omitted)`
        : "";

    const bcList =
      bcRecords.length > 0
        ? bcRecords
            .map(
              (r) =>
                `- [${r.id}] ${r.type} (breaking=${r.breaking}): '${r.old ?? ""}' → '${r.new ?? ""}' (${r.schema ?? "Unknown"})`,
            )
            .join("\n")
        : "- (none)";

    const prompt = `You are analyzing TypeScript compiler errors that resulted from API breaking changes.

TypeScript Errors:
${errorList}${truncationNote}

Breaking Change Records:
${bcList}

Group these errors by their root cause (same underlying breaking change), and suggest what needs to be fixed.

Return ONLY a JSON object with this structure:
{
  "summary": "Brief summary of the issue",
  "groups": [
    {
      "bc_id": "BC-1",
      "error_codes": ["TS2551"],
      "files": ["src/api.ts"],
      "suggested_fix": "Replace user_name with username"
    }
  ]
}`;

    const messages: LLMMessage[] = [
      {
        role: "system",
        content:
          "You are an expert at interpreting TypeScript compiler errors. Return ONLY a valid JSON object without markdown fences or extra commentary.",
      },
      { role: "user", content: prompt },
    ];

    const totalUsage = {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    };
    let hasAnyUsage = false;
    let lastError: unknown;
    let resolvedModel = requestedModel;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const response = await this.llm.chat(messages, {
        model: requestedModel,
        agentName: "ErrorInterpreter",
        iteration: options?.iteration,
      });
      if (response.model) {
        resolvedModel = response.model;
      }
      if (this.addUsage(totalUsage, response.usage)) {
        hasAnyUsage = true;
      }

      const extracted = this.extractJsonObject(response.content);

      try {
        const parsed = JSON.parse(extracted);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Expected top-level JSON value to be an object.");
        }

        const groups = Array.isArray(parsed.groups)
          ? parsed.groups.map((g: unknown) => this.normalizeGroup(g))
          : [];

        console.log(`[ErrorInterpreter] Grouped into ${groups.length} groups.`);
        return {
          summary:
            typeof parsed.summary === "string" ? parsed.summary.trim() : "",
          groups,
          model: resolvedModel,
          usage: hasAnyUsage ? totalUsage : undefined,
        };
      } catch (err) {
        lastError = err;
        console.warn(
          `[ErrorInterpreter] Attempt ${attempt + 1}/${this.maxRetries + 1} failed to parse JSON.`,
        );

        if (attempt < this.maxRetries) {
          messages.push({ role: "assistant", content: response.content });
          messages.push({
            role: "user",
            content:
              'Your previous response was not a valid JSON object matching the required schema. Return ONLY a JSON object with "summary" (string) and "groups" (array).',
          });
        }
      }
    }

    console.error(
      "[ErrorInterpreter] Failed to parse LLM response after retries.",
    );
    throw new Error(`Invalid LLM response: ${String(lastError)}`);
  }

  private extractJsonObject(raw: string): string {
    const trimmed = raw.trim();

    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced?.[1]?.trim() ?? trimmed;

    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return candidate.slice(start, end + 1);
    }

    return candidate;
  }

  private normalizeGroup(raw: unknown): ErrorGroup {
    const obj = (raw && typeof raw === "object" ? raw : {}) as Record<
      string,
      unknown
    >;

    const rawBcId = typeof obj.bc_id === "string" ? obj.bc_id.trim() : "";
    const errorCodes = Array.from(
      new Set(
        Array.isArray(obj.error_codes)
          ? obj.error_codes
              .filter((c): c is string => typeof c === "string")
              .map((c) => c.trim())
              .filter(Boolean)
          : [],
      ),
    );

    const files = Array.from(
      new Set(
        Array.isArray(obj.files)
          ? obj.files
              .filter((f): f is string => typeof f === "string")
              .map((f) =>
                f
                  .trim()
                  .replace(/\\/g, "/")
                  .replace(/^\.?\//, ""),
              )
              .filter(Boolean)
          : [],
      ),
    );

    return {
      bc_id: rawBcId.length > 0 ? rawBcId : null,
      error_codes: errorCodes,
      files,
      suggested_fix:
        typeof obj.suggested_fix === "string" ? obj.suggested_fix.trim() : "",
    };
  }
}
