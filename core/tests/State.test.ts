import {
  createEmptyUsage,
  createInitialState,
  type BaselineSnapshot,
  type IterationRecord,
  type PipelineStatus,
  type ScenarioMetadata,
  type SharedState,
  type UsageStats,
} from "../src/kernel/State";

describe("State", () => {
  const scenario: ScenarioMetadata = {
    id: "scenario-1",
    repoPath: "/tmp/repo",
    oldSpecPath: "/tmp/old.yaml",
    newSpecPath: "/tmp/new.yaml",
    generatedTypesPath: "src/generated-types.ts",
  };

  describe("createEmptyUsage()", () => {
    it("should return zeroed usage stats", () => {
      expect(createEmptyUsage()).toEqual({
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        llmCalls: 0,
      });
    });

    it("should return a fresh object on each call", () => {
      const a = createEmptyUsage();
      const b = createEmptyUsage();
      expect(a).not.toBe(b);
      a.totalTokens = 99;
      expect(b.totalTokens).toBe(0);
    });
  });

  describe("createInitialState()", () => {
    it("should initialize status to running and empty collections", () => {
      const state = createInitialState("run-1", scenario);

      expect(state.runId).toBe("run-1");
      expect(state.scenario).toBe(scenario);
      expect(state.status).toBe("running");
      expect(state.baseline).toEqual({
        beforeErrors: [],
        afterErrors: [],
        valid: false,
      });
      expect(state.bcRecords).toEqual([]);
      expect(state.locations).toEqual({});
      expect(state.slices).toEqual([]);
      expect(state.iterations).toEqual([]);
      expect(state.usage).toEqual(createEmptyUsage());
    });

    it("should set startedAt to a valid ISO timestamp", () => {
      const before = Date.now();
      const state = createInitialState("run-1", scenario);
      const after = Date.now();

      expect(typeof state.startedAt).toBe("string");
      const parsed = new Date(state.startedAt).getTime();
      expect(parsed).toBeGreaterThanOrEqual(before);
      expect(parsed).toBeLessThanOrEqual(after);
      expect(state.startedAt).toBe(new Date(state.startedAt).toISOString());
    });

    it("should leave optional fields undefined", () => {
      const state = createInitialState("run-1", scenario);
      expect(state.finishedAt).toBeUndefined();
      expect(state.reason).toBeUndefined();
      expect(state.activeModel).toBeUndefined();
      expect(state.modelsByStage).toBeUndefined();
    });

    it("should isolate mutable collections between two states", () => {
      const s1 = createInitialState("run-1", scenario);
      const s2 = createInitialState("run-2", scenario);

      s1.bcRecords.push({ id: "BC-1" } as any);
      s1.iterations.push({ iteration: 1 } as any);
      s1.locations["BC-1"] = [];

      expect(s2.bcRecords).toHaveLength(0);
      expect(s2.iterations).toHaveLength(0);
      expect(s2.locations).toEqual({});
    });
  });

  describe("type contracts (compile-time)", () => {
    it("should accept all valid PipelineStatus values", () => {
      const statuses: PipelineStatus[] = [
        "running",
        "resolved",
        "failed",
        "invalid_scenario",
        "infra_error",
        "budget_exceeded",
      ];
      expect(statuses).toHaveLength(6);
    });

    it("should reject unknown PipelineStatus at compile time", () => {
      // @ts-expect-error - "unknown" is not a valid PipelineStatus
      const status: PipelineStatus = "unknown";
      expect(status).toBe("unknown");
    });

    it("should allow optional scenario fields", () => {
      const fullScenario: ScenarioMetadata = {
        ...scenario,
        baseCommit: "abc123",
        split: "dev",
        synthetic: true,
      };
      expect(fullScenario.baseCommit).toBe("abc123");
      expect(fullScenario.split).toBe("dev");
      expect(fullScenario.synthetic).toBe(true);
    });

    it("should reject invalid split value at compile time", () => {
      // @ts-expect-error - "prod" is not a valid split
      const bad: ScenarioMetadata = { ...scenario, split: "prod" };
      expect(bad).toBeDefined();
    });

    it("should accept a full IterationRecord", () => {
      const rec: IterationRecord = {
        iteration: 1,
        tscBeforeErrors: [],
        tscAfterErrors: [],
        edits: [{ file: "src/api.ts", search: "a", replace: "b" }],
        patchDiff: "--- a/src/api.ts",
        rolledBack: false,
        modelUsed: "gpt-4",
        durationMs: 123,
        usage: createEmptyUsage(),
      };
      expect(rec.iteration).toBe(1);
      expect(rec.edits).toHaveLength(1);
    });

    it("should require durationMs and usage in IterationRecord", () => {
      // @ts-expect-error - durationMs and usage are required
      const rec: IterationRecord = {
        iteration: 1,
        tscBeforeErrors: [],
      };
      expect(rec).toBeDefined();
    });

    it("should accept a BaselineSnapshot with reason", () => {
      const snap: BaselineSnapshot = {
        beforeErrors: [],
        afterErrors: [],
        valid: true,
        reason: "ok",
      };
      expect(snap.valid).toBe(true);
      expect(snap.reason).toBe("ok");
    });

    it("should accept a SharedState with optional fields populated", () => {
      const state: SharedState = {
        ...createInitialState("run-1", scenario),
        status: "resolved",
        finishedAt: new Date().toISOString(),
        reason: "done",
        activeModel: "gpt-4",
        modelsByStage: { patch: "gpt-4-mini" },
      };
      expect(state.status).toBe("resolved");
      expect(state.modelsByStage?.patch).toBe("gpt-4-mini");
    });

    it("should reject missing required SharedState fields", () => {
      // @ts-expect-error - missing required fields
      const state: SharedState = { runId: "run-1" };
      expect(state).toBeDefined();
    });
  });
});
