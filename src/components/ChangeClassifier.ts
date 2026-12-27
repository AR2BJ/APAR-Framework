import { LLMProvider, LLMResponse } from "../llm/LLMProvider";

import { BCRecord } from "./RecordValidator";
import { RawChange } from "./DiffRunner";

export type BreakingChangeType =
  | "PROPERTY_RENAMED"
  | "PROPERTY_REMOVED"
  | "PROPERTY_ADDED"
  | "TYPE_CHANGED"
  | "COMPOSITE"
  | "UNKNOWN";

export interface ClassificationResult {
  records: BCRecord[];
  usage?: LLMResponse["usage"];
}

const VALID_CHANGE_TYPES = new Set<BreakingChangeType>([
  "PROPERTY_RENAMED",
  "PROPERTY_REMOVED",
  "PROPERTY_ADDED",
  "TYPE_CHANGED",
  "COMPOSITE",
  "UNKNOWN",
]);

export interface ChangeClassifierOptions {
  maxRetries?: number;
}

export class ChangeClassifier {
  private readonly maxRetries: number;

  constructor(
    private readonly llm: LLMProvider,
    options: ChangeClassifierOptions = {},
  ) {
    this.maxRetries = options.maxRetries ?? 1;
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
    acc.prompt_tokens += usage.prompt_tokens ?? 0;
    acc.completion_tokens += usage.completion_tokens ?? 0;
    acc.total_tokens += usage.total_tokens ?? 0;
    return true;
  }

  /**
   * تفاوت‌های خام را با LLM به BC Records معنادار تبدیل می‌کند.
   */
  public async classify(rawChanges: RawChange[]): Promise<BCRecord[]> {
    const result = await this.classifyWithUsage(rawChanges);
    return result.records;
  }

  /**
   * همان classify، همراه با تجمیع مصرف توکن در همهٔ تلاش‌ها (شامل retry).
   */
  public async classifyWithUsage(
    rawChanges: RawChange[],
  ): Promise<ClassificationResult> {
    console.log(
      `[ChangeClassifier] Classifying ${rawChanges.length} raw changes...`,
    );

    if (rawChanges.length === 0) {
      return { records: [], usage: undefined };
    }

    const changesList = rawChanges
      .map((c, i) => `${i + 1}. [${c.type}] ${c.path} → ${c.description}`)
      .join("\n");

    const basePrompt = `Analyze the following raw API changes detected by oasdiff and classify them into breaking change records.

Raw changes:
${changesList}

For each change, determine if it's:
- PROPERTY_RENAMED: A property was removed and another added (likely a rename)
- PROPERTY_REMOVED: Only a property was removed
- PROPERTY_ADDED: Only a property was added (usually NOT breaking, unless required)
- TYPE_CHANGED: Same property but different type
- COMPOSITE: Multiple related changes
- UNKNOWN: Cannot be confidently classified

Return ONLY a JSON array with this structure:
[
  {
    "id": "BC-1",
    "type": "PROPERTY_RENAMED",
    "schema": "User",
    "old": "user_name",
    "new": "username",
    "endpoint": "/users/{id}",
    "source_path": "/components/schemas/User"
  }
]`;

    const messages: Array<{
      role: "system" | "user" | "assistant";
      content: string;
    }> = [
      {
        role: "system",
        content:
          "You are an expert at analyzing OpenAPI breaking changes. Return ONLY a valid JSON array without markdown fences or extra commentary.",
      },
      { role: "user", content: basePrompt },
    ];

    const totalUsage = {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    };
    let hasAnyUsage = false;

    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const response = await this.llm.chat(messages);
      if (this.addUsage(totalUsage, response.usage)) {
        hasAnyUsage = true;
      }

      const extracted = this.extractJsonArray(response.content);

      try {
        const parsed = JSON.parse(extracted);
        if (!Array.isArray(parsed)) {
          throw new Error("Expected top-level JSON value to be an array.");
        }

        const normalized = parsed.map((item, index) =>
          this.normalizeRecord(item, index),
        );
        console.log(
          `[ChangeClassifier] LLM returned ${normalized.length} valid records.`,
        );
        return {
          records: normalized,
          usage: hasAnyUsage ? totalUsage : undefined,
        };
      } catch (err) {
        lastError = err;
        console.warn(
          `[ChangeClassifier] Attempt ${attempt + 1}/${this.maxRetries + 1} failed to parse/validate JSON.`,
        );

        if (attempt < this.maxRetries) {
          messages.push({ role: "assistant", content: response.content });
          messages.push({
            role: "user",
            content:
              "Your previous response was not a valid JSON array matching the required schema. Return ONLY a valid JSON array with id, type, schema, old, new, endpoint, and source_path.",
          });
        }
      }
    }

    console.error(
      "[ChangeClassifier] Failed to parse LLM response after retries.",
    );
    throw new Error(`Invalid LLM response: ${String(lastError)}`);
  }

  private extractJsonArray(raw: string): string {
    const trimmed = raw.trim();

    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced?.[1]?.trim() ?? trimmed;

    const start = candidate.indexOf("[");
    const end = candidate.lastIndexOf("]");
    if (start !== -1 && end > start) {
      return candidate.slice(start, end + 1);
    }

    return candidate;
  }

  private normalizeRecord(raw: unknown, index: number): BCRecord {
    if (!raw || typeof raw !== "object") {
      throw new Error(`Record at index ${index} is not an object.`);
    }

    const obj = raw as Record<string, unknown>;
    const rawType =
      typeof obj.type === "string" ? obj.type.toUpperCase() : "UNKNOWN";
    const type: BreakingChangeType = VALID_CHANGE_TYPES.has(
      rawType as BreakingChangeType,
    )
      ? (rawType as BreakingChangeType)
      : "UNKNOWN";

    const sourcePath =
      typeof obj.source_path === "string" && obj.source_path.trim().length > 0
        ? obj.source_path.trim()
        : typeof obj.endpoint === "string" && obj.endpoint.trim().length > 0
          ? obj.endpoint.trim()
          : "/";

    return {
      id:
        typeof obj.id === "string" && obj.id.trim().length > 0
          ? obj.id.trim()
          : `BC-${index + 1}`,
      type,
      schema: typeof obj.schema === "string" ? obj.schema : "",
      old: typeof obj.old === "string" || obj.old === null ? obj.old : null,
      new: typeof obj.new === "string" || obj.new === null ? obj.new : null,
      endpoint:
        typeof obj.endpoint === "string" || obj.endpoint === null
          ? obj.endpoint
          : null,
      source_path: sourcePath,
    } as BCRecord;
  }
}
