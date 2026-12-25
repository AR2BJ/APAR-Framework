import { LLMMessage, LLMProvider } from "../llm/LLMProvider";

import { BCRecord } from "./RecordValidator";
import { CodeLocation } from "./SymbolTracker";
import { InterpretedFeedback } from "./ErrorInterpreter";

export interface PatchResult {
  patch: string;
  explanation: string;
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
}

export class PatchAgent {
  private readonly maxRetries: number;
  private readonly maxLocationsPerRecord: number;

  constructor(
    private readonly llm: LLMProvider,
    options: PatchAgentOptions = {},
  ) {
    this.maxRetries = options.maxRetries ?? 1;
    this.maxLocationsPerRecord = options.maxLocationsPerRecord ?? 10;
  }

  /**
   * تولید پچ بر اساس BC Records، مکان‌های متأثر و بازخورد اختیاری تکرار قبلی
   */
  public async generatePatch(
    bcRecords: BCRecord[],
    locations: Map<string, CodeLocation[]>,
    feedback?: PatchFeedbackInput,
  ): Promise<PatchResult> {
    console.log(
      `[PatchAgent] Generating patch for ${bcRecords.length} BC Records...`,
    );

    const context = this.buildContext(bcRecords, locations, feedback);
    const prompt = this.buildPrompt(context);

    const messages: LLMMessage[] = [
      {
        role: "system",
        content:
          "You are a TypeScript expert that generates unified diff patches to fix breaking API changes without modifying test files or generated types. Return ONLY a valid JSON object without markdown fences.",
      },
      { role: "user", content: prompt },
    ];

    let lastError: unknown;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalTokens = 0;
    let hasUsage = false;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      console.log(
        `[PatchAgent] Calling LLM (attempt ${attempt + 1}/${this.maxRetries + 1})...`,
      );
      const response = await this.llm.chat(messages);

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
            'Expected JSON object with "patch" and "explanation".',
          );
        }

        const patch =
          typeof parsed.patch === "string" ? parsed.patch.trim() : "";
        const explanation =
          typeof parsed.explanation === "string"
            ? parsed.explanation.trim()
            : "";

        if (!patch) {
          throw new Error('Missing or empty "patch" field in LLM response.');
        }

        console.log(`[PatchAgent] Generated patch (${patch.length} chars).`);
        return {
          patch,
          explanation,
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
              'Your previous response was invalid. Return ONLY a JSON object with non-empty string "patch" (unified diff) and string "explanation". Do not use @ts-ignore, @ts-expect-error, or as any.',
          });
        }
      }
    }

    console.error(
      "[PatchAgent] Failed to parse LLM response as JSON after retries.",
    );
    throw new Error(`Invalid LLM response: ${String(lastError)}`);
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
        context += `File: ${loc.file}:${loc.line}\n`;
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
        context += `Raw compiler feedback:\n${feedback.rawErrorSummary}\n`;
      }
    }

    return context;
  }

  private buildPrompt(context: string): string {
    return `The following TypeScript code has references affected by API breaking changes.
Generate a minimal unified diff patch (git diff format) to fix them without modifying test files or generated types, and without using @ts-ignore, @ts-expect-error, or "as any".

${context}

Return ONLY a JSON object with this structure:
{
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
