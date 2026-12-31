import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type {
  LLMMessage,
  LLMProvider,
  LLMResponse,
} from "../src/llm/LLMProvider";

import type { AgentContext } from "../src/kernel/Agent";
import type { BCRecord } from "../src/components/RecordValidator";
import { TestRunner } from "../src/components/TestRunner";
import { TypeValidator } from "../src/components/TypeValidator";
import { VerificationAgent } from "../src/agents/VerificationAgent";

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
  public iterationWrites: Array<{ iter: number; name: string; data: unknown }> =
    [];
  writeIterationArtifact(iter: number, name: string, data: unknown): void {
    this.iterationWrites.push({ iter, name, data });
  }
  writeJson(): void {}
}

class FakeBudget {
  public allowed = true;
  public usages: Array<{
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    llmCalls: number;
  }> = [];

  check(): { allowed: boolean; reason?: string } {
    return this.allowed
      ? { allowed: true }
      : { allowed: false, reason: "budget exceeded" };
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
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    };
  }
}

describe("VerificationAgent", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "verification-test-"));
    fs.mkdirSync(path.join(tempRoot, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tempRoot, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { target: "ES2020", module: "CommonJS", strict: true },
        include: ["src/**/*"],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tempRoot, "src", "api.ts"),
      "export const x: number = 1;\n",
      "utf8",
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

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

  it("should verify successfully when tsc passes and tests are disabled", async () => {
    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValue({
      success: true,
      errors: [],
      rawOutput: "",
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new VerificationAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.tscSuccess).toBe(true);
    expect(result.data.tscErrors).toEqual([]);
    expect(result.data.verified).toBe(true);
    expect(result.data.testsEnabled).toBe(false);
    expect(result.data.testsPassed).toBe(true);
    expect(result.data.interpreterTokensUsed).toBe(0);
    expect(llm.callCount).toBe(0);
    expect(artifacts.iterationWrites.some((w) => w.name === "tsc.txt")).toBe(
      true,
    );
  });

  it("should mark verified=false when tsc fails and run ErrorInterpreter when enabled", async () => {
    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValue({
      success: false,
      errors: [
        {
          error_code: "TS2551",
          file_path: "src/api.ts",
          line: 1,
          character: 1,
          message_text: "Property user_name does not exist",
        },
      ],
      rawOutput: "",
    });

    const llm = new ScriptedLLM([
      JSON.stringify({
        summary: "Property mismatch",
        groups: [
          {
            bc_id: "BC-1",
            error_codes: ["TS2551"],
            files: ["src/api.ts"],
            suggested_fix: "Use username",
          },
        ],
      }),
    ]);

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new VerificationAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
        enableErrorInterpreter: true,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.tscSuccess).toBe(false);
    expect(result.data.verified).toBe(false);
    expect(result.data.interpretedFeedback).toBeDefined();
    expect(result.data.interpretedFeedback?.summary).toBe("Property mismatch");
    expect(result.data.interpreterTokensUsed).toBe(30);
    expect(llm.callCount).toBe(1);

    // بودجه و state به‌روزرسانی شده‌اند
    expect(budget.usages).toHaveLength(1);
    expect(budget.usages[0]).toEqual({
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
      llmCalls: 1,
    });
    expect((ctx.state as any).usage.totalTokens).toBe(30);
    expect((ctx.state as any).usage.llmCalls).toBe(1);
  });

  it("should not call ErrorInterpreter when enableErrorInterpreter is false", async () => {
    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValue({
      success: false,
      errors: [
        {
          error_code: "TS2551",
          file_path: "src/api.ts",
          line: 1,
          character: 1,
          message_text: "Property user_name does not exist",
        },
      ],
      rawOutput: "",
    });

    const llm = new ScriptedLLM([]);
    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new VerificationAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
        enableErrorInterpreter: false,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.verified).toBe(false);
    expect(llm.callCount).toBe(0);
    expect(result.data.interpretedFeedback).toBeUndefined();
    expect(result.data.rawErrorSummary).toContain("TS2551");
  });

  it("should not call ErrorInterpreter when budget is exhausted", async () => {
    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValue({
      success: false,
      errors: [
        {
          error_code: "TS2551",
          file_path: "src/api.ts",
          line: 1,
          character: 1,
          message_text: "Property user_name does not exist",
        },
      ],
      rawOutput: "",
    });

    const llm = new ScriptedLLM([]);
    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    budget.allowed = false;
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new VerificationAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
        enableErrorInterpreter: true,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.verified).toBe(false);
    expect(llm.callCount).toBe(0);
    expect(result.data.rawErrorSummary).toContain("TS2551");
  });

  it("should run tests when enabled and mark verified when tests pass", async () => {
    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValue({
      success: true,
      errors: [],
      rawOutput: "",
    });
    jest.spyOn(TestRunner.prototype, "run").mockReturnValue({
      success: true,
      exitCode: 0,
      output: "PASS",
      durationMs: 10,
      command: "npm test",
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new VerificationAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
        enableTestRunner: true,
        testCommand: "npm test",
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.testsEnabled).toBe(true);
    expect(result.data.testsPassed).toBe(true);
    expect(result.data.verified).toBe(true);
    expect(result.data.testResult?.success).toBe(true);
    expect(artifacts.iterationWrites.some((w) => w.name === "test.txt")).toBe(
      true,
    );
  });

  it("should mark tests as not passed when TestRunner reports skipped", async () => {
    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValue({
      success: true,
      errors: [],
      rawOutput: "",
    });
    jest.spyOn(TestRunner.prototype, "run").mockReturnValue({
      success: true,
      skipped: true,
      exitCode: 0,
      output: "SKIPPED",
      durationMs: 1,
      command: "npm test",
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new VerificationAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
        enableTestRunner: true,
        testCommand: "npm test",
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.testsEnabled).toBe(true);
    expect(result.data.testsPassed).toBe(false);
    expect(result.data.verified).toBe(false);
    expect(logger.warnCalls.some((w) => w.msg.includes("skipped"))).toBe(true);
    expect(result.meta.warnings).toBeDefined();
  });

  it("should build test failure summary when tsc passes but tests fail", async () => {
    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValue({
      success: true,
      errors: [],
      rawOutput: "",
    });
    jest.spyOn(TestRunner.prototype, "run").mockReturnValue({
      success: false,
      exitCode: 1,
      output: "FAIL src/api.test.ts",
      durationMs: 12,
      command: "npm test",
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new VerificationAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
        enableTestRunner: true,
        testCommand: "npm test",
        enableErrorInterpreter: true,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.verified).toBe(false);
    expect(result.data.testsPassed).toBe(false);
    expect(result.data.rawErrorSummary).toContain("Regression tests failed");
    expect(result.data.rawErrorSummary).toContain("FAIL src/api.test.ts");
    // وقتی tsc موفق و تست ناموفق است، ErrorInterpreter نباید صدا زده شود
    expect(llm.callCount).toBe(0);
  });

  it("should use modelsByStage.verification when provided", async () => {
    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValue({
      success: false,
      errors: [
        {
          error_code: "TS2551",
          file_path: "src/api.ts",
          line: 1,
          character: 1,
          message_text: "Property user_name does not exist",
        },
      ],
      rawOutput: "",
    });

    const llm = new ScriptedLLM([JSON.stringify({ summary: "s", groups: [] })]);
    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const ctx = makeContext(logger, artifacts, budget, llm, {
      activeModel: "default-model",
      modelsByStage: { verification: "stage-model" },
    } as any);

    const agent = new VerificationAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
        enableErrorInterpreter: true,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.modelUsed).toBe("stage-model");
  });

  it("should return ok=false when an unexpected error occurs", async () => {
    jest.spyOn(TypeValidator.prototype, "validate").mockImplementation(() => {
      throw new Error("tsc crashed");
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new VerificationAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
      },
      ctx,
    );

    expect(result.ok).toBe(false);
    expect(result.errors?.[0]).toContain("tsc crashed");
    expect(result.data.verified).toBe(false);
    expect(result.data.tscSuccess).toBe(false);
    expect(
      logger.errorCalls.some((e) => e.msg.includes("VerificationAgent failed")),
    ).toBe(true);
  });

  it("should truncate rawErrorSummary to 20 errors when interpreter is disabled", async () => {
    const errors = Array.from({ length: 25 }, (_, i) => ({
      error_code: "TS2551",
      file_path: `src/file${i}.ts`,
      line: i + 1,
      character: 1,
      message_text: `error ${i}`,
    }));

    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValue({
      success: false,
      errors,
      rawOutput: "",
    });

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const budget = new FakeBudget();
    const llm = new ScriptedLLM([]);
    const ctx = makeContext(logger, artifacts, budget, llm);

    const agent = new VerificationAgent();
    const result = await agent.execute(
      {
        iteration: 1,
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
        enableErrorInterpreter: false,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    const lines = (result.data.rawErrorSummary ?? "").split("\n");
    expect(lines).toHaveLength(20);
  });
});
