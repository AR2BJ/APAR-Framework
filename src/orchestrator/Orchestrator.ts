import * as fs from "fs";
import * as os from "os";
import * as path from "path";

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
import { execFileSync } from "child_process";

export type ExecutionIsolationMode = "none" | "temp-copy" | "git-worktree";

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
  /** ایزوله‌سازی اجرای پایپلاین در سطح مخزن (پیش‌فرض: none) */
  executionIsolation?: ExecutionIsolationMode;
  /** اگر true باشد، وجود خطای tsc قبل از بازتولید تایپ‌ها باعث شکست فوری می‌شود */
  strictBaseline?: boolean;
  /** اگر true باشد، در صورت شکست tsc یا تست پس از اعمال پچ، فایل‌های تغییریافته به snapshot قبل از تکرار برمی‌گردند */
  rollbackFailedIterations?: boolean;
}

export interface IterationResult {
  iteration: number;
  tscErrors: TscError[];
  patchGuardResult?: GuardResult;
  applyResult?: ApplyResult;
  testResult?: TestRunResult;
  rolledBack?: boolean;
  tokensUsed: number;
  durationMs: number;
}

export interface PipelineResult {
  success: boolean;
  iterations: IterationResult[];
  bcRecords: BCRecord[];
  affectedLocations: Map<string, CodeLocation[]>;
  baselineBeforeErrors: TscError[];
  baselineErrors: TscError[];
  totalTokensUsed: number;
  totalDurationMs: number;
  totalIterations: number;
  effectiveRepoPath: string;
  isolationModeUsed: ExecutionIsolationMode;
  reason: string;
}

type PatchResultWithEdits = PatchResult & {
  edits?: SearchReplaceEdit[];
};

type TestRunResultWithSkip = TestRunResult & {
  skipped?: boolean;
};

interface FileSnapshotEntry {
  exists: boolean;
  content?: Buffer;
}

interface IsolationContext {
  workingRepoPath: string;
  modeUsed: ExecutionIsolationMode;
  cleanup: () => void;
}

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

  private getErrorMessage(err: unknown): string {
    if (err instanceof Error) return err.message;
    return String(err);
  }

  private copyDirRecursive(src: string, dest: string): void {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        this.copyDirRecursive(srcPath, destPath);
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }

  private createIsolationContext(sourceRepoPath: string): IsolationContext {
    const requestedMode: ExecutionIsolationMode =
      this.config.executionIsolation ?? "none";
    const resolvedSource = path.resolve(sourceRepoPath);

    if (requestedMode === "none") {
      return {
        workingRepoPath: resolvedSource,
        modeUsed: "none",
        cleanup: () => {},
      };
    }

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apar-iso-"));
    const targetDir = path.join(tempRoot, "repo");

    if (requestedMode === "git-worktree") {
      const gitDir = path.join(resolvedSource, ".git");
      if (fs.existsSync(gitDir)) {
        try {
          execFileSync(
            "git",
            ["worktree", "add", "--detach", targetDir, "HEAD"],
            { cwd: resolvedSource, stdio: "pipe" },
          );
          return {
            workingRepoPath: targetDir,
            modeUsed: "git-worktree",
            cleanup: () => {
              try {
                execFileSync(
                  "git",
                  ["worktree", "remove", "--force", targetDir],
                  { cwd: resolvedSource, stdio: "pipe" },
                );
              } catch {
                // در صورت شکست حذف worktree، پوشه موقت را پاک می‌کنیم
              }
              fs.rmSync(tempRoot, { recursive: true, force: true });
            },
          };
        } catch (err) {
          console.warn(
            `[Orchestrator] git-worktree fallback to temp-copy: ${this.getErrorMessage(err)}`,
          );
        }
      }
    }

    this.copyDirRecursive(resolvedSource, targetDir);
    return {
      workingRepoPath: targetDir,
      modeUsed: "temp-copy",
      cleanup: () => fs.rmSync(tempRoot, { recursive: true, force: true }),
    };
  }

  private resolveRepoFile(
    repoRootPath: string,
    relativeOrAbsPath: string,
  ): string | null {
    const repoRoot = path.resolve(repoRootPath);
    const candidate = path.isAbsolute(relativeOrAbsPath)
      ? path.resolve(relativeOrAbsPath)
      : path.resolve(repoRoot, relativeOrAbsPath);

    const relative = path.relative(repoRoot, candidate);
    if (
      relative === "" ||
      relative.startsWith("..") ||
      path.isAbsolute(relative)
    ) {
      return null;
    }
    return candidate;
  }

  private captureSnapshot(
    repoRootPath: string,
    edits: SearchReplaceEdit[],
    touchedFiles: string[] = [],
  ): Map<string, FileSnapshotEntry> {
    const snapshot = new Map<string, FileSnapshotEntry>();
    const targets = new Set<string>([
      ...edits.map((e) => e.file),
      ...touchedFiles,
    ]);

    for (const rel of targets) {
      const fullPath = this.resolveRepoFile(repoRootPath, rel);
      if (!fullPath || snapshot.has(fullPath)) continue;

      if (fs.existsSync(fullPath)) {
        snapshot.set(fullPath, {
          exists: true,
          content: fs.readFileSync(fullPath),
        });
      } else {
        snapshot.set(fullPath, { exists: false });
      }
    }

    return snapshot;
  }

  private restoreSnapshot(snapshot: Map<string, FileSnapshotEntry>): boolean {
    let allRestored = true;
    for (const [fullPath, entry] of snapshot.entries()) {
      try {
        if (entry.exists && entry.content !== undefined) {
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, entry.content);
        } else if (!entry.exists && fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
        }
      } catch (err) {
        allRestored = false;
        console.warn(
          `[Orchestrator] Rollback failed for ${fullPath}: ${this.getErrorMessage(err)}`,
        );
      }
    }
    return allRestored;
  }

  private isTestRunPassing(
    testResult: TestRunResultWithSkip | undefined,
  ): boolean {
    if (!this.config.enableTestRunner) {
      return true;
    }
    if (!testResult) {
      return false;
    }
    return Boolean(testResult.success) && !testResult.skipped;
  }

  private buildTestFailureFeedback(
    testResult: TestRunResultWithSkip | undefined,
  ): PatchFeedbackInput {
    if (!testResult) {
      return {
        rawErrorSummary: "Regression tests did not produce a valid result.",
      };
    }
    const statusLabel = testResult.skipped
      ? "skipped (not verified)"
      : `failed (exitCode=${testResult.exitCode})`;
    return {
      rawErrorSummary: `Regression tests ${statusLabel}:\n${(testResult.output ?? "").slice(0, 1500)}`,
    };
  }

  private hasExceededBudget(): { exceeded: boolean; reason?: string } {
    if (Date.now() - this.startTime > this.config.maxTimeMs) {
      return { exceeded: true, reason: "Time budget exceeded" };
    }
    if (this.usedTokens >= this.config.maxTokens) {
      return {
        exceeded: true,
        reason: `Token budget exceeded (${this.usedTokens}/${this.config.maxTokens})`,
      };
    }
    return { exceeded: false };
  }

  public async run(): Promise<PipelineResult> {
    this.startTime = Date.now();
    this.usedTokens = 0;
    const iterations: IterationResult[] = [];

    const isolation = this.createIsolationContext(this.config.repoPath);
    const workingRepoPath = isolation.workingRepoPath;

    console.log(
      `[Orchestrator] Starting pipeline for: ${workingRepoPath} (isolation=${isolation.modeUsed})`,
    );

    try {
      // گام ۰: بازتولید تایپ‌ها از spec جدید
      const regenerator = new TypeRegenerator(
        workingRepoPath,
        this.config.newSpecPath,
        this.config.generatedTypesPath,
      );
      const typeValidator = new TypeValidator(workingRepoPath);

      const baselineBefore = typeValidator.validate();
      if (baselineBefore.errors.length > 0) {
        console.warn(
          `[Orchestrator] Warning: baseline before regen already has ${baselineBefore.errors.length} tsc error(s).`,
        );
        if (this.config.strictBaseline) {
          return this.buildFailureResult(
            iterations,
            [],
            new Map(),
            baselineBefore.errors,
            [],
            workingRepoPath,
            isolation.modeUsed,
            `Invalid baseline: ${baselineBefore.errors.length} pre-existing tsc error(s) before regeneration`,
          );
        }
      }

      try {
        regenerator.generateTypes();
      } catch (err: unknown) {
        return this.buildFailureResult(
          iterations,
          [],
          new Map(),
          baselineBefore.errors,
          [],
          workingRepoPath,
          isolation.modeUsed,
          `TypeRegenerator failed: ${this.getErrorMessage(err)}`,
        );
      }

      const baselineAfter = typeValidator.validate();
      if (baselineAfter.errors.length === 0) {
        return this.buildFailureResult(
          iterations,
          [],
          new Map(),
          baselineBefore.errors,
          baselineAfter.errors,
          workingRepoPath,
          isolation.modeUsed,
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
        const budgetCheck = this.hasExceededBudget();
        if (!budgetCheck.exceeded) {
          const classifier = new ChangeClassifier(this.llm);
          const { records: classified, usage } =
            await classifier.classifyWithUsage(changes);
          this.addUsage(usage);
          const validated = recordValidator.validateRecords(classified);
          if (validated.length > 0) {
            bcRecords = validated;
          }
        }
      }

      // گام ۲: مکان‌یابی
      const symbolTracker = new SymbolTracker(workingRepoPath);
      const affectedLocations = symbolTracker.locateFromBCRecords(bcRecords);

      // گام ۳ و ۴: حلقه ترمیم، محافظت، اعمال، کامپایل و رگرسیون
      const patchAgent = new PatchAgent(this.llm);
      const patchGuard = new PatchGuard();
      const patchApplier = new PatchApplier(workingRepoPath);
      const errorInterpreter = new ErrorInterpreter(this.llm);
      const testRunner = this.config.enableTestRunner
        ? new TestRunner(workingRepoPath, {
            command: this.config.testCommand,
          })
        : undefined;

      let feedback: PatchFeedbackInput | undefined;
      let lastErrors: TscError[] = baselineAfter.errors;
      let iterationCount = 0;
      let success = false;
      let stopReason: string | undefined;

      while (iterationCount < this.config.maxIterations) {
        const budgetBefore = this.hasExceededBudget();
        if (budgetBefore.exceeded) {
          console.log(`⛔ ${budgetBefore.reason}.`);
          stopReason = budgetBefore.reason;
          break;
        }

        iterationCount++;
        const iterationStart = Date.now();
        let iterationTokens = 0;

        const tscBefore = typeValidator.validate();
        lastErrors = tscBefore.errors;
        if (tscBefore.success) {
          const testResult = testRunner?.run() as
            | TestRunResultWithSkip
            | undefined;
          if (this.isTestRunPassing(testResult)) {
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
          feedback = this.buildTestFailureFeedback(testResult);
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
        const preGuard = patchGuard.checkPatch(patchResult.patch ?? "");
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

        // اعمال پچ از طریق PatchApplier همراه با snapshot برای rollback ایمن
        let applyResult: ApplyResult;
        let edits = this.extractEdits(patchResult, affectedLocations);
        const snapshot = this.captureSnapshot(workingRepoPath, edits);

        if (edits.length > 0) {
          applyResult = patchApplier.applyEdits(edits);
        } else {
          const check = patchApplier.checkUnifiedDiff(patchResult.patch ?? "");
          applyResult = {
            applied: false,
            touchedFiles: [],
            unifiedDiff: patchResult.patch ?? "",
            errors: [
              check.ok
                ? "Unified diff passed dry-run check, but structured edits are required for atomic PatchApplier application."
                : `Patch application failed: ${check.error}`,
            ],
          };
        }

        // Fallback عمومی مبتنی بر BC Records و affectedLocations وقتی edits اولیه اعمال نشد
        if (!applyResult.applied) {
          const fallbackEdits = this.buildFallbackEditsFromRecords(
            workingRepoPath,
            bcRecords,
            affectedLocations,
            tscBefore.errors,
          );
          if (fallbackEdits.length > 0) {
            const fallbackSnapshot = this.captureSnapshot(
              workingRepoPath,
              fallbackEdits,
            );
            const fallbackResult = patchApplier.applyEdits(fallbackEdits);
            if (fallbackResult.applied) {
              edits = fallbackEdits;
              applyResult = fallbackResult;
              for (const [k, v] of fallbackSnapshot.entries()) {
                if (!snapshot.has(k)) snapshot.set(k, v);
              }
            }
          }
        }

        if (!applyResult.applied) {
          const fullSnapshot = this.captureSnapshot(
            workingRepoPath,
            edits,
            applyResult.touchedFiles,
          );
          const rolledBack = this.restoreSnapshot(fullSnapshot);
          feedback = {
            rawErrorSummary: `Patch apply failed:\n${applyResult.errors.join("\n")}`,
          };
          iterations.push({
            iteration: iterationCount,
            tscErrors: tscBefore.errors,
            patchGuardResult: preGuard,
            applyResult,
            rolledBack,
            tokensUsed: iterationTokens,
            durationMs: Date.now() - iterationStart,
          });
          continue;
        }

        // بررسی نهایی Guard روی diff واقعیِ تولیدشده توسط PatchApplier + rollback در صورت رد شدن
        const postGuard = patchGuard.checkPatch(applyResult.unifiedDiff);
        if (!postGuard.isValid) {
          const fullSnapshot = this.captureSnapshot(
            workingRepoPath,
            edits,
            applyResult.touchedFiles,
          );
          const rolledBack =
            this.restoreSnapshot(fullSnapshot) &&
            this.restoreSnapshot(snapshot);
          feedback = { guardViolations: postGuard.violations };
          iterations.push({
            iteration: iterationCount,
            tscErrors: tscBefore.errors,
            patchGuardResult: postGuard,
            applyResult,
            rolledBack,
            tokensUsed: iterationTokens,
            durationMs: Date.now() - iterationStart,
          });
          continue;
        }

        // اعتبارسنجی مجدد تایپ‌ها پس از اعمال پچ
        const tscAfter = typeValidator.validate();
        lastErrors = tscAfter.errors;

        if (tscAfter.success) {
          const testResult = testRunner?.run() as
            | TestRunResultWithSkip
            | undefined;
          if (this.isTestRunPassing(testResult)) {
            success = true;
            iterations.push({
              iteration: iterationCount,
              tscErrors: [],
              patchGuardResult: postGuard,
              applyResult,
              testResult,
              rolledBack: false,
              tokensUsed: iterationTokens,
              durationMs: Date.now() - iterationStart,
            });
            break;
          }

          let rolledBack = false;
          if (this.config.rollbackFailedIterations) {
            const fullSnapshot = this.captureSnapshot(
              workingRepoPath,
              edits,
              applyResult.touchedFiles,
            );
            rolledBack =
              this.restoreSnapshot(fullSnapshot) &&
              this.restoreSnapshot(snapshot);
          }

          feedback = this.buildTestFailureFeedback(testResult);
          iterations.push({
            iteration: iterationCount,
            tscErrors: [],
            patchGuardResult: postGuard,
            applyResult,
            testResult,
            rolledBack,
            tokensUsed: iterationTokens,
            durationMs: Date.now() - iterationStart,
          });
          continue;
        }

        let rolledBack = false;
        if (this.config.rollbackFailedIterations) {
          const fullSnapshot = this.captureSnapshot(
            workingRepoPath,
            edits,
            applyResult.touchedFiles,
          );
          rolledBack =
            this.restoreSnapshot(fullSnapshot) &&
            this.restoreSnapshot(snapshot);
        }

        const budgetAfter = this.hasExceededBudget();
        if (
          this.config.enableErrorInterpreter !== false &&
          !budgetAfter.exceeded
        ) {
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
          rolledBack,
          tokensUsed: iterationTokens,
          durationMs: Date.now() - iterationStart,
        });
      }

      const totalDurationMs = Date.now() - this.startTime;
      const reason = success
        ? "Success: All errors resolved"
        : stopReason
          ? `Failed (${stopReason}): ${iterationCount} iterations, ${lastErrors.length} errors remain`
          : `Failed: ${iterationCount} iterations, ${lastErrors.length} errors remain`;

      return {
        success,
        iterations,
        bcRecords,
        affectedLocations,
        baselineBeforeErrors: baselineBefore.errors,
        baselineErrors: baselineAfter.errors,
        totalTokensUsed: this.usedTokens,
        totalDurationMs,
        totalIterations: iterationCount,
        effectiveRepoPath: workingRepoPath,
        isolationModeUsed: isolation.modeUsed,
        reason,
      };
    } finally {
      isolation.cleanup();
    }
  }

  private buildFallbackEditsFromRecords(
    workingRepoPath: string,
    bcRecords: BCRecord[],
    affectedLocations: Map<string, CodeLocation[]>,
    tscErrors: TscError[],
  ): SearchReplaceEdit[] {
    const edits: SearchReplaceEdit[] = [];
    const seen = new Set<string>();

    const errorFiles = new Set(
      tscErrors.map((e) => this.normalizeRelativePath(e.file_path)),
    );

    for (const record of bcRecords) {
      if (record.type !== "PROPERTY_RENAMED" || !record.old || !record.new) {
        continue;
      }

      const locs = affectedLocations.get(record.id) ?? [];
      const candidateFiles = new Set<string>([
        ...locs.map((l) => this.normalizeRelativePath(l.file)),
        ...Array.from(errorFiles),
      ]);

      for (const relFile of candidateFiles) {
        const fullPath = this.resolveRepoFile(workingRepoPath, relFile);
        if (!fullPath || !fs.existsSync(fullPath)) continue;

        const key = `${relFile}:${record.old}=>${record.new}`;
        if (seen.has(key)) continue;
        seen.add(key);

        edits.push({
          file: relFile,
          search: record.old,
          replace: record.new,
        });
      }
    }

    return edits;
  }

  private normalizeRelativePath(filePath: string): string {
    return filePath.replace(/\\/g, "/").replace(/^\.?\//, "");
  }

  private parseDiffHeaderPath(rawHeader: string): string | null {
    const cleaned = rawHeader.trim().split("\t")[0].trim();
    if (!cleaned || cleaned === "/dev/null") {
      return null;
    }
    return this.normalizeRelativePath(cleaned.replace(/^[ab]\//, ""));
  }

  private extractEdits(
    patchResult: PatchResultWithEdits,
    affectedLocations: Map<string, CodeLocation[]>,
  ): SearchReplaceEdit[] {
    if (Array.isArray(patchResult.edits) && patchResult.edits.length > 0) {
      return patchResult.edits.map((e) => ({
        ...e,
        file: this.normalizeRelativePath(e.file),
      }));
    }

    if (!patchResult.patch) {
      return [];
    }

    const edits: SearchReplaceEdit[] = [];
    const lines = patchResult.patch.split(/\r?\n/);

    let oldFile: string | null = null;
    let newFile: string | null = null;
    let inHunk = false;
    let hasMutation = false;
    let searchLines: string[] = [];
    let replaceLines: string[] = [];

    const knownFiles = new Set(
      Array.from(affectedLocations.values())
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
          const ctx = line.slice(1);
          searchLines.push(ctx);
          replaceLines.push(ctx);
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

  private buildFailureResult(
    iterations: IterationResult[],
    bcRecords: BCRecord[],
    affectedLocations: Map<string, CodeLocation[]>,
    baselineBeforeErrors: TscError[],
    baselineErrors: TscError[],
    effectiveRepoPath: string,
    isolationModeUsed: ExecutionIsolationMode,
    reason: string,
  ): PipelineResult {
    return {
      success: false,
      iterations,
      bcRecords,
      affectedLocations,
      baselineBeforeErrors,
      baselineErrors,
      totalTokensUsed: this.usedTokens,
      totalDurationMs: Date.now() - this.startTime,
      totalIterations: iterations.length,
      effectiveRepoPath,
      isolationModeUsed,
      reason,
    };
  }
}
