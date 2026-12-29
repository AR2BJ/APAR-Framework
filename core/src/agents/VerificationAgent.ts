import type { Agent, AgentContext, AgentOutput } from "../kernel/Agent.js";
import {
  ErrorInterpreter,
  type InterpretedFeedback,
} from "../components/ErrorInterpreter.js";
import type { BCRecord } from "../components/RecordValidator.js";
import { TestRunner, type TestRunResult } from "../components/TestRunner.js";
import { TypeValidator, type TscError } from "../components/TypeValidator.js";

export interface VerificationInput {
  iteration: number;
  workspacePath: string;
  bcRecords?: BCRecord[];
  enableErrorInterpreter?: boolean;
  enableTestRunner?: boolean;
  testCommand?: string;
}

export type TestRunResultWithSkip = TestRunResult & {
  skipped?: boolean;
};

export interface VerificationOutput {
  tscSuccess: boolean;
  tscErrors: TscError[];
  testsEnabled: boolean;
  testResult?: TestRunResultWithSkip;
  testsPassed: boolean;
  verified: boolean;
  interpretedFeedback?: InterpretedFeedback;
  rawErrorSummary?: string;
  interpreterTokensUsed?: number;
  modelUsed?: string;
}

export class VerificationAgent implements Agent<
  VerificationInput,
  VerificationOutput
> {
  public readonly name = "VerificationAgent";
  public readonly stage = "verification" as const;

  public async execute(
    input: VerificationInput,
    ctx: AgentContext,
  ): Promise<AgentOutput<VerificationOutput>> {
    const startedAt = Date.now();
    const warnings: string[] = [];
    const stageModel = ctx.modelsByStage?.[this.stage] ?? ctx.activeModel;
    let tokensUsed = 0;

    try {
      const typeValidator = new TypeValidator(input.workspacePath);
      const tscResult = typeValidator.validate();
      const tscErrors = tscResult.errors ?? [];
      const tscSuccess = Boolean(tscResult.success) && tscErrors.length === 0;

      const tscText = tscErrors
        .map(
          (e) => `${e.file_path}:${e.line} [${e.error_code}] ${e.message_text}`,
        )
        .join("\n");

      ctx.artifacts.writeIterationArtifact(input.iteration, "tsc.txt", tscText);

      let testResult: TestRunResultWithSkip | undefined;
      let testsPassed = true;
      const testsEnabled = Boolean(input.enableTestRunner);

      if (testsEnabled) {
        const runner = new TestRunner(input.workspacePath, {
          command: input.testCommand,
        });
        testResult = runner.run() as TestRunResultWithSkip;
        ctx.artifacts.writeIterationArtifact(
          input.iteration,
          "test.txt",
          testResult,
        );

        testsPassed = Boolean(testResult?.success) && !testResult?.skipped;
        if (testResult?.skipped) {
          warnings.push("TestRunner reported skipped; treating as unverified.");
          ctx.logger.warn(
            this.stage,
            warnings[warnings.length - 1],
            input.iteration,
          );
        }
      }

      const verified = tscSuccess && testsPassed;
      let interpretedFeedback: InterpretedFeedback | undefined;
      let rawErrorSummary: string | undefined;

      if (!verified) {
        if (tscSuccess && !testsPassed) {
          rawErrorSummary = this.buildTestFailureSummary(testResult);
        } else if (
          input.enableErrorInterpreter !== false &&
          ctx.budget.check().allowed &&
          tscErrors.length > 0
        ) {
          ctx.logger.info(
            this.stage,
            "Running ErrorInterpreter",
            input.iteration,
            {
              stage: this.stage,
              mode: "llm",
              component: "ErrorInterpreter",
              modelUsed: stageModel ?? "default",
            },
          );

          const errorInterpreter = new ErrorInterpreter(ctx.llm, {
            model: stageModel,
          });
          interpretedFeedback = await errorInterpreter.interpret(
            tscErrors,
            input.bcRecords ?? [],
            {
              model: stageModel,
              iteration: input.iteration,
            },
          );

          const p = interpretedFeedback.usage?.prompt_tokens ?? 0;
          const c = interpretedFeedback.usage?.completion_tokens ?? 0;
          const t = interpretedFeedback.usage?.total_tokens ?? p + c;
          tokensUsed += t;

          ctx.budget.recordUsage({
            promptTokens: p,
            completionTokens: c,
            totalTokens: t,
            llmCalls: 1,
          });
          ctx.state.usage.promptTokens += p;
          ctx.state.usage.completionTokens += c;
          ctx.state.usage.totalTokens += t;
          ctx.state.usage.llmCalls += 1;
        } else if (tscErrors.length > 0) {
          rawErrorSummary = tscErrors
            .slice(0, 20)
            .map(
              (e) =>
                `${e.file_path}:${e.line} [${e.error_code}] ${e.message_text}`,
            )
            .join("\n");
        }
      }

      ctx.logger.info(
        this.stage,
        `tscSuccess=${tscSuccess} (errors=${tscErrors.length}), testsEnabled=${testsEnabled}, testsPassed=${testsPassed}, verified=${verified}`,
        input.iteration,
        {
          modelUsed: stageModel ?? "default",
          interpreterTokensUsed: tokensUsed,
        },
      );

      return {
        ok: true,
        data: {
          tscSuccess,
          tscErrors,
          testsEnabled,
          testResult,
          testsPassed,
          verified,
          interpretedFeedback,
          rawErrorSummary,
          interpreterTokensUsed: tokensUsed,
          modelUsed: stageModel,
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
        `VerificationAgent failed: ${message}`,
        input.iteration,
      );

      return {
        ok: false,
        data: {
          tscSuccess: false,
          tscErrors: [],
          testsEnabled: Boolean(input.enableTestRunner),
          testsPassed: false,
          verified: false,
          interpreterTokensUsed: tokensUsed,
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

  private buildTestFailureSummary(
    testResult: TestRunResultWithSkip | undefined,
  ): string {
    if (!testResult) {
      return "Regression tests did not produce a valid result.";
    }
    const label = testResult.skipped
      ? "skipped (not verified)"
      : `failed (exitCode=${testResult.exitCode})`;
    return `Regression tests ${label}:\n${(testResult.output ?? "").slice(0, 1500)}`;
  }
}
