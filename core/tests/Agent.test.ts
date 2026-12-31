import type {
  Agent,
  AgentContext,
  AgentExecutionMeta,
  AgentModelsByStage,
  AgentOutput,
  AgentStage,
} from "../src/kernel/Agent";
import type {
  LLMMessage,
  LLMProvider,
  LLMResponse,
} from "../src/llm/LLMProvider";

import type { ArtifactStore } from "../src/kernel/Artifacts";
import type { Budget } from "../src/kernel/Budget";
import type { Logger } from "../src/kernel/Logger";
import type { SharedState } from "../src/kernel/State";

describe("Agent contract (type-level)", () => {
  describe("AgentStage", () => {
    it("should accept all four valid stages", () => {
      const stages: AgentStage[] = [
        "spec-analysis",
        "localization",
        "patch",
        "verification",
      ];
      expect(stages).toHaveLength(4);
    });

    it("should reject unknown stage at compile time", () => {
      // @ts-expect-error - "unknown-stage" is not a valid AgentStage
      const stage: AgentStage = "unknown-stage";
      expect(stage).toBe("unknown-stage");
    });
  });

  describe("AgentModelsByStage", () => {
    it("should accept a partial map of stages to models", () => {
      const map: AgentModelsByStage = {
        patch: "gpt-4",
        verification: "gpt-4-mini",
      };
      expect(map.patch).toBe("gpt-4");
      expect(map["spec-analysis"]).toBeUndefined();
    });

    it("should accept an empty map", () => {
      const map: AgentModelsByStage = {};
      expect(map).toEqual({});
    });

    it("should reject unknown stage keys at compile time", () => {
      // @ts-expect-error - "unknown" is not a valid AgentStage key
      const map: AgentModelsByStage = { unknown: "model" };
      expect(map).toBeDefined();
    });
  });

  describe("AgentExecutionMeta", () => {
    it("should accept required fields only", () => {
      const meta: AgentExecutionMeta = {
        durationMs: 12,
        tokensUsed: 0,
      };
      expect(meta.durationMs).toBe(12);
      expect(meta.warnings).toBeUndefined();
    });

    it("should accept optional warnings", () => {
      const meta: AgentExecutionMeta = {
        durationMs: 5,
        tokensUsed: 100,
        warnings: ["something happened"],
      };
      expect(meta.warnings).toEqual(["something happened"]);
    });

    it("should reject missing durationMs at compile time", () => {
      // @ts-expect-error - durationMs is required
      const meta: AgentExecutionMeta = { tokensUsed: 0 };
      expect(meta).toBeDefined();
    });
  });

  describe("AgentOutput", () => {
    it("should accept ok=true with data and meta", () => {
      const out: AgentOutput<{ value: number }> = {
        ok: true,
        data: { value: 42 },
        meta: { durationMs: 1, tokensUsed: 0 },
      };
      expect(out.ok).toBe(true);
      expect(out.data.value).toBe(42);
      expect(out.errors).toBeUndefined();
    });

    it("should accept ok=false with errors", () => {
      const out: AgentOutput<string> = {
        ok: false,
        data: "",
        errors: ["boom"],
        meta: { durationMs: 1, tokensUsed: 0 },
      };
      expect(out.ok).toBe(false);
      expect(out.errors).toEqual(["boom"]);
    });

    it("should reject missing meta at compile time", () => {
      // @ts-expect-error - meta is required
      const out: AgentOutput<number> = { ok: true, data: 1 };
      expect(out).toBeDefined();
    });
  });

  describe("Agent interface", () => {
    it("should be implementable with name, stage and execute", async () => {
      const agent: Agent<{ input: string }, { output: string }> = {
        name: "EchoAgent",
        stage: "patch",
        async execute(input) {
          return {
            ok: true,
            data: { output: `echo:${input.input}` },
            meta: { durationMs: 1, tokensUsed: 0 },
          };
        },
      };

      const ctx = makeMinimalContext();
      const res = await agent.execute({ input: "hello" }, ctx);

      expect(agent.name).toBe("EchoAgent");
      expect(agent.stage).toBe("patch");
      expect(res.ok).toBe(true);
      expect(res.data.output).toBe("echo:hello");
    });

    it("should require execute to return a Promise", () => {
      // @ts-expect-error - execute must return Promise<AgentOutput<...>>
      const badAgent: Agent<{}, {}> = {
        name: "BadAgent",
        stage: "patch",
        execute() {
          return { ok: true, data: {}, meta: { durationMs: 0, tokensUsed: 0 } };
        },
      };
      expect(badAgent).toBeDefined();
    });

    it("should require name and stage", () => {
      // @ts-expect-error - missing name and stage
      const badAgent: Agent<{}, {}> = {
        async execute() {
          return { ok: true, data: {}, meta: { durationMs: 0, tokensUsed: 0 } };
        },
      };
      expect(badAgent).toBeDefined();
    });
  });

  describe("AgentContext", () => {
    it("should accept a full context", () => {
      const ctx = makeMinimalContext();
      expect(ctx.runId).toBe("run-1");
      expect(ctx.scenarioId).toBe("scenario-1");
      expect(ctx.workspacePath).toBe("/tmp/repo");
      expect(ctx.runsDir).toBe("/tmp/runs");
      expect(ctx.activeModel).toBe("default-model");
      expect(ctx.modelsByStage).toEqual({ patch: "stage-model" });
    });

    it("should allow optional activeModel and modelsByStage to be omitted", () => {
      const ctx = makeMinimalContext();
      delete ctx.activeModel;
      delete ctx.modelsByStage;
      expect(ctx.activeModel).toBeUndefined();
      expect(ctx.modelsByStage).toBeUndefined();
    });

    it("should require core fields at compile time", () => {
      // @ts-expect-error - missing required fields
      const ctx: AgentContext = {
        runId: "run-1",
      };
      expect(ctx).toBeDefined();
    });
  });
});

function makeMinimalContext(): AgentContext {
  const state = {} as SharedState;
  const budget = {} as Budget;
  const logger = {} as Logger;
  const artifacts = {} as ArtifactStore;
  const llm: LLMProvider = {
    async chat(_messages: LLMMessage[]): Promise<LLMResponse> {
      return { content: "" };
    },
  };

  return {
    runId: "run-1",
    scenarioId: "scenario-1",
    workspacePath: "/tmp/repo",
    runsDir: "/tmp/runs",
    state,
    llm,
    budget,
    logger,
    artifacts,
    activeModel: "default-model",
    modelsByStage: { patch: "stage-model" },
  };
}
