import type { Agent, AgentContext, AgentOutput } from "../kernel/Agent.js";
import { BCRecord, RecordValidator } from "../components/RecordValidator.js";

import { ChangeClassifier } from "../components/ChangeClassifier.js";
import { DiffRunner } from "../components/DiffRunner.js";

export interface SpecAnalysisInput {
  oldSpecPath: string;
  newSpecPath: string;
  enableClassifier?: boolean;
}

export interface SpecAnalysisOutput {
  bcRecords: BCRecord[];
  rawChangesCount: number;
  classifierUsed: boolean;
  deduplicatedCount: number;
  modelUsed?: string;
}

export class SpecAnalysisAgent implements Agent<
  SpecAnalysisInput,
  SpecAnalysisOutput
> {
  public readonly name = "SpecAnalysisAgent";
  public readonly stage = "spec-analysis" as const;

  public async execute(
    input: SpecAnalysisInput,
    ctx: AgentContext,
  ): Promise<AgentOutput<SpecAnalysisOutput>> {
    const startedAt = Date.now();
    const warnings: string[] = [];
    let tokensUsed = 0;
    let classifierUsed = false;
    const stageModel = ctx.modelsByStage?.[this.stage] ?? ctx.activeModel;
    let modelUsed = stageModel;

    try {
      const diffRunner = new DiffRunner(input.oldSpecPath, input.newSpecPath);
      const { changes } = diffRunner.run();

      const validator = new RecordValidator();
      let records: BCRecord[] = validator.process(changes);

      if (input.enableClassifier !== false && changes.length > 0) {
        const budgetCheck = ctx.budget.check();
        if (budgetCheck.allowed) {
          try {
            const classifier = new ChangeClassifier(ctx.llm, {
              model: stageModel,
            });
            const {
              records: classified,
              usage,
              model,
            } = await classifier.classifyWithUsage(changes, {
              model: stageModel,
            });
            classifierUsed = true;
            if (model) {
              modelUsed = model;
            }

            const promptTokens = usage?.prompt_tokens ?? 0;
            const completionTokens = usage?.completion_tokens ?? 0;
            const totalTokens =
              usage?.total_tokens ?? promptTokens + completionTokens;

            tokensUsed += totalTokens;
            ctx.budget.recordUsage({
              promptTokens,
              completionTokens,
              totalTokens,
              llmCalls: 1,
            });
            ctx.state.usage.promptTokens += promptTokens;
            ctx.state.usage.completionTokens += completionTokens;
            ctx.state.usage.totalTokens += totalTokens;
            ctx.state.usage.llmCalls += 1;

            const validated = validator.validateRecords(classified);
            if (validated.length > 0) {
              records = validated;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            warnings.push(`ChangeClassifier fallback to heuristic: ${msg}`);
            ctx.logger.warn(this.stage, warnings[warnings.length - 1]);
          }
        } else {
          warnings.push(
            `Skipped ChangeClassifier due to budget: ${budgetCheck.reason ?? "limit reached"}`,
          );
          ctx.logger.warn(this.stage, warnings[warnings.length - 1]);
        }
      }

      const beforeDedupe = records.length;
      records = this.deduplicateRecords(records);
      const deduplicatedCount = Math.max(0, beforeDedupe - records.length);

      ctx.state.bcRecords = records;
      ctx.artifacts.writeJson("bc_records.json", records);
      ctx.logger.info(
        this.stage,
        `BC records=${records.length} (rawChanges=${changes.length}, deduped=${deduplicatedCount}, classifier=${classifierUsed})`,
        undefined,
        {
          modelUsed: modelUsed ?? "default",
          classifierUsed,
        },
      );

      return {
        ok: true,
        data: {
          bcRecords: records,
          rawChangesCount: changes.length,
          classifierUsed,
          deduplicatedCount,
          modelUsed,
        },
        meta: {
          durationMs: Date.now() - startedAt,
          tokensUsed,
          warnings: warnings.length > 0 ? warnings : undefined,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.logger.error(this.stage, `SpecAnalysisAgent failed: ${message}`);

      return {
        ok: false,
        data: {
          bcRecords: [],
          rawChangesCount: 0,
          classifierUsed,
          deduplicatedCount: 0,
          modelUsed,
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

  private deduplicateRecords(records: BCRecord[]): BCRecord[] {
    const seen = new Set<string>();
    const unique: BCRecord[] = [];

    for (const record of records) {
      const key = [
        record.type ?? "",
        record.schema ?? "",
        record.old ?? "",
        record.new ?? "",
        record.endpoint ?? "",
      ].join("|");

      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(record);
    }

    return unique;
  }
}
