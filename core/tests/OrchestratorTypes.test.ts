import type {
  ApplyResult,
  BCRecord,
  CodeLocation,
  GuardResult,
  InterpretedFeedback,
  PatchFeedbackInput,
  SearchReplaceEdit,
  TestRunResult,
  TscError,
} from "../src/orchestrator/OrchestratorTypes";
import type {
  ExecutionIsolationMode,
  ExecutionMode,
  IterationResult,
  ModelsByStage,
  OrchestratorConfig,
  PipelineResult,
  PipelineStage,
} from "../src/orchestrator/OrchestratorTypes";

import type { LLMProvider } from "../src/llm/LLMProvider";

describe("OrchestratorTypes contract", () => {
  describe("ExecutionIsolationMode", () => {
    it("should accept all five valid modes", () => {
      const modes: ExecutionIsolationMode[] = [
        "none",
        "temp-copy",
        "git-worktree",
        "git-branch",
        "persistent-copy",
      ];
      expect(modes).toHaveLength(5);
    });

    it("should reject unknown isolation mode at compile time", () => {
      // @ts-expect-error - "clone" is not a valid ExecutionIsolationMode
      const mode: ExecutionIsolationMode = "clone";
      expect(mode).toBe("clone");
    });
  });

  describe("PipelineStage", () => {
    it("should accept all four stages", () => {
      const stages: PipelineStage[] = [
        "spec-analysis",
        "localization",
        "patch",
        "verification",
      ];
      expect(stages).toHaveLength(4);
    });

    it("should reject unknown stage at compile time", () => {
      // @ts-expect-error - "unknown" is not a valid PipelineStage
      const stage: PipelineStage = "unknown";
      expect(stage).toBe("unknown");
    });
  });

  describe("ModelsByStage", () => {
    it("should accept partial map", () => {
      const m: ModelsByStage = { patch: "gpt-4" };
      expect(m.patch).toBe("gpt-4");
      expect(m.verification).toBeUndefined();
    });

    it("should accept empty map", () => {
      const m: ModelsByStage = {};
      expect(m).toEqual({});
    });

    it("should reject invalid stage key at compile time", () => {
      // @ts-expect-error - "other" is not a valid PipelineStage key
      const m: ModelsByStage = { other: "gpt-4" };
      expect(m).toBeDefined();
    });
  });

  describe("ExecutionMode", () => {
    it("should accept all three execution modes", () => {
      const modes: ExecutionMode[] = ["llm", "heuristic", "deterministic"];
      expect(modes).toHaveLength(3);
    });

    it("should reject unknown execution mode", () => {
      // @ts-expect-error - "hybrid" is not a valid ExecutionMode
      const mode: ExecutionMode = "hybrid";
      expect(mode).toBe("hybrid");
    });
  });

  describe("OrchestratorConfig", () => {
    const minimalConfig = (): OrchestratorConfig => ({
      repoPath: "/tmp/repo",
      oldSpecPath: "/tmp/old.yaml",
      newSpecPath: "/tmp/new.yaml",
      generatedTypesPath: "src/generated-types.ts",
      maxIterations: 3,
      maxTokens: 1000,
      maxTimeMs: 60_000,
    });

    it("should accept a minimal config with required fields", () => {
      const cfg = minimalConfig();
      expect(cfg.maxIterations).toBe(3);
      expect(cfg.llmProvider).toBeUndefined();
    });

    it("should accept all optional fields", () => {
      const llm: LLMProvider = {
        async chat() {
          return { content: "" };
        },
      };

      const cfg: OrchestratorConfig = {
        ...minimalConfig(),
        llmProvider: llm,
        model: "gpt-4",
        modelsByStage: { patch: "gpt-4-mini" },
        enableChangeClassifier: true,
        enableErrorInterpreter: false,
        enableTestRunner: true,
        testCommand: "npm test",
        executionIsolation: "temp-copy",
        preserveWorkspace: false,
        artifactsDir: "/tmp/runs",
        runId: "run-1",
        strictBaseline: true,
        rollbackFailedIterations: true,
      };

      expect(cfg.model).toBe("gpt-4");
      expect(cfg.modelsByStage?.patch).toBe("gpt-4-mini");
      expect(cfg.executionIsolation).toBe("temp-copy");
      expect(cfg.strictBaseline).toBe(true);
    });

    it("should require core fields at compile time", () => {
      // @ts-expect-error - missing required fields
      const cfg: OrchestratorConfig = {
        repoPath: "/tmp/repo",
        maxIterations: 1,
      };
      expect(cfg).toBeDefined();
    });
  });

  describe("IterationResult", () => {
    it("should accept minimal required fields", () => {
      const rec: IterationResult = {
        iteration: 1,
        tscErrors: [],
        tokensUsed: 0,
        durationMs: 5,
      };
      expect(rec.iteration).toBe(1);
      expect(rec.patchGuardResult).toBeUndefined();
    });

    it("should accept all optional fields", () => {
      const tscErr: TscError = {
        error_code: "TS2322",
        file_path: "src/api.ts",
        line: 1,
        character: 1,
        message_text: "boom",
      };
      const guard: GuardResult = { isValid: true, violations: [] };
      const apply: ApplyResult = {
        applied: true,
        touchedFiles: ["src/api.ts"],
        unifiedDiff: "",
        errors: [],
      };
      const test: TestRunResult = {
        success: true,
        exitCode: 0,
        output: "",
        durationMs: 1,
        command: "npm test",
      };

      const rec: IterationResult = {
        iteration: 2,
        tscErrors: [tscErr],
        patchGuardResult: guard,
        applyResult: apply,
        testResult: test,
        rolledBack: false,
        tokensUsed: 100,
        durationMs: 50,
      };

      expect(rec.patchGuardResult?.isValid).toBe(true);
      expect(rec.applyResult?.applied).toBe(true);
      expect(rec.testResult?.success).toBe(true);
    });

    it("should require iteration, tscErrors, tokensUsed, durationMs", () => {
      // @ts-expect-error - missing required fields
      const rec: IterationResult = { iteration: 1 };
      expect(rec).toBeDefined();
    });
  });

  describe("PipelineResult", () => {
    it("should accept a full result", () => {
      const bc: BCRecord = {
        id: "BC-1",
        type: "PROPERTY_RENAMED",
        breaking: true,
        old: "user_name",
        new: "username",
        endpoint: null,
        source_path: "/components/schemas/User",
      };
      const loc: CodeLocation = {
        file: "src/api.ts",
        line: 1,
        column: 1,
        text: "user_name",
        context: "return user.user_name;",
      };

      const result: PipelineResult = {
        success: true,
        iterations: [],
        bcRecords: [bc],
        affectedLocations: new Map([["BC-1", [loc]]]),
        baselineBeforeErrors: [],
        baselineErrors: [],
        totalTokensUsed: 0,
        totalDurationMs: 10,
        totalIterations: 0,
        effectiveRepoPath: "/tmp/repo",
        isolationModeUsed: "none",
        branchName: "apar/run-1",
        artifactsPath: "/tmp/runs/run-1",
        reason: "Success",
      };

      expect(result.success).toBe(true);
      expect(result.affectedLocations.get("BC-1")).toHaveLength(1);
      expect(result.isolationModeUsed).toBe("none");
    });

    it("should allow optional branchName/artifactsPath to be omitted", () => {
      const result: PipelineResult = {
        success: false,
        iterations: [],
        bcRecords: [],
        affectedLocations: new Map(),
        baselineBeforeErrors: [],
        baselineErrors: [],
        totalTokensUsed: 0,
        totalDurationMs: 0,
        totalIterations: 0,
        effectiveRepoPath: "/tmp/repo",
        isolationModeUsed: "temp-copy",
        reason: "Failed",
      };

      expect(result.branchName).toBeUndefined();
      expect(result.artifactsPath).toBeUndefined();
    });

    it("should require all core fields at compile time", () => {
      // @ts-expect-error - missing required fields
      const result: PipelineResult = { success: true };
      expect(result).toBeDefined();
    });
  });

  describe("re-exported component types", () => {
    it("should expose SearchReplaceEdit", () => {
      const edit: SearchReplaceEdit = {
        file: "src/api.ts",
        search: "old",
        replace: "new",
      };
      expect(edit.file).toBe("src/api.ts");
    });

    it("should expose PatchFeedbackInput", () => {
      const fb: PatchFeedbackInput = {
        guardViolations: ["violation"],
        rawErrorSummary: "err",
      };
      expect(fb.guardViolations).toEqual(["violation"]);
    });

    it("should expose InterpretedFeedback", () => {
      const fb: InterpretedFeedback = {
        summary: "summary",
        groups: [],
      };
      expect(fb.summary).toBe("summary");
    });
  });
});
