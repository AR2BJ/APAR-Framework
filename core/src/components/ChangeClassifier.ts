import {
  BCRecord,
  BreakingChangeClassifier,
  BreakingChangeSeverity,
  BreakingChangeType,
  HttpMethod,
} from "./RecordValidator.js";
import type {
  LLMMessage,
  LLMProvider,
  LLMResponse,
} from "../llm/LLMProvider.js";

import type { RawChange } from "./DiffRunner.js";

export interface ClassificationResult {
  records: BCRecord[];
  usage?: LLMResponse["usage"];
  model?: string;
}

const VALID_CHANGE_TYPES = new Set<BreakingChangeType>([
  "PROPERTY_RENAMED",
  "PROPERTY_REMOVED",
  "PROPERTY_ADDED",
  "TYPE_CHANGED",
  "COMPOSITE",
  "UNKNOWN",
]);

const VALID_SEVERITIES = new Set<BreakingChangeSeverity>([
  "low",
  "medium",
  "high",
  "critical",
]);

const VALID_HTTP_METHODS = new Set<HttpMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD",
]);

export interface ChangeClassifierOptions {
  maxRetries?: number;
  model?: string;
}

export interface ClassifyOptions {
  model?: string;
}

export class ChangeClassifier {
  private readonly maxRetries: number;
  private readonly defaultModel?: string;

  constructor(
    private readonly llm: LLMProvider,
    options: ChangeClassifierOptions = {},
  ) {
    this.maxRetries = options.maxRetries ?? 1;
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
    acc.prompt_tokens += usage.prompt_tokens ?? 0;
    acc.completion_tokens += usage.completion_tokens ?? 0;
    acc.total_tokens += usage.total_tokens ?? 0;
    return true;
  }

  public async classify(
    rawChanges: RawChange[],
    options?: ClassifyOptions,
  ): Promise<BCRecord[]> {
    const result = await this.classifyWithUsage(rawChanges, options);
    return result.records;
  }

  public async classifyWithUsage(
    rawChanges: RawChange[],
    options?: ClassifyOptions,
  ): Promise<ClassificationResult> {
    console.log(
      `[ChangeClassifier] Classifying ${rawChanges.length} raw changes...`,
    );

    if (rawChanges.length === 0) {
      return {
        records: [],
        usage: undefined,
        model: options?.model ?? this.defaultModel,
      };
    }

    const changesList = rawChanges
      .map((c, i) => `${i + 1}. [${c.type}] ${c.path} → ${c.description}`)
      .join("\n");

    const basePrompt = `Analyze the following raw API changes detected by oasdiff and classify them into breaking change records.

Raw changes:
${changesList}

For each change, determine if it's:
- PROPERTY_RENAMED: A property was removed and another added (likely a rename) -> breaking: true, requires non-empty old and new
- PROPERTY_REMOVED: Only a property was removed -> breaking: true, old non-empty, new: null
- PROPERTY_ADDED: Only a property was added -> breaking: false (unless required/breaking), old: null, new non-empty
- TYPE_CHANGED: Same property but different type
- COMPOSITE: Multiple related changes -> requires non-empty children_ids
- UNKNOWN: Cannot be confidently classified

Return ONLY a JSON array with this structure:
[
  {
    "id": "BC-1",
    "type": "PROPERTY_RENAMED",
    "breaking": true,
    "severity": "high",
    "schema": "User",
    "old": "user_name",
    "new": "username",
    "endpoint": "/users/{id}",
    "method": "GET",
    "source_path": "/components/schemas/User",
    "confidence": 0.9
  }
]`;

    const messages: LLMMessage[] = [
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
    const requestedModel = options?.model ?? this.defaultModel;
    let resolvedModel = requestedModel;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const response = await this.llm.chat(messages, {
        model: requestedModel,
        agentName: "ChangeClassifier",
      });
      if (response.model) {
        resolvedModel = response.model;
      }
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
          model: resolvedModel,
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
              "Your previous response was not a valid JSON array matching the required schema. Return ONLY a valid JSON array with id, type, breaking, old, new, endpoint, and source_path.",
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

  private normalizeNullableString(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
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

    const defaultBreaking =
      type === "PROPERTY_RENAMED" ||
      type === "PROPERTY_REMOVED" ||
      type === "TYPE_CHANGED" ||
      type === "COMPOSITE";

    const breaking =
      typeof obj.breaking === "boolean" ? obj.breaking : defaultBreaking;

    const sourcePath =
      typeof obj.source_path === "string" && obj.source_path.trim().length > 0
        ? obj.source_path.trim()
        : typeof obj.endpoint === "string" && obj.endpoint.trim().length > 0
          ? obj.endpoint.trim()
          : "/";

    let oldVal = this.normalizeNullableString(obj.old);
    let newVal = this.normalizeNullableString(obj.new);

    // هم‌ترازی حداقلی با شرط‌های allOf در bc-record.schema.json
    if (type === "PROPERTY_REMOVED") {
      newVal = null;
    } else if (type === "PROPERTY_ADDED") {
      oldVal = null;
    }

    const record: BCRecord = {
      id:
        typeof obj.id === "string" && obj.id.trim().length > 0
          ? obj.id.trim()
          : `BC-${index + 1}`,
      type,
      breaking,
      schema:
        obj.schema === null
          ? null
          : typeof obj.schema === "string"
            ? obj.schema.trim()
            : "Unknown",
      old: oldVal,
      new: newVal,
      endpoint: this.normalizeNullableString(obj.endpoint),
      source_path: sourcePath,
      classifier: "llm" as BreakingChangeClassifier,
    };

    if (
      typeof obj.severity === "string" &&
      VALID_SEVERITIES.has(obj.severity as BreakingChangeSeverity)
    ) {
      record.severity = obj.severity as BreakingChangeSeverity;
    }

    if (obj.method === null) {
      record.method = null;
    } else if (
      typeof obj.method === "string" &&
      VALID_HTTP_METHODS.has(obj.method.toUpperCase() as HttpMethod)
    ) {
      record.method = obj.method.toUpperCase() as HttpMethod;
    }

    if (typeof obj.old_type === "string" || obj.old_type === null) {
      record.old_type = obj.old_type;
    }
    if (typeof obj.new_type === "string" || obj.new_type === null) {
      record.new_type = obj.new_type;
    }

    if (
      typeof obj.confidence === "number" &&
      obj.confidence >= 0 &&
      obj.confidence <= 1
    ) {
      record.confidence = obj.confidence;
    }

    if (Array.isArray(obj.children_ids)) {
      const ids = obj.children_ids.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      );
      if (ids.length > 0) {
        record.children_ids = ids;
      }
    }

    return record;
  }
}
