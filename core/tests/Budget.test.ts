import { Budget } from "../src/kernel/Budget";

describe("Budget", () => {
  const baseLimits = {
    maxIterations: 3,
    maxTokens: 1000,
    maxTimeMs: 60_000,
  };

  describe("constructor", () => {
    it("should clamp negative limits to zero", () => {
      const budget = new Budget({
        maxIterations: -5,
        maxTokens: -10,
        maxTimeMs: -1,
      });

      const snap = budget.snapshot();
      expect(snap.limits.maxIterations).toBe(0);
      expect(snap.limits.maxTokens).toBe(0);
      expect(snap.limits.maxTimeMs).toBe(0);
    });

    it("should default maxLlmCalls to Infinity when omitted", () => {
      const budget = new Budget(baseLimits);
      const snap = budget.snapshot();
      // Infinity در snapshot به -1 تبدیل می‌شود (طبق کد)
      expect(snap.limits.maxLlmCalls).toBe(-1);
    });

    it("should keep explicit maxLlmCalls", () => {
      const budget = new Budget({ ...baseLimits, maxLlmCalls: 5 });
      expect(budget.snapshot().limits.maxLlmCalls).toBe(5);
    });
  });

  describe("check()", () => {
    it("should allow when nothing is used", () => {
      const budget = new Budget(baseLimits);
      expect(budget.check()).toEqual({ allowed: true });
    });

    it("should block when elapsed time exceeds maxTimeMs", () => {
      const startedAt = Date.now() - 2_000;
      const budget = new Budget(
        { maxIterations: 3, maxTokens: 1000, maxTimeMs: 1_000 },
        startedAt,
      );

      const res = budget.check();
      expect(res.allowed).toBe(false);
      expect(res.metric).toBe("time");
      expect(res.reason).toContain("Time budget exceeded");
    });

    it("should block when tokensUsed >= maxTokens", () => {
      const budget = new Budget(baseLimits);
      budget.recordUsage({ totalTokens: 1000 });

      const res = budget.check();
      expect(res.allowed).toBe(false);
      expect(res.metric).toBe("tokens");
      expect(res.reason).toContain("1000/1000");
    });

    it("should block when llmCallsUsed >= maxLlmCalls", () => {
      const budget = new Budget({ ...baseLimits, maxLlmCalls: 2 });
      budget.recordUsage({ totalTokens: 10, llmCalls: 2 });

      const res = budget.check();
      expect(res.allowed).toBe(false);
      expect(res.metric).toBe("llm_calls");
      expect(res.reason).toContain("2/2");
    });

    it("should block when nextIteration would exceed maxIterations", () => {
      const budget = new Budget({ ...baseLimits, maxIterations: 1 });
      budget.recordIteration();

      // بدون nextIteration: 1/1 => allowed (projected = 1)
      expect(budget.check().allowed).toBe(true);

      // با nextIteration: projected = 2 > 1 => blocked
      const res = budget.check(true);
      expect(res.allowed).toBe(false);
      expect(res.metric).toBe("iterations");
      expect(res.reason).toContain("2/1");
    });

    it("should allow nextIteration when projected iterations fit", () => {
      const budget = new Budget({ ...baseLimits, maxIterations: 3 });
      budget.recordIteration(); // 1 used

      // projected = 2 <= 3 => allowed
      expect(budget.check(true).allowed).toBe(true);
    });
  });

  describe("recordUsage()", () => {
    it("should accumulate tokens and llmCalls", () => {
      const budget = new Budget(baseLimits);
      const returned1 = budget.recordUsage({
        totalTokens: 100,
        llmCalls: 1,
      });
      const returned2 = budget.recordUsage({
        totalTokens: 250,
        llmCalls: 2,
      });

      expect(returned1).toBe(100);
      expect(returned2).toBe(250);

      const snap = budget.snapshot();
      expect(snap.tokensUsed).toBe(350);
      expect(snap.llmCallsUsed).toBe(3);
    });

    it("should treat undefined usage as zero", () => {
      const budget = new Budget(baseLimits);
      expect(budget.recordUsage()).toBe(0);
      expect(budget.recordUsage({})).toBe(0);

      const snap = budget.snapshot();
      expect(snap.tokensUsed).toBe(0);
      expect(snap.llmCallsUsed).toBe(0);
    });

    it("should clamp negative values to zero", () => {
      const budget = new Budget(baseLimits);
      budget.recordUsage({ totalTokens: -50, llmCalls: -3 });

      const snap = budget.snapshot();
      expect(snap.tokensUsed).toBe(0);
      expect(snap.llmCallsUsed).toBe(0);
    });
  });

  describe("recordIteration()", () => {
    it("should increment iterationsUsed", () => {
      const budget = new Budget(baseLimits);
      budget.recordIteration();
      budget.recordIteration();

      expect(budget.snapshot().iterationsUsed).toBe(2);
    });
  });

  describe("snapshot()", () => {
    it("should compute remainingTokens and remainingTimeMs", () => {
      const startedAt = Date.now() - 5_000;
      const budget = new Budget(
        { maxIterations: 3, maxTokens: 1000, maxTimeMs: 60_000 },
        startedAt,
      );
      budget.recordUsage({ totalTokens: 200, llmCalls: 1 });
      budget.recordIteration();

      const snap = budget.snapshot();
      expect(snap.tokensUsed).toBe(200);
      expect(snap.llmCallsUsed).toBe(1);
      expect(snap.iterationsUsed).toBe(1);
      expect(snap.remainingTokens).toBe(800);
      expect(snap.remainingTimeMs).toBeGreaterThan(0);
      expect(snap.remainingTimeMs).toBeLessThanOrEqual(60_000);
      expect(snap.elapsedMs).toBeGreaterThanOrEqual(5_000);
    });

    it("should clamp remaining values at zero when over budget", () => {
      const startedAt = Date.now() - 120_000;
      const budget = new Budget(
        { maxIterations: 3, maxTokens: 100, maxTimeMs: 60_000 },
        startedAt,
      );
      budget.recordUsage({ totalTokens: 500, llmCalls: 1 });

      const snap = budget.snapshot();
      expect(snap.remainingTokens).toBe(0);
      expect(snap.remainingTimeMs).toBe(0);
    });
  });

  describe("priority of check() reasons", () => {
    it("should report time before tokens before llm_calls before iterations", () => {
      // همه‌چیز از حد گذشته
      const startedAt = Date.now() - 10_000;
      const budget = new Budget(
        { maxIterations: 1, maxTokens: 10, maxTimeMs: 1_000, maxLlmCalls: 1 },
        startedAt,
      );
      budget.recordUsage({ totalTokens: 100, llmCalls: 5 });
      budget.recordIteration();

      // time اول چک می‌شود
      expect(budget.check().metric).toBe("time");
    });

    it("should report tokens when time is fine but tokens exceeded", () => {
      const budget = new Budget({
        maxIterations: 1,
        maxTokens: 10,
        maxTimeMs: 60_000,
        maxLlmCalls: 1,
      });
      budget.recordUsage({ totalTokens: 100, llmCalls: 5 });
      budget.recordIteration();

      expect(budget.check().metric).toBe("tokens");
    });

    it("should report llm_calls when time and tokens are fine", () => {
      const budget = new Budget({
        maxIterations: 1,
        maxTokens: 1000,
        maxTimeMs: 60_000,
        maxLlmCalls: 1,
      });
      budget.recordUsage({ totalTokens: 10, llmCalls: 5 });

      expect(budget.check().metric).toBe("llm_calls");
    });

    it("should report iterations when others are fine", () => {
      const budget = new Budget({
        maxIterations: 1,
        maxTokens: 1000,
        maxTimeMs: 60_000,
        maxLlmCalls: 100,
      });
      budget.recordUsage({ totalTokens: 10, llmCalls: 1 });
      budget.recordIteration();

      const res = budget.check(true);
      expect(res.metric).toBe("iterations");
    });
  });
});
