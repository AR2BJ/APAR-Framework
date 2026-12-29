import type {
  ApplyResult,
  SearchReplaceEdit,
} from "../components/PatchApplier.js";
import type { CodeLocation, CodeSlice } from "../components/SymbolTracker.js";

import type { BCRecord } from "../components/RecordValidator.js";
import type { GuardResult } from "../components/PatchGuard.js";
import type { InterpretedFeedback } from "../components/ErrorInterpreter.js";
import type { TestRunResult } from "../components/TestRunner.js";
import type { TscError } from "../components/TypeValidator.js";

export type PipelineStatus =
  | "running"
  | "resolved"
  | "failed"
  | "invalid_scenario"
  | "infra_error"
  | "budget_exceeded";

export interface UsageStats {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  llmCalls: number;
}

export interface ScenarioMetadata {
  id: string;
  repoPath: string;
  oldSpecPath: string;
  newSpecPath: string;
  generatedTypesPath: string;
  baseCommit?: string;
  split?: "dev" | "test";
  synthetic?: boolean;
}

export interface BaselineSnapshot {
  beforeErrors: TscError[];
  afterErrors: TscError[];
  valid: boolean;
  reason?: string;
}

export interface IterationRecord {
  iteration: number;
  tscBeforeErrors: TscError[];
  tscAfterErrors?: TscError[];
  edits?: SearchReplaceEdit[];
  patchDiff?: string;
  preGuard?: GuardResult;
  postGuard?: GuardResult;
  applyResult?: ApplyResult;
  testResult?: TestRunResult;
  interpretedFeedback?: InterpretedFeedback;
  rawFeedback?: string;
  rolledBack?: boolean;
  modelUsed?: string;
  durationMs: number;
  usage: UsageStats;
}

export interface SharedState {
  runId: string;
  scenario: ScenarioMetadata;
  status: PipelineStatus;
  baseline: BaselineSnapshot;
  bcRecords: BCRecord[];
  locations: Record<string, CodeLocation[]>;
  slices: CodeSlice[];
  iterations: IterationRecord[];
  usage: UsageStats;
  activeModel?: string;
  modelsByStage?: Record<string, string>;
  startedAt: string;
  finishedAt?: string;
  reason?: string;
}

export function createEmptyUsage(): UsageStats {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    llmCalls: 0,
  };
}

export function createInitialState(
  runId: string,
  scenario: ScenarioMetadata,
): SharedState {
  return {
    runId,
    scenario,
    status: "running",
    baseline: {
      beforeErrors: [],
      afterErrors: [],
      valid: false,
    },
    bcRecords: [],
    locations: {},
    slices: [],
    iterations: [],
    usage: createEmptyUsage(),
    startedAt: new Date().toISOString(),
  };
}
