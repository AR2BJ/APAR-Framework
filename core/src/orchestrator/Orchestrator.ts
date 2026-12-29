import * as path from "path";

import type { AgentContext } from "../kernel/Agent.js";
import { ArtifactStore } from "../kernel/Artifacts.js";
import { Budget } from "../kernel/Budget.js";
import { Logger } from "../kernel/Logger.js";
import { createInitialState, type SharedState } from "../kernel/State.js";

import { LocalizationAgent } from "../agents/LocalizationAgent.js";
import { PatchAgent } from "../agents/PatchAgent.js";
import { SpecAnalysisAgent } from "../agents/SpecAnalysisAgent.js";
import { VerificationAgent } from "../agents/VerificationAgent.js";

import {
  type BCRecord,
  type CodeLocation,
  type ExecutionMode,
  type IterationResult,
  type OrchestratorConfig,
  type PatchFeedbackInput,
  type PipelineResult,
  type PipelineStage,
  type TscError,
} from "./OrchestratorTypes.js";
import { BaselineRunner } from "./BaselineRunner.js";
import { PatchExecutionManager } from "./PatchExecutionManager.js";
import {
  createIsolationContext,
  type IsolationContext,
} from "./WorkspaceIsolation.js";

export type {
  ExecutionIsolationMode,
  ExecutionMode,
  IterationResult,
  ModelsByStage,
  OrchestratorConfig,
  PipelineResult,
  PipelineStage,
} from "./OrchestratorTypes.js";

export class Orchestrator {
  private readonly config: OrchestratorConfig;
  private readonly runId: string;
  private readonly scenarioId: string;
  private readonly runArtifactsDir: string;
  private readonly artifacts: ArtifactStore;
  private readonly logger: Logger;
  private readonly baselineRunner = new BaselineRunner();

  private readonly specAgent = new SpecAnalysisAgent();
  private readonly localizationAgent = new LocalizationAgent();
  private readonly patchAgent = new PatchAgent();
  private readonly verificationAgent = new VerificationAgent();

  private startTime = 0;

  constructor(config: OrchestratorConfig) {
    this.config = config;
    this.runId =
      config.runId ??
      `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    this.scenarioId =
      config.runId ?? path.basename(path.resolve(config.repoPath));

    const baseRunsDir = config.artifactsDir
      ? path.resolve(config.artifactsDir)
      : path.resolve(process.cwd(), "runs");
    this.runArtifactsDir = path.join(baseRunsDir, this.runId);
    this.artifacts = new ArtifactStore(this.runArtifactsDir);
    this.logger = new Logger({
      runId: this.runId,
      scenarioId: this.scenarioId,
      eventsFilePath: path.join(this.runArtifactsDir, "events.jsonl"),
    });
  }

  private resolveModel(stage: PipelineStage): string | undefined {
    return this.config.modelsByStage?.[stage] ?? this.config.model;
  }

  private setStageContextModel(
    ctx: AgentContext,
    stage: PipelineStage,
  ): string | undefined {
    const model = this.resolveModel(stage);
    ctx.activeModel = model;
    ctx.modelsByStage = this.config.modelsByStage;
    return model;
  }

  private logStageMeta(
    stage: PipelineStage,
    mode: ExecutionMode,
    iteration?: number,
    extra: Record<string, unknown> = {},
  ): void {
    this.logger.info("stage", `Stage ${stage} (${mode})`, iteration, {
      stage,
      mode,
      modelUsed: this.resolveModel(stage) ?? "default",
      ...extra,
    });
  }

  public async run(): Promise<PipelineResult> {
    this.startTime = Date.now();
    const iterations: IterationResult[] = [];
    const isolation = createIsolationContext({
      sourceRepoPath: this.config.repoPath,
      runId: this.runId,
      runArtifactsDir: this.runArtifactsDir,
      executionIsolation: this.config.executionIsolation,
      preserveWorkspace: this.config.preserveWorkspace,
      logger: this.logger,
    });
    const workingRepoPath = isolation.workingRepoPath;

    const budget = new Budget(
      {
        maxIterations: this.config.maxIterations,
        maxTokens: this.config.maxTokens,
        maxTimeMs: this.config.maxTimeMs,
      },
      this.startTime,
    );

    const state: SharedState = createInitialState(this.runId, {
      id: this.scenarioId,
      repoPath: workingRepoPath,
      oldSpecPath: this.config.oldSpecPath,
      newSpecPath: this.config.newSpecPath,
      generatedTypesPath: this.config.generatedTypesPath,
    });

    const ctx: AgentContext = {
      runId: this.runId,
      scenarioId: this.scenarioId,
      workspacePath: workingRepoPath,
      runsDir: path.dirname(this.runArtifactsDir),
      state,
      budget,
      artifacts: this.artifacts,
      logger: this.logger,
      llm: this.config.llmProvider!,
      activeModel: this.config.model,
      modelsByStage: this.config.modelsByStage,
    };

    this.logger.info(
      "start",
      `Starting pipeline for ${workingRepoPath} (isolation=${isolation.modeUsed})`,
      undefined,
      {
        runId: this.runId,
        branchName: isolation.branchName,
        artifactsPath: this.runArtifactsDir,
        defaultModel: this.config.model ?? "default",
      },
    );

    try {
      // گام ۰: Baseline و بازتولید تایپ‌ها
      const baseline = this.baselineRunner.run(
        {
          workingRepoPath,
          newSpecPath: this.config.newSpecPath,
          generatedTypesPath: this.config.generatedTypesPath,
          strictBaseline: this.config.strictBaseline,
        },
        state,
      );
      if (!baseline.ok) {
        return this.buildResult(
          state,
          false,
          iterations,
          [],
          new Map(),
          baseline.beforeErrors,
          baseline.afterErrors,
          workingRepoPath,
          isolation,
          baseline.reason ?? "Baseline validation failed",
        );
      }

      // گام ۱: SpecAnalysisAgent (هیبریدی؛ پیش‌فرض فعال)
      const enableClassifier = this.config.enableChangeClassifier ?? true;
      this.setStageContextModel(ctx, "spec-analysis");
      this.logStageMeta(
        "spec-analysis",
        enableClassifier ? "llm" : "heuristic",
      );
      const specRes = await this.specAgent.execute(
        {
          oldSpecPath: this.config.oldSpecPath,
          newSpecPath: this.config.newSpecPath,
          enableClassifier,
        },
        ctx,
      );
      const bcRecords = specRes.data.bcRecords;

      // گام ۲: LocalizationAgent (هسته قطعی)
      this.setStageContextModel(ctx, "localization");
      this.logStageMeta("localization", "deterministic");
      const locRes = await this.localizationAgent.execute(
        {
          workspacePath: workingRepoPath,
          bcRecords,
          tscErrors: baseline.afterErrors,
        },
        ctx,
      );
      const affectedLocations = locRes.data.locationsMap;

      // گام ۳ و ۴: حلقهٔ هماهنگی PatchAgent <- PatchExecutionManager <- VerificationAgent
      const patchExec = new PatchExecutionManager(
        workingRepoPath,
        this.logger,
        this.artifacts,
      );

      let feedback: PatchFeedbackInput | undefined;
      let lastErrors: TscError[] = baseline.afterErrors;
      let iterationCount = 0;
      let success = false;
      let stopReason: string | undefined;

      while (iterationCount < this.config.maxIterations) {
        const budgetBefore = budget.check(true);
        if (!budgetBefore.allowed) {
          stopReason = budgetBefore.reason;
          state.status = "budget_exceeded";
          this.logger.warn(
            "budget",
            stopReason ?? "Budget exceeded.",
            iterationCount,
          );
          break;
        }

        iterationCount++;
        budget.recordIteration();
        const iterStart = Date.now();
        let iterTokens = 0;

        // ۱) تولید پچ توسط PatchAgent
        this.setStageContextModel(ctx, "patch");
        this.logStageMeta("patch", "llm", iterationCount);
        const patchRes = await this.patchAgent.execute(
          {
            iteration: iterationCount,
            bcRecords,
            locationsMap: affectedLocations,
            feedback,
          },
          ctx,
        );
        iterTokens += patchRes.meta.tokensUsed ?? 0;

        // ۲) Guard + Snapshot + اعمال اتمی پچ
        const execOutcome = patchExec.applyWithGuard(
          iterationCount,
          patchRes.data.patch ?? "",
          patchRes.data.edits,
        );
        if (!execOutcome.ok) {
          feedback = execOutcome.feedback;
          iterations.push({
            iteration: iterationCount,
            tscErrors: lastErrors,
            patchGuardResult: execOutcome.postGuard ?? execOutcome.preGuard,
            applyResult: execOutcome.applyResult,
            rolledBack: execOutcome.rolledBack,
            tokensUsed: iterTokens,
            durationMs: Date.now() - iterStart,
          });
          continue;
        }

        // ۳) راستی‌آزمایی توسط VerificationAgent (همراه با تفسیر خطا در صورت نیاز)
        this.setStageContextModel(ctx, "verification");
        this.logStageMeta("verification", "deterministic", iterationCount);
        const verifyRes = await this.verificationAgent.execute(
          {
            bcRecords,
            iteration: iterationCount,
            workspacePath: workingRepoPath,
            enableTestRunner: this.config.enableTestRunner,
            enableErrorInterpreter: this.config.enableErrorInterpreter,
            testCommand: this.config.testCommand,
          },
          ctx,
        );
        lastErrors = verifyRes.data.tscErrors;
        iterTokens += verifyRes.data.interpreterTokensUsed ?? 0;

        if (verifyRes.data.verified) {
          success = true;
          iterations.push({
            iteration: iterationCount,
            tscErrors: [],
            patchGuardResult: execOutcome.postGuard,
            applyResult: execOutcome.applyResult,
            testResult: verifyRes.data.testResult,
            rolledBack: false,
            tokensUsed: iterTokens,
            durationMs: Date.now() - iterStart,
          });
          break;
        }

        // ۴) Rollback در صورت شکست + مصرف بازخوردِ تولیدشده در VerificationAgent
        const rolledBack = patchExec.rollbackIfEnabled(
          execOutcome.snapshot,
          Boolean(this.config.rollbackFailedIterations),
        );

        if (verifyRes.data.interpretedFeedback) {
          feedback = { interpreted: verifyRes.data.interpretedFeedback };
        } else if (verifyRes.data.rawErrorSummary) {
          feedback = { rawErrorSummary: verifyRes.data.rawErrorSummary };
        } else {
          feedback = {
            rawErrorSummary: lastErrors
              .slice(0, 20)
              .map(
                (e) =>
                  `${e.file_path}:${e.line} [${e.error_code}] ${e.message_text}`,
              )
              .join("\n"),
          };
        }

        iterations.push({
          iteration: iterationCount,
          tscErrors: lastErrors,
          patchGuardResult: execOutcome.postGuard,
          applyResult: execOutcome.applyResult,
          testResult: verifyRes.data.testResult,
          rolledBack,
          tokensUsed: iterTokens,
          durationMs: Date.now() - iterStart,
        });
      }

      const reason = success
        ? "Success: All errors resolved"
        : stopReason
          ? `Failed (${stopReason}): ${iterationCount} iterations, ${lastErrors.length} errors remain`
          : `Failed: ${iterationCount} iterations, ${lastErrors.length} errors remain`;

      state.status = success
        ? "resolved"
        : state.status === "budget_exceeded"
          ? "budget_exceeded"
          : "failed";

      return this.buildResult(
        state,
        success,
        iterations,
        bcRecords,
        affectedLocations,
        baseline.beforeErrors,
        baseline.afterErrors,
        workingRepoPath,
        isolation,
        reason,
      );
    } finally {
      isolation.cleanup();
    }
  }

  private buildResult(
    state: SharedState,
    success: boolean,
    iterations: IterationResult[],
    bcRecords: BCRecord[],
    affectedLocations: Map<string, CodeLocation[]>,
    baselineBeforeErrors: TscError[],
    baselineErrors: TscError[],
    effectiveRepoPath: string,
    isolation: IsolationContext,
    reason: string,
  ): PipelineResult {
    const totalDurationMs = Date.now() - this.startTime;
    state.finishedAt = new Date().toISOString();
    state.reason = reason;
    this.artifacts.writeJson("state.json", state);

    this.logger.info("finish", reason, iterations.length, {
      success,
      totalTokensUsed: state.usage.totalTokens,
      totalDurationMs,
    });

    return {
      success,
      iterations,
      bcRecords,
      affectedLocations,
      baselineBeforeErrors,
      baselineErrors,
      totalTokensUsed: state.usage.totalTokens,
      totalDurationMs,
      totalIterations: iterations.length,
      effectiveRepoPath,
      isolationModeUsed: isolation.modeUsed,
      branchName: isolation.branchName,
      artifactsPath: this.runArtifactsDir,
      reason,
    };
  }
}
