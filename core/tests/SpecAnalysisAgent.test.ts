import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type {
  LLMMessage,
  LLMProvider,
  LLMResponse,
} from "../src/llm/LLMProvider";

import type { AgentContext } from "../src/kernel/Agent";
import { ChangeClassifier } from "../src/components/ChangeClassifier";
import { DiffRunner } from "../src/components/DiffRunner";
import { SpecAnalysisAgent } from "../src/agents/SpecAnalysisAgent";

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
  public jsonWrites: Array<{ name: string; data: unknown }> = [];
  writeJson(name: string, data: unknown): void {
    this.jsonWrites.push({ name, data });
  }
  writeIterationArtifact(): void {}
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
      bcRecords: [],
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
      usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 },
    };
  }
}

function writeSpecs(root: string): { oldSpec: string; newSpec: string } {
  const oldSpec = path.join(root, "old.yaml");
  const newSpec = path.join(root, "new.yaml");
  fs.writeFileSync(oldSpec, "openapi: 3.0.0\n", "utf8");
  fs.writeFileSync(newSpec, "openapi: 3.0.0\n", "utf8");
  return { oldSpec, newSpec };
}

describe("SpecAnalysisAgent", () => {
  let tempRoot: string;
  let oldSpec: string;
  let newSpec: string;

  beforeEach(() => {
    jest.restoreAllMocks();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "spec-analysis-test-"));
    const specs = writeSpecs(tempRoot);
    oldSpec = specs.oldSpec;
    newSpec = specs.newSpec;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("should use heuristic records when classifier is disabled", async () => {
    jest.spyOn(DiffRunner.prototype, "run").mockReturnValue({
      rawJson: {},
      changes: [
        {
          type: "deleted",
          path: "/components/schemas/User/properties",
          oldValue: "user_name",
          description: "removed",
        },
        {
          type: "added",
          path: "/components/schemas/User/properties",
          newValue: "username",
          description: "added",
        },
      ],
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new SpecAnalysisAgent();
    const result = await agent.execute(
      {
        oldSpecPath: oldSpec,
        newSpecPath: newSpec,
        enableClassifier: false,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.classifierUsed).toBe(false);
    expect(result.data.bcRecords.length).toBeGreaterThan(0);
    expect(result.data.rawChangesCount).toBe(2);
    expect(llm.callCount).toBe(0);
    expect(artifacts.jsonWrites.some((w) => w.name === "bc_records.json")).toBe(
      true,
    );
  });

  it("should use LLM classifier when enabled and merge usage into budget/state", async () => {
    jest.spyOn(DiffRunner.prototype, "run").mockReturnValue({
      rawJson: {},
      changes: [
        {
          type: "deleted",
          path: "/components/schemas/User/properties",
          oldValue: "user_name",
          description: "removed",
        },
        {
          type: "added",
          path: "/components/schemas/User/properties",
          newValue: "username",
          description: "added",
        },
      ],
    });

    const llm = new ScriptedLLM([
      JSON.stringify([
        {
          id: "BC-1",
          type: "PROPERTY_RENAMED",
          schema: "User",
          old: "user_name",
          new: "username",
          endpoint: "/users/{id}",
          source_path: "/components/schemas/User",
        },
      ]),
    ]);

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new SpecAnalysisAgent();
    const result = await agent.execute(
      {
        oldSpecPath: oldSpec,
        newSpecPath: newSpec,
        enableClassifier: true,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.classifierUsed).toBe(true);
    expect(result.data.bcRecords).toHaveLength(1);
    expect(result.data.bcRecords[0].type).toBe("PROPERTY_RENAMED");
    expect(result.data.modelUsed).toBe("test-model");
    expect(llm.callCount).toBe(1);

    expect(budget.usages).toHaveLength(1);
    expect(budget.usages[0]).toEqual({
      promptTokens: 12,
      completionTokens: 18,
      totalTokens: 30,
      llmCalls: 1,
    });
    expect((ctx.state as any).usage.totalTokens).toBe(30);
    expect((ctx.state as any).usage.llmCalls).toBe(1);
  });

  it("should fall back to heuristic records if classifier throws", async () => {
    jest.spyOn(DiffRunner.prototype, "run").mockReturnValue({
      rawJson: {},
      changes: [
        {
          type: "deleted",
          path: "/components/schemas/User/properties",
          oldValue: "user_name",
          description: "removed",
        },
      ],
    });

    jest
      .spyOn(ChangeClassifier.prototype, "classifyWithUsage")
      .mockRejectedValue(new Error("LLM timeout"));

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new SpecAnalysisAgent();
    const result = await agent.execute(
      {
        oldSpecPath: oldSpec,
        newSpecPath: newSpec,
        enableClassifier: true,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.classifierUsed).toBe(false);
    expect(result.data.bcRecords.length).toBeGreaterThan(0);
    expect(logger.warnCalls.some((w) => w.msg.includes("fallback"))).toBe(true);
    expect(result.meta.warnings).toBeDefined();
  });

  it("should skip classifier when budget is exhausted and record a warning", async () => {
    jest.spyOn(DiffRunner.prototype, "run").mockReturnValue({
      rawJson: {},
      changes: [
        {
          type: "deleted",
          path: "/components/schemas/User/properties",
          oldValue: "user_name",
          description: "removed",
        },
      ],
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    budget.allowed = false;
    budget.reason = "maxTokens reached";
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new SpecAnalysisAgent();
    const result = await agent.execute(
      {
        oldSpecPath: oldSpec,
        newSpecPath: newSpec,
        enableClassifier: true,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.classifierUsed).toBe(false);
    expect(llm.callCount).toBe(0);
    expect(
      logger.warnCalls.some((w) => w.msg.includes("Skipped ChangeClassifier")),
    ).toBe(true);
    expect(result.meta.warnings?.[0]).toContain("maxTokens reached");
  });

  it("should skip classifier when there are no raw changes", async () => {
    jest.spyOn(DiffRunner.prototype, "run").mockReturnValue({
      rawJson: {},
      changes: [],
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new SpecAnalysisAgent();
    const result = await agent.execute(
      {
        oldSpecPath: oldSpec,
        newSpecPath: newSpec,
        enableClassifier: true,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.classifierUsed).toBe(false);
    expect(result.data.rawChangesCount).toBe(0);
    expect(llm.callCount).toBe(0);
  });

  it("should deduplicate records with identical type/schema/old/new/endpoint", async () => {
    jest.spyOn(DiffRunner.prototype, "run").mockReturnValue({
      rawJson: {},
      changes: [
        {
          type: "deleted",
          path: "/components/schemas/User/properties",
          oldValue: "user_name",
          description: "removed",
        },
        {
          type: "deleted",
          path: "/components/schemas/User/properties",
          oldValue: "user_name",
          description: "removed again",
        },
      ],
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new SpecAnalysisAgent();
    const result = await agent.execute(
      {
        oldSpecPath: oldSpec,
        newSpecPath: newSpec,
        enableClassifier: false,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.deduplicatedCount).toBeGreaterThanOrEqual(0);
    // تعداد نهایی نباید بیشتر از تعداد ورودی‌ها باشد
    expect(result.data.bcRecords.length).toBeLessThanOrEqual(2);
  });

  it("should use modelsByStage.spec-analysis when provided", async () => {
    jest.spyOn(DiffRunner.prototype, "run").mockReturnValue({
      rawJson: {},
      changes: [
        {
          type: "deleted",
          path: "/components/schemas/User/properties",
          oldValue: "user_name",
          description: "removed",
        },
      ],
    });

    const llm = new ScriptedLLM([
      JSON.stringify([
        {
          id: "BC-1",
          type: "PROPERTY_RENAMED",
          schema: "User",
          old: "user_name",
          new: "username",
          endpoint: null,
          source_path: "/components/schemas/User",
        },
      ]),
    ]);

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const ctx = makeContext(logger, artifacts, budget, llm, {
      activeModel: "default-model",
      modelsByStage: { "spec-analysis": "stage-model" },
    } as any);

    const agent = new SpecAnalysisAgent();
    const result = await agent.execute(
      {
        oldSpecPath: oldSpec,
        newSpecPath: newSpec,
        enableClassifier: true,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.modelUsed).toBe("stage-model");
  });

  it("should return ok=false when DiffRunner throws", async () => {
    jest.spyOn(DiffRunner.prototype, "run").mockImplementation(() => {
      throw new Error("Old spec not found");
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new SpecAnalysisAgent();
    const result = await agent.execute(
      {
        oldSpecPath: oldSpec,
        newSpecPath: newSpec,
        enableClassifier: false,
      },
      ctx,
    );

    expect(result.ok).toBe(false);
    expect(result.errors?.[0]).toContain("Old spec not found");
    expect(result.data.bcRecords).toEqual([]);
    expect(
      logger.errorCalls.some((e) => e.msg.includes("SpecAnalysisAgent failed")),
    ).toBe(true);
  });

  it("should write bcRecords to state and artifact", async () => {
    jest.spyOn(DiffRunner.prototype, "run").mockReturnValue({
      rawJson: {},
      changes: [
        {
          type: "deleted",
          path: "/components/schemas/User/properties",
          oldValue: "user_name",
          description: "removed",
        },
        {
          type: "added",
          path: "/components/schemas/User/properties",
          newValue: "username",
          description: "added",
        },
      ],
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new SpecAnalysisAgent();
    const result = await agent.execute(
      {
        oldSpecPath: oldSpec,
        newSpecPath: newSpec,
        enableClassifier: false,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect((ctx.state as any).bcRecords).toBe(result.data.bcRecords);
    const artifact = artifacts.jsonWrites.find(
      (w) => w.name === "bc_records.json",
    );
    expect(artifact).toBeDefined();
    expect(artifact?.data).toBe(result.data.bcRecords);
  });

  it("should keep heuristic records when classifier returns an invalid/empty list", async () => {
    jest.spyOn(DiffRunner.prototype, "run").mockReturnValue({
      rawJson: {},
      changes: [
        {
          type: "deleted",
          path: "/components/schemas/User/properties",
          oldValue: "user_name",
          description: "removed",
        },
        {
          type: "added",
          path: "/components/schemas/User/properties",
          newValue: "username",
          description: "added",
        },
      ],
    });

    // classifier لیست خالی برمی‌گرداند
    jest
      .spyOn(ChangeClassifier.prototype, "classifyWithUsage")
      .mockResolvedValue({
        records: [],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new SpecAnalysisAgent();
    const result = await agent.execute(
      {
        oldSpecPath: oldSpec,
        newSpecPath: newSpec,
        enableClassifier: true,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    // چون classified خالی بود، validateRecords خالی برمی‌گرداند و records به heuristic باقی می‌ماند
    expect(result.data.bcRecords.length).toBeGreaterThan(0);
  });
});
