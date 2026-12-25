import { LLMMessage, LLMProvider } from "../llm/LLMProvider";

import { BCRecord } from "./RecordValidator";
import { TscError } from "./TypeValidator";

export interface ErrorGroup {
  bc_id: string | null;
  error_codes: string[];
  files: string[];
  suggested_fix: string;
}

export interface InterpretedFeedback {
  summary: string;
  groups: ErrorGroup[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface ErrorInterpreterOptions {
  maxRetries?: number;
  maxErrorsInPrompt?: number;
}

export class ErrorInterpreter {
  private readonly maxRetries: number;
  private readonly maxErrorsInPrompt: number;

  constructor(
    private readonly llm: LLMProvider,
    options: ErrorInterpreterOptions = {},
  ) {
    this.maxRetries = options.maxRetries ?? 1;
    this.maxErrorsInPrompt = options.maxErrorsInPrompt ?? 50;
  }

  /**
   * خطاهای tsc را با LLM تفسیر و گروه‌بندی می‌کند.
   */
  public async interpret(
    errors: TscError[],
    bcRecords: BCRecord[],
  ): Promise<InterpretedFeedback> {
    console.log(`[ErrorInterpreter] Interpreting ${errors.length} errors...`);

    if (errors.length === 0) {
      return { summary: "No errors to interpret.", groups: [] };
    }

    const truncatedErrors = errors.slice(0, this.maxErrorsInPrompt);
    const errorList = truncatedErrors
      .map(
        (e, i) =>
          `${i + 1}. [${e.error_code}] ${e.file_path}:${e.line} → ${e.message_text}`,
      )
      .join("\n");

    const truncationNote =
      errors.length > truncatedErrors.length
        ? `\n... (and ${errors.length - truncatedErrors.length} more errors omitted)`
        : "";

    const bcList = bcRecords
      .map(
        (r) =>
          `- [${r.id}] ${r.type}: '${r.old ?? ""}' → '${r.new ?? ""}' (${r.schema ?? ""})`,
      )
      .join("\n");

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

    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const response = await this.llm.chat(messages);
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
          summary: typeof parsed.summary === "string" ? parsed.summary : "",
          groups,
          usage: response.usage,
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

    return {
      bc_id: typeof obj.bc_id === "string" ? obj.bc_id : null,
      error_codes: Array.isArray(obj.error_codes)
        ? obj.error_codes.filter((c): c is string => typeof c === "string")
        : [],
      files: Array.isArray(obj.files)
        ? obj.files.filter((f): f is string => typeof f === "string")
        : [],
      suggested_fix:
        typeof obj.suggested_fix === "string" ? obj.suggested_fix : "",
    };
  }
}
