import type {
  LLMMessage,
  LLMProvider,
  LLMResponse,
} from "../src/llm/LLMProvider";

import type { AgentContext } from "../src/kernel/Agent";
import type { BCRecord } from "../src/components/RecordValidator";
import type { CodeLocation } from "../src/components/SymbolTracker";
import { PatchAgent as ComponentPatchAgent } from "../src/components/PatchAgentComponent";
import { PatchAgent } from "../src/agents/PatchAgent";

class FakeLogger {
  public infoCalls: Array<{ stage: string; msg: string }> = [];
  public warnCalls: Array<{ stage: string; msg: string }> = [];
  public errorCalls: Array<{ stage: string; msg: string }> = [];

  info(stage: string, msg: string): void {
    this.infoCalls.push({ stage, msg });
  }
  warn(stage: string, msg: string): void {
    this.warnCalls.push({ stage, msg });
  }
  error(stage: string, msg: string): void {
    this.errorCalls.push({ stage, msg });
  }
}

class FakeArtifacts {
  public iterationWrites: Array<{
    iter: number;
    name: string;
    data: unknown;
  }> = [];
  writeIterationArtifact(iter: number, name: string, data: unknown): void {
    this.iterationWrites.push({ iter, name, data });
  }
  writeJson(): void {}
}

class FakeBudget {
  public allowed = true;
  public reason?: string;
  public usages: Array<{
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    llmCalls: number;
  }> = [];

  check(): { allowed: boolean; reason?: string } {
    return this.allowed
      ? { allowed: true }
      : { allowed: false, reason: this.reason ?? "budget exceeded" };
  }
  recordUsage(u: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    llmCalls: number;
  }): void {
    this.usages.push(u);
  }
}

function makeContext(
  logger: FakeLogger,
  artifacts: FakeArtifacts,
  budget: FakeBudget,
  llm: LLMProvider,
  overrides: Partial<AgentContext> = {},
): AgentContext {
  return {
    runId: "run-test",
    scenarioId: "scenario-test",
    workspacePath: "",
    runsDir: "",
    state: {
      usage: {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        llmCalls: 0,
      },
    } as any,
    budget: budget as any,
    artifacts: artifacts as any,
    logger: logger as any,
    llm,
    activeModel: "test-model",
    ...overrides,
  } as AgentContext;
}

class ScriptedLLM implements LLMProvider {
  public callCount = 0;
  constructor(private readonly responses: string[]) {}

  async chat(_messages: LLMMessage[]): Promise<LLMResponse> {
    const content =
      this.responses[this.callCount] ??
      this.responses[this.responses.length - 1] ??
      "";
    this.callCount++;
    return {
      content,
      usage: { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25 },
    };
  }
}

describe("PatchAgent (agent layer)", () => {
  const bcRecord: BCRecord = {
    id: "BC-1",
    type: "PROPERTY_RENAMED",
    breaking: true,
    old: "user_name",
    new: "username",
    schema: "User",
    endpoint: null,
    source_path: "/components/schemas/User",
  };

  const sampleLocations = new Map<string, CodeLocation[]>([
    [
      "BC-1",
      [
        {
          file: "src/api.ts",
          line: 6,
          column: 15,
          text: "user_name",
          context: "return user.user_name;",
        },
      ],
    ],
  ]);

  it("should generate patch and record usage into budget and state", async () => {
    const llm = new ScriptedLLM([
      JSON.stringify({
        edits: [
          {
            file: "./src/api.ts",
            search: "return user.user_name;",
            replace: "return user.username;",
          },
        ],
        explanation: "Renamed user_name to username",
      }),
    ]);

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new PatchAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        bcRecords: [bcRecord],
        locationsMap: sampleLocations,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.patch).toContain("return user.username;");
    expect(result.data.edits).toHaveLength(1);
    expect(result.data.edits[0].file).toBe("src/api.ts");
    expect(result.data.explanation).toBe("Renamed user_name to username");
    expect(result.data.modelUsed).toBe("test-model");
    expect(result.meta.tokensUsed).toBe(25);

    expect(budget.usages).toHaveLength(1);
    expect(budget.usages[0]).toEqual({
      promptTokens: 10,
      completionTokens: 15,
      totalTokens: 25,
      llmCalls: 1,
    });
    expect((ctx.state as any).usage.totalTokens).toBe(25);
    expect((ctx.state as any).usage.llmCalls).toBe(1);

    expect(artifacts.iterationWrites.some((w) => w.name === "edits.json")).toBe(
      true,
    );
  });

  it("should skip and return ok=false when budget is exhausted", async () => {
    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    budget.allowed = false;
    budget.reason = "maxIterations reached";
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new PatchAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        bcRecords: [bcRecord],
        locationsMap: sampleLocations,
      },
      ctx,
    );

    expect(result.ok).toBe(false);
    expect(result.errors?.[0]).toContain("Skipped PatchAgent due to budget");
    expect(result.errors?.[0]).toContain("maxIterations reached");
    expect(result.data.patch).toBe("");
    expect(result.data.edits).toEqual([]);
    expect(llm.callCount).toBe(0);
    expect(
      logger.warnCalls.some((w) => w.msg.includes("Skipped PatchAgent")),
    ).toBe(true);
  });

  it("should extract structured edits from a unified diff when component returns only patch", async () => {
    const unifiedDiff = [
      "--- a/src/api.ts",
      "+++ b/src/api.ts",
      "@@ -5,3 +5,3 @@",
      " function getDisplayName(user: UserDTO) {",
      "-  return user.user_name;",
      "+  return user.username;",
      " }",
    ].join("\n");

    jest
      .spyOn(ComponentPatchAgent.prototype, "generatePatch")
      .mockResolvedValue({
        patch: unifiedDiff,
        explanation: "diff-only fix",
      });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new PatchAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        bcRecords: [bcRecord],
        locationsMap: sampleLocations,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.edits).toHaveLength(1);
    const edit = result.data.edits[0];
    expect(edit.file).toBe("src/api.ts");
    expect(edit.search).toContain("function getDisplayName(user: UserDTO) {");
    expect(edit.search).toContain("return user.user_name;");
    expect(edit.replace).toContain("return user.username;");
    expect(result.data.patch).toBe(unifiedDiff);
  });

  it("should extract new-file and deleted-file edits from unified diff headers", async () => {
    const unifiedDiff = [
      "--- /dev/null",
      "+++ b/src/new-client.ts",
      "@@ -0,0 +1,1 @@",
      "+export const version = 2;",
      "--- a/src/legacy.ts",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-export const legacy = true;",
    ].join("\n");

    jest
      .spyOn(ComponentPatchAgent.prototype, "generatePatch")
      .mockResolvedValue({
        patch: unifiedDiff,
        explanation: "new and deleted file",
      });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new PatchAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        bcRecords: [bcRecord],
        locationsMap: sampleLocations,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    const newFileEdit = result.data.edits.find(
      (e) => e.file === "src/new-client.ts",
    );
    const deletedFileEdit = result.data.edits.find(
      (e) => e.file === "src/legacy.ts",
    );

    expect(newFileEdit).toBeDefined();
    expect(newFileEdit?.search).toBe("");
    expect(newFileEdit?.replace).toContain("export const version = 2;");

    expect(deletedFileEdit).toBeDefined();
    expect(deletedFileEdit?.search).toContain("export const legacy = true;");
    expect(deletedFileEdit?.replace).toBe("");
  });

  it("should warn when component returns empty patch and no edits", async () => {
    jest
      .spyOn(ComponentPatchAgent.prototype, "generatePatch")
      .mockResolvedValue({
        patch: "",
        explanation: "empty",
      });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new PatchAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        bcRecords: [bcRecord],
        locationsMap: sampleLocations,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.patch).toBe("");
    expect(result.data.edits).toEqual([]);
    expect(result.meta.warnings?.[0]).toContain("empty patch");
    expect(logger.warnCalls.some((w) => w.msg.includes("empty patch"))).toBe(
      true,
    );
  });

  it("should use modelsByStage.patch when provided", async () => {
    const llm = new ScriptedLLM([
      JSON.stringify({
        edits: [
          { file: "src/api.ts", search: "user_name", replace: "username" },
        ],
        explanation: "stage model",
      }),
    ]);

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const ctx = makeContext(logger, artifacts, budget, llm, {
      activeModel: "default-model",
      modelsByStage: { patch: "stage-model" },
    } as any);

    const agent = new PatchAgent();
    const result = await agent.execute(
      {
        iteration: 2,
        bcRecords: [bcRecord],
        locationsMap: sampleLocations,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.modelUsed).toBe("stage-model");
  });

  it("should return ok=false and log error when component throws", async () => {
    jest
      .spyOn(ComponentPatchAgent.prototype, "generatePatch")
      .mockRejectedValue(new Error("Invalid LLM response"));

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new PatchAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        bcRecords: [bcRecord],
        locationsMap: sampleLocations,
      },
      ctx,
    );

    expect(result.ok).toBe(false);
    expect(result.errors?.[0]).toContain("Invalid LLM response");
    expect(
      logger.errorCalls.some((e) => e.msg.includes("PatchAgent failed")),
    ).toBe(true);
  });

  it("should normalize backslashes in edits file paths", async () => {
    jest
      .spyOn(ComponentPatchAgent.prototype, "generatePatch")
      .mockResolvedValue({
        edits: [
          {
            file: ".\\src\\api.ts",
            search: "return user.user_name;",
            replace: "return user.username;",
          },
        ],
        explanation: "windows path",
      });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new PatchAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        bcRecords: [bcRecord],
        locationsMap: sampleLocations,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.edits[0].file).toBe("src/api.ts");
  });

  it("should pass feedback through to the component agent", async () => {
    const spy = jest
      .spyOn(ComponentPatchAgent.prototype, "generatePatch")
      .mockResolvedValue({
        patch: "--- a/src/api.ts\n+++ b/src/api.ts\n-a\n+b",
        explanation: "with feedback",
      });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const feedback = {
      guardViolations: ["Forbidden as any"],
      rawErrorSummary: "src/api.ts:6 [TS2551]",
    };

    const agent = new PatchAgent();
    await agent.execute(
      {
        iteration: 3,
        bcRecords: [bcRecord],
        locationsMap: sampleLocations,
        feedback,
      },
      ctx,
    );

    expect(spy).toHaveBeenCalledWith(
      [bcRecord],
      sampleLocations,
      feedback,
      expect.objectContaining({ iteration: 3 }),
    );
  });

  it("should handle component returning zero usage gracefully", async () => {
    jest
      .spyOn(ComponentPatchAgent.prototype, "generatePatch")
      .mockResolvedValue({
        patch: "--- a/src/api.ts\n+++ b/src/api.ts\n-a\n+b",
        explanation: "no usage",
      });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new PatchAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        bcRecords: [bcRecord],
        locationsMap: sampleLocations,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.meta.tokensUsed).toBe(0);
    expect(budget.usages[0].totalTokens).toBe(0);
    expect((ctx.state as any).usage.llmCalls).toBe(1);
  });
});
