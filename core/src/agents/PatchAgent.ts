import type { Agent, AgentContext, AgentOutput } from "@/kernel/Agent.js";
import type { BCRecord } from "@/components/RecordValidator.js";
import type { CodeLocation } from "@/components/SymbolTracker.js";
import {
  PatchAgent as ComponentPatchAgent,
  type PatchFeedbackInput,
  type PatchResult,
} from "@/components/PatchAgentComponent.js";
import type { SearchReplaceEdit } from "@/components/PatchApplier.js";

export interface PatchAgentInput {
  iteration: number;
  bcRecords: BCRecord[];
  locationsMap: Map<string, CodeLocation[]>;
  feedback?: PatchFeedbackInput;
}

export interface PatchAgentOutput {
  patch: string;
  edits: SearchReplaceEdit[];
  explanation?: string;
  modelUsed?: string;
  raw?: PatchResult;
}

type PatchResultWithExtras = PatchResult & {
  edits?: SearchReplaceEdit[];
  explanation?: string;
};

export class PatchAgent implements Agent<PatchAgentInput, PatchAgentOutput> {
  public readonly name = "PatchAgent";
  public readonly stage = "patch" as const;

  public async execute(
    input: PatchAgentInput,
    ctx: AgentContext,
  ): Promise<AgentOutput<PatchAgentOutput>> {
    const startedAt = Date.now();
    const warnings: string[] = [];
    let tokensUsed = 0;
    const stageModel = ctx.modelsByStage?.[this.stage] ?? ctx.activeModel;

    const budgetCheck = ctx.budget.check();
    if (!budgetCheck.allowed) {
      const reason = `Skipped PatchAgent due to budget: ${budgetCheck.reason ?? "limit reached"}`;
      ctx.logger.warn(this.stage, reason, input.iteration);
      return {
        ok: false,
        data: {
          patch: "",
          edits: [],
          modelUsed: stageModel,
        },
        errors: [reason],
        meta: {
          durationMs: Date.now() - startedAt,
          tokensUsed: 0,
        },
      };
    }

    try {
      const componentAgent = new ComponentPatchAgent(ctx.llm, {
        model: stageModel,
      });
      const result = (await componentAgent.generatePatch(
        input.bcRecords,
        input.locationsMap,
        input.feedback,
        {
          model: stageModel,
          iteration: input.iteration,
        },
      )) as PatchResultWithExtras;

      const modelUsed = result.model ?? stageModel;
      const promptTokens = result.usage?.prompt_tokens ?? 0;
      const completionTokens = result.usage?.completion_tokens ?? 0;
      tokensUsed =
        result.usage?.total_tokens ?? promptTokens + completionTokens;

      ctx.budget.recordUsage({
        promptTokens,
        completionTokens,
        totalTokens: tokensUsed,
        llmCalls: 1,
      });
      ctx.state.usage.promptTokens += promptTokens;
      ctx.state.usage.completionTokens += completionTokens;
      ctx.state.usage.totalTokens += tokensUsed;
      ctx.state.usage.llmCalls += 1;

      const edits = this.extractEdits(result, input.locationsMap);
      const patchText = result.patch ?? "";

      if (!patchText && edits.length === 0) {
        warnings.push(
          "PatchAgent returned empty patch and no structured edits.",
        );
        ctx.logger.warn(
          this.stage,
          warnings[warnings.length - 1],
          input.iteration,
        );
      }

      ctx.artifacts.writeIterationArtifact(input.iteration, "edits.json", {
        edits,
        explanation: result.explanation,
        modelUsed,
        hasUnifiedDiff: patchText.trim().length > 0,
      });

      ctx.logger.info(
        this.stage,
        `Generated patch (edits=${edits.length}, diffBytes=${Buffer.byteLength(patchText, "utf8")}, tokens=${tokensUsed})`,
        input.iteration,
        {
          modelUsed: modelUsed ?? "default",
        },
      );

      return {
        ok: true,
        data: {
          patch: patchText,
          edits,
          explanation: result.explanation,
          modelUsed,
          raw: result,
        },
        meta: {
          durationMs: Date.now() - startedAt,
          tokensUsed,
          warnings: warnings.length > 0 ? warnings : undefined,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.logger.error(
        this.stage,
        `PatchAgent failed: ${message}`,
        input.iteration,
      );

      return {
        ok: false,
        data: {
          patch: "",
          edits: [],
          modelUsed: stageModel,
        },
        errors: [message],
        meta: {
          durationMs: Date.now() - startedAt,
          tokensUsed,
          warnings: warnings.length > 0 ? warnings : undefined,
        },
      };
    }
  }

  private normalizeRelativePath(filePath: string): string {
    return filePath.replace(/\\/g, "/").replace(/^\.?\//, "");
  }

  private parseDiffHeaderPath(rawHeader: string): string | null {
    const cleaned = rawHeader.trim().split("\t")[0].trim();
    if (!cleaned || cleaned === "/dev/null") return null;
    return this.normalizeRelativePath(cleaned.replace(/^[ab]\//, ""));
  }

  private extractEdits(
    patchResult: PatchResultWithExtras,
    locationsMap: Map<string, CodeLocation[]>,
  ): SearchReplaceEdit[] {
    if (Array.isArray(patchResult.edits) && patchResult.edits.length > 0) {
      return patchResult.edits.map((e) => ({
        ...e,
        file: this.normalizeRelativePath(e.file),
      }));
    }

    if (!patchResult.patch) return [];

    const edits: SearchReplaceEdit[] = [];
    const lines = patchResult.patch.split(/\r?\n/);

    let oldFile: string | null = null;
    let newFile: string | null = null;
    let inHunk = false;
    let hasMutation = false;
    let searchLines: string[] = [];
    let replaceLines: string[] = [];

    const knownFiles = new Set(
      Array.from(locationsMap.values())
        .flat()
        .map((loc) => this.normalizeRelativePath(loc.file)),
    );

    const flushHunk = () => {
      if (!inHunk || !hasMutation) {
        inHunk = false;
        hasMutation = false;
        searchLines = [];
        replaceLines = [];
        return;
      }

      const isNewFile = oldFile === null && newFile !== null;
      const isDeletedFile = oldFile !== null && newFile === null;
      const targetFile = newFile ?? oldFile;

      if (targetFile) {
        const candidateSearch = isNewFile ? "" : searchLines.join("\n");
        const candidateReplace = isDeletedFile ? "" : replaceLines.join("\n");
        const isKnownFile = knownFiles.has(targetFile);

        if (
          isNewFile ||
          isDeletedFile ||
          isKnownFile ||
          candidateSearch.trim().length > 0
        ) {
          edits.push({
            file: targetFile,
            search: candidateSearch,
            replace: candidateReplace,
          });
        }
      }

      inHunk = false;
      hasMutation = false;
      searchLines = [];
      replaceLines = [];
    };

    for (const line of lines) {
      if (line.startsWith("diff --git ")) {
        flushHunk();
        oldFile = null;
        newFile = null;
      } else if (line.startsWith("--- ")) {
        flushHunk();
        oldFile = this.parseDiffHeaderPath(line.slice(4));
      } else if (line.startsWith("+++ ")) {
        newFile = this.parseDiffHeaderPath(line.slice(4));
      } else if (line.startsWith("@@ ")) {
        flushHunk();
        inHunk = true;
      } else if (
        line.startsWith("index ") ||
        line.startsWith("new file mode ") ||
        line.startsWith("deleted file mode ") ||
        line.startsWith("\\ No newline at end of file")
      ) {
        continue;
      } else if (inHunk) {
        if (line.startsWith(" ")) {
          const ctxLine = line.slice(1);
          searchLines.push(ctxLine);
          replaceLines.push(ctxLine);
        } else if (line.startsWith("-")) {
          hasMutation = true;
          searchLines.push(line.slice(1));
        } else if (line.startsWith("+")) {
          hasMutation = true;
          replaceLines.push(line.slice(1));
        } else if (
          line === "" &&
          (searchLines.length > 0 || replaceLines.length > 0)
        ) {
          searchLines.push("");
          replaceLines.push("");
        }
      }
    }

    flushHunk();
    return edits;
  }
}
