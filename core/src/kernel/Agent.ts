import type { ArtifactStore } from "./Artifacts.js";
import type { Budget } from "./Budget.js";
import type { LLMProvider } from "../llm/LLMProvider.js";
import type { Logger } from "./Logger.js";
import type { SharedState } from "./State.js";

export type AgentStage =
  | "spec-analysis"
  | "localization"
  | "patch"
  | "verification";

export type AgentModelsByStage = Partial<Record<AgentStage, string>>;

export interface AgentContext {
  runId: string;
  scenarioId: string;
  workspacePath: string;
  runsDir: string;
  state: SharedState;
  llm: LLMProvider;
  budget: Budget;
  logger: Logger;
  artifacts: ArtifactStore;
  /** مدل فعال برای مرحله‌ی جاری (در صورت تعیین در Orchestrator) */
  activeModel?: string;
  /** نگاشت اختیاری مدل به ازای هر مرحله برای آزمایش‌های ترکیبی */
  modelsByStage?: AgentModelsByStage;
}

export interface AgentExecutionMeta {
  durationMs: number;
  tokensUsed: number;
  warnings?: string[];
}

export interface AgentOutput<TData> {
  ok: boolean;
  data: TData;
  errors?: string[];
  meta: AgentExecutionMeta;
}

export interface Agent<TInput, TOutput> {
  readonly name: string;
  readonly stage: AgentStage;

  execute(input: TInput, ctx: AgentContext): Promise<AgentOutput<TOutput>>;
}
