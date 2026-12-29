import { CodeLocation, CodeSlice } from "./SymbolTracker.js";
import type { LLMMessage, LLMProvider } from "../llm/LLMProvider.js";

import type { BCRecord } from "./RecordValidator.js";
import type { InterpretedFeedback } from "./ErrorInterpreter.js";
import type { SearchReplaceEdit } from "./PatchApplier.js";

export interface PatchResult {
  patch: string;
  edits?: SearchReplaceEdit[];
  explanation: string;
  model?: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface PatchFeedbackInput {
  interpreted?: InterpretedFeedback;
  guardViolations?: string[];
  rawErrorSummary?: string;
}

export interface PatchAgentOptions {
  maxRetries?: number;
  maxLocationsPerRecord?: number;
  maxFeedbackChars?: number;
  model?: string;
}

export interface GeneratePatchOptions {
  model?: string;
  iteration?: number;
}

export class PatchAgent {
  private readonly maxRetries: number;
  private readonly maxLocationsPerRecord: number;
  private readonly maxFeedbackChars: number;
  private readonly defaultModel?: string;

  constructor(
    private readonly llm: LLMProvider,
    options: PatchAgentOptions = {},
  ) {
    this.maxRetries = options.maxRetries ?? 1;
    this.maxLocationsPerRecord = options.maxLocationsPerRecord ?? 10;
    this.maxFeedbackChars = options.maxFeedbackChars ?? 2500;
    this.defaultModel = options.model;
  }

  /**
   * تولید پچ بر اساس BC Records، مکان‌های متأثر و بازخورد اختیاری تکرار قبلی
   */
  public async generatePatch(
    bcRecords: BCRecord[],
    locations: Map<string, CodeLocation[]>,
    feedback?: PatchFeedbackInput,
    options?: GeneratePatchOptions,
  ): Promise<PatchResult> {
    console.log(
      `[PatchAgent] Generating patch for ${bcRecords.length} BC Records...`,
    );

    const context = this.buildContext(bcRecords, locations, feedback);
    return this.generateFromContext(context, options);
  }

  /**
   * تولید پچ با استفاده مستقیم از برش‌های کد (CodeSlice) در مرز MAS / State مشترک
   */
  public async generatePatchFromSlices(
    bcRecords: BCRecord[],
    slices: CodeSlice[],
    feedback?: PatchFeedbackInput,
    options?: GeneratePatchOptions,
  ): Promise<PatchResult> {
    const locations = new Map<string, CodeLocation[]>();
    for (const slice of slices) {
      const list = locations.get(slice.bcId) ?? [];
      list.push({
        file: slice.file,
        line: slice.startLine,
        column: 1,
        text: slice.symbol,
        context: slice.code,
      });
      locations.set(slice.bcId, list);
    }
    return this.generatePatch(bcRecords, locations, feedback, options);
  }

  private async generateFromContext(
    context: string,
    options?: GeneratePatchOptions,
  ): Promise<PatchResult> {
    const prompt = this.buildPrompt(context);

    const messages: LLMMessage[] = [
      {
        role: "system",
        content:
          "You are a TypeScript expert that fixes breaking API changes without modifying test files or generated types. Prefer structured search/replace edits (and/or a minimal unified diff patch). Return ONLY a valid JSON object without markdown fences.",
      },
      { role: "user", content: prompt },
    ];

    let lastError: unknown;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalTokens = 0;
    let hasUsage = false;
    const requestedModel = options?.model ?? this.defaultModel;
    let resolvedModel = requestedModel;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      console.log(
        `[PatchAgent] Calling LLM (attempt ${attempt + 1}/${this.maxRetries + 1})...`,
      );
      const response = await this.llm.chat(messages, {
        model: requestedModel,
        agentName: "PatchAgent",
        iteration: options?.iteration,
      });

      if (response.model) {
        resolvedModel = response.model;
      }

      if (response.usage) {
        hasUsage = true;
        totalPromptTokens += response.usage.prompt_tokens ?? 0;
        totalCompletionTokens += response.usage.completion_tokens ?? 0;
        totalTokens += response.usage.total_tokens ?? 0;
      }

      const extracted = this.extractJsonObject(response.content);

      try {
        const parsed = JSON.parse(extracted);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(
            'Expected JSON object with "edits" or "patch", and "explanation".',
          );
        }

        const patch =
          typeof parsed.patch === "string" ? parsed.patch.trim() : "";
        const edits = this.parseEdits(parsed.edits);
        const explanation =
          typeof parsed.explanation === "string"
            ? parsed.explanation.trim()
            : "";

        if (!patch && (!edits || edits.length === 0)) {
          throw new Error(
            'Missing or empty "patch" and "edits" fields in LLM response.',
          );
        }

        const derivedPatch =
          patch || this.synthesizePatchFromEdits(edits ?? []);

        console.log(
          `[PatchAgent] Generated patch (${derivedPatch.length} chars${edits?.length ? `, ${edits.length} edits` : ""}).`,
        );
        return {
          patch: derivedPatch,
          edits,
          explanation,
          model: resolvedModel,
          usage: hasUsage
            ? {
                prompt_tokens: totalPromptTokens,
                completion_tokens: totalCompletionTokens,
                total_tokens: totalTokens,
              }
            : undefined,
        };
      } catch (err) {
        lastError = err;
        console.warn(
          `[PatchAgent] Attempt ${attempt + 1}/${this.maxRetries + 1} failed to parse/validate JSON.`,
        );

        if (attempt < this.maxRetries) {
          messages.push({ role: "assistant", content: response.content });
          messages.push({
            role: "user",
            content:
              'Your previous response was invalid. Return ONLY a JSON object with non-empty "edits" (array of {file, search, replace} with exact existing snippets) and/or non-empty "patch" (unified diff), plus string "explanation". Do not use @ts-ignore, @ts-expect-error, @ts-nocheck, as any, or as unknown as.',
          });
        }
      }
    }

    console.error(
      "[PatchAgent] Failed to parse LLM response as JSON after retries.",
    );
    throw new Error(`Invalid LLM response: ${String(lastError)}`);
  }

  private normalizeRelativePath(filePath: string): string {
    return filePath
      .replace(/\\/g, "/")
      .replace(/^\.?\//, "")
      .trim();
  }

  private parseEdits(rawEdits: unknown): SearchReplaceEdit[] | undefined {
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
      return undefined;
    }

    const valid: SearchReplaceEdit[] = [];
    for (const item of rawEdits) {
      if (!item || typeof item !== "object") continue;
      const rawFile =
        typeof (item as Record<string, unknown>).file === "string"
          ? (item as Record<string, unknown>).file
          : "";
      const file = this.normalizeRelativePath(rawFile as string);
      const search =
        typeof (item as Record<string, unknown>).search === "string"
          ? ((item as Record<string, unknown>).search as string)
          : "";
      const replace =
        typeof (item as Record<string, unknown>).replace === "string"
          ? ((item as Record<string, unknown>).replace as string)
          : "";

      if (file && search.length > 0) {
        valid.push({ file, search, replace });
      }
    }

    return valid.length > 0 ? valid : undefined;
  }

  private synthesizePatchFromEdits(edits: SearchReplaceEdit[]): string {
    return edits
      .map((edit) => {
        const file = this.normalizeRelativePath(edit.file);
        const searchLines = edit.search.split(/\r?\n/);
        const replaceLines = edit.replace.split(/\r?\n/);
        return [
          `--- a/${file}`,
          `+++ b/${file}`,
          `@@ -1,${searchLines.length} +1,${replaceLines.length} @@`,
          ...searchLines.map((l) => `-${l}`),
          ...replaceLines.map((l) => `+${l}`),
        ].join("\n");
      })
      .join("\n");
  }

  private buildContext(
    bcRecords: BCRecord[],
    locations: Map<string, CodeLocation[]>,
    feedback?: PatchFeedbackInput,
  ): string {
    let context = "## Breaking Changes:\n";
    for (const record of bcRecords) {
      context += `- [${record.id}] ${record.type}: '${record.old ?? ""}' → '${record.new ?? ""}' (schema: ${record.schema ?? ""})\n`;
    }

    context += "\n## Affected Code Locations:\n";
    for (const [recordId, locs] of locations.entries()) {
      context += `\n### ${recordId}:\n`;
      for (const loc of locs.slice(0, this.maxLocationsPerRecord)) {
        const relFile = this.normalizeRelativePath(loc.file);
        context += `File: ${relFile}:${loc.line}\n`;
        context += `\`\`\`typescript\n${loc.context}\n\`\`\`\n`;
      }
    }

    if (feedback) {
      context += "\n## Previous Iteration Feedback:\n";
      if (feedback.guardViolations && feedback.guardViolations.length > 0) {
        context += `PatchGuard violations (MUST FIX):\n- ${feedback.guardViolations.join("\n- ")}\n`;
      }
      if (feedback.interpreted?.summary) {
        context += `Error summary: ${feedback.interpreted.summary}\n`;
      }
      if (
        feedback.interpreted?.groups &&
        feedback.interpreted.groups.length > 0
      ) {
        for (const group of feedback.interpreted.groups) {
          context += `- Group [${group.bc_id ?? "N/A"}] (${group.error_codes.join(", ")}) in ${group.files.join(", ")}: ${group.suggested_fix}\n`;
        }
      }
      if (feedback.rawErrorSummary) {
        const trimmedSummary =
          feedback.rawErrorSummary.length > this.maxFeedbackChars
            ? `${feedback.rawErrorSummary.slice(0, this.maxFeedbackChars)}\n... [truncated]`
            : feedback.rawErrorSummary;
        context += `Raw compiler feedback:\n${trimmedSummary}\n`;
      }
    }

    return context;
  }

  private buildPrompt(context: string): string {
    return `The following TypeScript code has references affected by API breaking changes.
Generate minimal fixes without modifying test files or generated types, and without using @ts-ignore, @ts-expect-error, @ts-nocheck, "as any", or "as unknown as".

${context}

Return ONLY a JSON object with this structure:
{
  "edits": [
    {
      "file": "src/file.ts",
      "search": "exact existing snippet",
      "replace": "replacement snippet"
    }
  ],
  "patch": "--- a/file.ts\\n+++ b/file.ts\\n@@ -1,3 +1,3 @@\\n- old line\\n+ new line",
  "explanation": "Brief explanation of what was changed"
}`;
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
}
