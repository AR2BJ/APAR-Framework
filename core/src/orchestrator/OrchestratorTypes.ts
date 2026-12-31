import type {
  ApplyResult,
  SearchReplaceEdit,
} from "@/components/PatchApplier.js";

import type { BCRecord } from "@/components/RecordValidator.js";
import type { CodeLocation } from "@/components/SymbolTracker.js";
import type { GuardResult } from "@/components/PatchGuard.js";
import type { InterpretedFeedback } from "@/components/ErrorInterpreter.js";
import type { LLMProvider } from "@/llm/LLMProvider.js";
import type { PatchFeedbackInput } from "@/components/PatchAgentComponent.js";
import type { TestRunResult } from "@/components/TestRunner.js";
import type { TscError } from "@/components/TypeValidator.js";

export type {
  ApplyResult,
  BCRecord,
  CodeLocation,
  GuardResult,
  InterpretedFeedback,
  PatchFeedbackInput,
  SearchReplaceEdit,
  TestRunResult,
  TscError,
};

export type ExecutionIsolationMode =
  | "none"
  | "temp-copy"
  | "git-worktree"
  | "git-branch"
  | "persistent-copy";

export type PipelineStage =
  | "spec-analysis"
  | "localization"
  | "patch"
  | "verification";

export type ModelsByStage = Partial<Record<PipelineStage, string>>;

export type ExecutionMode = "llm" | "heuristic" | "deterministic";

export interface OrchestratorConfig {
  repoPath: string;
  oldSpecPath: string;
  newSpecPath: string;
  generatedTypesPath: string;
  maxIterations: number;
  maxTokens: number;
  maxTimeMs: number;
  llmProvider?: LLMProvider;
  /** مدل واحد کنترل برای آزمایش‌های اصلی */
  model?: string;
  /** مدل اختیاری به ازای هر مرحله برای آزمایش‌های ترکیبی */
  modelsByStage?: ModelsByStage;
  enableChangeClassifier?: boolean;
  enableErrorInterpreter?: boolean;
  enableTestRunner?: boolean;
  testCommand?: string;
  executionIsolation?: ExecutionIsolationMode;
  preserveWorkspace?: boolean;
  artifactsDir?: string;
  runId?: string;
  strictBaseline?: boolean;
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
  branchName?: string;
  artifactsPath?: string;
  reason: string;
}
