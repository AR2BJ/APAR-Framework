import type { UsageStats } from "./State.js";

export interface BudgetLimits {
  maxIterations: number;
  maxTokens: number;
  maxTimeMs: number;
  maxLlmCalls?: number;
}

export interface BudgetCheckResult {
  allowed: boolean;
  reason?: string;
  metric?: "iterations" | "tokens" | "time" | "llm_calls";
}

export interface BudgetSnapshot {
  limits: BudgetLimits;
  iterationsUsed: number;
  tokensUsed: number;
  llmCallsUsed: number;
  elapsedMs: number;
  remainingTokens: number;
  remainingTimeMs: number;
}

export class Budget {
  private readonly limits: Required<BudgetLimits>;
  private readonly startedAtMs: number;
  private iterationsUsed = 0;
  private tokensUsed = 0;
  private llmCallsUsed = 0;

  constructor(limits: BudgetLimits, startedAtMs = Date.now()) {
    this.limits = {
      maxIterations: Math.max(0, limits.maxIterations),
      maxTokens: Math.max(0, limits.maxTokens),
      maxTimeMs: Math.max(0, limits.maxTimeMs),
      maxLlmCalls: limits.maxLlmCalls ?? Number.POSITIVE_INFINITY,
    };
    this.startedAtMs = startedAtMs;
  }

  public recordIteration(): void {
    this.iterationsUsed += 1;
  }

  public recordUsage(usage?: Partial<UsageStats>): number {
    const tokens = usage?.totalTokens ?? 0;
    const calls = usage?.llmCalls ?? 0;
    this.tokensUsed += Math.max(0, tokens);
    this.llmCallsUsed += Math.max(0, calls);
    return tokens;
  }

  public check(nextIteration = false): BudgetCheckResult {
    const elapsedMs = Date.now() - this.startedAtMs;
    if (elapsedMs > this.limits.maxTimeMs) {
      return {
        allowed: false,
        metric: "time",
        reason: `Time budget exceeded (${elapsedMs}ms > ${this.limits.maxTimeMs}ms)`,
      };
    }

    if (this.tokensUsed >= this.limits.maxTokens) {
      return {
        allowed: false,
        metric: "tokens",
        reason: `Token budget exceeded (${this.tokensUsed}/${this.limits.maxTokens})`,
      };
    }

    if (this.llmCallsUsed >= this.limits.maxLlmCalls) {
      return {
        allowed: false,
        metric: "llm_calls",
        reason: `LLM call budget exceeded (${this.llmCallsUsed}/${this.limits.maxLlmCalls})`,
      };
    }

    const projectedIterations = nextIteration
      ? this.iterationsUsed + 1
      : this.iterationsUsed;
    if (projectedIterations > this.limits.maxIterations) {
      return {
        allowed: false,
        metric: "iterations",
        reason: `Iteration budget exceeded (${projectedIterations}/${this.limits.maxIterations})`,
      };
    }

    return { allowed: true };
  }

  public snapshot(): BudgetSnapshot {
    const elapsedMs = Date.now() - this.startedAtMs;
    return {
      limits: {
        maxIterations: this.limits.maxIterations,
        maxTokens: this.limits.maxTokens,
        maxTimeMs: this.limits.maxTimeMs,
        maxLlmCalls: Number.isFinite(this.limits.maxLlmCalls)
          ? this.limits.maxLlmCalls
          : -1,
      },
      iterationsUsed: this.iterationsUsed,
      tokensUsed: this.tokensUsed,
      llmCallsUsed: this.llmCallsUsed,
      elapsedMs,
      remainingTokens: Math.max(0, this.limits.maxTokens - this.tokensUsed),
      remainingTimeMs: Math.max(0, this.limits.maxTimeMs - elapsedMs),
    };
  }
}
