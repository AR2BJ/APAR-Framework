import {
  ApplyResult,
  PatchApplier,
  SearchReplaceEdit,
} from "../components/PatchApplier";
import { BCRecord, RecordValidator } from "../components/RecordValidator";
import { CodeLocation, SymbolTracker } from "../components/SymbolTracker";
import { GuardResult, PatchGuard } from "../components/PatchGuard";
import {
  PatchAgent,
  PatchFeedbackInput,
  PatchResult,
} from "../components/PatchAgent";
import { TestRunResult, TestRunner } from "../components/TestRunner";
import { TscError, TypeValidator } from "../components/TypeValidator";

import { ChangeClassifier } from "../components/ChangeClassifier";
import { DiffRunner } from "../components/DiffRunner";
import { ErrorInterpreter } from "../components/ErrorInterpreter";
import { LLMProvider } from "../llm/LLMProvider";
import { MockLLMProvider } from "../llm/MockLLMProvider";
import { TypeRegenerator } from "../components/TypeRegenerator";

export interface OrchestratorConfig {
  repoPath: string;
  oldSpecPath: string;
  newSpecPath: string;
  generatedTypesPath: string;
  maxIterations: number;
  maxTokens: number;
  maxTimeMs: number;
  llmProvider?: LLMProvider;
  enableChangeClassifier?: boolean;
  enableErrorInterpreter?: boolean;
  enableTestRunner?: boolean;
  testCommand?: string;
}

export interface IterationResult {
  iteration: number;
  tscErrors: TscError[];
  patchGuardResult?: GuardResult;
  applyResult?: ApplyResult;
  testResult?: TestRunResult;
  tokensUsed: number;
  durationMs: number;
}

export interface PipelineResult {
  success: boolean;
  iterations: IterationResult[];
  bcRecords: BCRecord[];
  affectedLocations: Map<string, CodeLocation[]>;
  baselineErrors: TscError[];
  totalTokensUsed: number;
  totalDurationMs: number;
  totalIterations: number;
  reason: string;
}

type PatchResultWithEdits = PatchResult & {
  edits?: SearchReplaceEdit[];
};

export class Orchestrator {
  private readonly config: OrchestratorConfig;
  private readonly llm: LLMProvider;
  private startTime = 0;
  private usedTokens = 0;

  constructor(config: OrchestratorConfig) {
    this.config = config;
    this.llm = config.llmProvider ?? new MockLLMProvider();
  }

  private addUsage(usage?: { total_tokens?: number }): number {
    const tokens = usage?.total_tokens ?? 0;
    this.usedTokens += tokens;
    return tokens;
  }

  public async run(): Promise<PipelineResult> {
    this.startTime = Date.now();
    this.usedTokens = 0;
    const iterations: IterationResult[] = [];

    console.log(
      `[Orchestrator] Starting pipeline for: ${this.config.repoPath}`,
    );

    // گام ۰: بازتولید تایپ‌ها از spec جدید
    const regenerator = new TypeRegenerator(
      this.config.repoPath,
      this.config.newSpecPath,
      this.config.generatedTypesPath,
    );
    const typeValidator = new TypeValidator(this.config.repoPath);

    const baselineBefore = typeValidator.validate();
    if (baselineBefore.errors.length > 0) {
      console.warn(
        `[Orchestrator] Warning: baseline before regen already has ${baselineBefore.errors.length} tsc error(s).`,
      );
    }

    try {
      regenerator.generateTypes();
    } catch (err: any) {
      return this.buildFailureResult(
        iterations,
        [],
        new Map(),
        baselineBefore.errors,
        `TypeRegenerator failed: ${err?.message ?? err}`,
      );
    }

    const baselineAfter = typeValidator.validate();
    if (baselineAfter.errors.length === 0) {
      return this.buildFailureResult(
        iterations,
        [],
        new Map(),
        baselineAfter.errors,
        "TypeRegenerator did not introduce any errors (no scenario)",
      );
    }

    // گام ۱: تحلیل مشخصات و اعتبارسنجی رکوردها
    const diffRunner = new DiffRunner(
      this.config.oldSpecPath,
      this.config.newSpecPath,
    );
    const { changes } = diffRunner.run();

    const recordValidator = new RecordValidator();
    let bcRecords = recordValidator.process(changes);

    if (this.config.enableChangeClassifier && changes.length > 0) {
      const classifier = new ChangeClassifier(this.llm);
      const classified = await classifier.classify(changes);
      const validated = recordValidator.validateRecords(classified);
      if (validated.length > 0) {
        bcRecords = validated;
      }
    }

    // گام ۲: مکان‌یابی
    const symbolTracker = new SymbolTracker(this.config.repoPath);
    const affectedLocations = symbolTracker.locateFromBCRecords(bcRecords);

    // گام ۳ و ۴: حلقه ترمیم، محافظت، اعمال، کامپایل و رگرسیون
    const patchAgent = new PatchAgent(this.llm);
    const patchGuard = new PatchGuard();
    const patchApplier = new PatchApplier(this.config.repoPath);
    const errorInterpreter = new ErrorInterpreter(this.llm);
    const testRunner = this.config.enableTestRunner
      ? new TestRunner(this.config.repoPath, {
          command: this.config.testCommand,
        })
      : undefined;

    let feedback: PatchFeedbackInput | undefined;
    let lastErrors: TscError[] = baselineAfter.errors;
    let iterationCount = 0;
    let success = false;

    while (iterationCount < this.config.maxIterations) {
      iterationCount++;
      const iterationStart = Date.now();
      let iterationTokens = 0;

      if (Date.now() - this.startTime > this.config.maxTimeMs) {
        console.log("⏰ Time budget exceeded.");
        break;
      }
      if (this.usedTokens >= this.config.maxTokens) {
        console.log(
          `💸 Token budget exceeded (${this.usedTokens}/${this.config.maxTokens}).`,
        );
        break;
      }

      const tscBefore = typeValidator.validate();
      lastErrors = tscBefore.errors;
      if (tscBefore.success) {
        const testResult = testRunner?.run();
        if (!testResult || testResult.success) {
          success = true;
          iterations.push({
            iteration: iterationCount,
            tscErrors: [],
            testResult,
            tokensUsed: 0,
            durationMs: Date.now() - iterationStart,
          });
          break;
        }
        feedback = {
          rawErrorSummary: `Regression tests failed (exitCode=${testResult.exitCode}):\n${testResult.output.slice(0, 1500)}`,
        };
        iterations.push({
          iteration: iterationCount,
          tscErrors: [],
          testResult,
          tokensUsed: 0,
          durationMs: Date.now() - iterationStart,
        });
        continue;
      }

      const patchResult = (await patchAgent.generatePatch(
        bcRecords,
        affectedLocations,
        feedback,
      )) as PatchResultWithEdits;
      iterationTokens += this.addUsage(patchResult.usage);

      // بررسی اولیهٔ Guard روی پچ پیشنهادی قبل از اعمال
      const preGuard = patchGuard.checkPatch(patchResult.patch);
      if (!preGuard.isValid) {
        feedback = { guardViolations: preGuard.violations };
        iterations.push({
          iteration: iterationCount,
          tscErrors: tscBefore.errors,
          patchGuardResult: preGuard,
          tokensUsed: iterationTokens,
          durationMs: Date.now() - iterationStart,
        });
        continue;
      }

      // اعمال پچ از طریق PatchApplier
      let applyResult: ApplyResult;
      const edits = this.extractEdits(patchResult, affectedLocations);

      if (edits.length > 0) {
        applyResult = patchApplier.applyEdits(edits);
      } else {
        const check = patchApplier.checkUnifiedDiff(patchResult.patch);
        applyResult = {
          applied: false,
          touchedFiles: [],
          unifiedDiff: patchResult.patch,
          errors: [
            check.ok
              ? "Unified diff passed dry-run check, but structured edits are required for atomic PatchApplier application."
              : `Patch application failed: ${check.error}`,
          ],
        };
      }

      if (!applyResult.applied) {
        feedback = {
          rawErrorSummary: `Patch apply failed:\n${applyResult.errors.join("\n")}`,
        };
        iterations.push({
          iteration: iterationCount,
          tscErrors: tscBefore.errors,
          patchGuardResult: preGuard,
          applyResult,
          tokensUsed: iterationTokens,
          durationMs: Date.now() - iterationStart,
        });
        continue;
      }

      // بررسی نهایی Guard روی diff واقعیِ تولیدشده توسط PatchApplier
      const postGuard = patchGuard.checkPatch(applyResult.unifiedDiff);
      if (!postGuard.isValid) {
        feedback = { guardViolations: postGuard.violations };
        iterations.push({
          iteration: iterationCount,
          tscErrors: tscBefore.errors,
          patchGuardResult: postGuard,
          applyResult,
          tokensUsed: iterationTokens,
          durationMs: Date.now() - iterationStart,
        });
        continue;
      }

      // اعتبارسنجی مجدد تایپ‌ها پس از اعمال پچ
      const tscAfter = typeValidator.validate();
      lastErrors = tscAfter.errors;

      if (tscAfter.success) {
        const testResult = testRunner?.run();
        if (!testResult || testResult.success) {
          success = true;
          iterations.push({
            iteration: iterationCount,
            tscErrors: [],
            patchGuardResult: postGuard,
            applyResult,
            testResult,
            tokensUsed: iterationTokens,
            durationMs: Date.now() - iterationStart,
          });
          break;
        }

        feedback = {
          rawErrorSummary: `Regression tests failed (exitCode=${testResult.exitCode}):\n${testResult.output.slice(0, 1500)}`,
        };
        iterations.push({
          iteration: iterationCount,
          tscErrors: [],
          patchGuardResult: postGuard,
          applyResult,
          testResult,
          tokensUsed: iterationTokens,
          durationMs: Date.now() - iterationStart,
        });
        continue;
      }

      if (this.config.enableErrorInterpreter !== false) {
        const interpreted = await errorInterpreter.interpret(
          tscAfter.errors,
          bcRecords,
        );
        iterationTokens += this.addUsage(interpreted.usage);
        feedback = { interpreted };
      } else {
        feedback = {
          rawErrorSummary: tscAfter.errors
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
        tscErrors: tscAfter.errors,
        patchGuardResult: postGuard,
        applyResult,
        tokensUsed: iterationTokens,
        durationMs: Date.now() - iterationStart,
      });
    }

    const totalDurationMs = Date.now() - this.startTime;
    const reason = success
      ? "Success: All errors resolved"
      : `Failed: ${iterationCount} iterations, ${lastErrors.length} errors remain`;

    return {
      success,
      iterations,
      bcRecords,
      affectedLocations,
      baselineErrors: baselineAfter.errors,
      totalTokensUsed: this.usedTokens,
      totalDurationMs,
      totalIterations: iterationCount,
      reason,
    };
  }

  private extractEdits(
    patchResult: PatchResultWithEdits,
    affectedLocations: Map<string, CodeLocation[]>,
  ): SearchReplaceEdit[] {
    if (Array.isArray(patchResult.edits) && patchResult.edits.length > 0) {
      return patchResult.edits;
    }

    // استخراج حداقلی search/replace از unified diff در صورت نبود edits ساختاریافته
    const edits: SearchReplaceEdit[] = [];
    const lines = patchResult.patch.split(/\r?\n/);
    let currentFile: string | null = null;
    let searchLines: string[] = [];
    let replaceLines: string[] = [];

    const flush = () => {
      if (currentFile && searchLines.length > 0) {
        const candidateSearch = searchLines.join("\n");
        const candidateReplace = replaceLines.join("\n");
        const hasLocation = Array.from(affectedLocations.values())
          .flat()
          .some((loc) => loc.file === currentFile);

        if (hasLocation || candidateSearch.trim().length > 0) {
          edits.push({
            file: currentFile,
            search: candidateSearch,
            replace: candidateReplace,
          });
        }
      }
      searchLines = [];
      replaceLines = [];
    };

    for (const line of lines) {
      if (line.startsWith("+++ ")) {
        flush();
        const target = line.slice(4).trim().replace(/^b\//, "");
        currentFile = target && target !== "/dev/null" ? target : null;
      } else if (
        line.startsWith("--- ") ||
        line.startsWith("@@ ") ||
        line.startsWith("diff --git ")
      ) {
        continue;
      } else if (line.startsWith("-")) {
        searchLines.push(line.slice(1));
      } else if (line.startsWith("+")) {
        replaceLines.push(line.slice(1));
      } else if (
        line.startsWith(" ") &&
        (searchLines.length > 0 || replaceLines.length > 0)
      ) {
        // خط زمینه‌ای بین تغییرات را فعلاً flush می‌کنیم تا بلوک‌ها جدا بمانند
        flush();
      }
    }
    flush();

    return edits;
  }

  private buildFailureResult(
    iterations: IterationResult[],
    bcRecords: BCRecord[],
    affectedLocations: Map<string, CodeLocation[]>,
    baselineErrors: TscError[],
    reason: string,
  ): PipelineResult {
    return {
      success: false,
      iterations,
      bcRecords,
      affectedLocations,
      baselineErrors,
      totalTokensUsed: this.usedTokens,
      totalDurationMs: Date.now() - this.startTime,
      totalIterations: iterations.length,
      reason,
    };
  }
}
