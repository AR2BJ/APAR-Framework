import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { LLMMessage, LLMProvider, LLMResponse } from "../src/llm/LLMProvider";
import {
  Orchestrator,
  OrchestratorConfig,
} from "../src/orchestrator/Orchestrator";

import { MockLLMProvider } from "../src/llm/MockLLMProvider";

class ScriptedPatchLLM implements LLMProvider {
  public callCount = 0;

  constructor(private readonly patchContent: string) {}

  async chat(_messages: LLMMessage[]): Promise<LLMResponse> {
    this.callCount++;
    return {
      content: JSON.stringify({
        patch: this.patchContent,
        explanation: "Update property reference",
      }),
      usage: { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25 },
    };
  }
}

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function writeMinimalSampleApi(repoPath: string): void {
  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoPath, "src", "api.ts"),
    "export const getUser = (u: { user_name: string }) => u.user_name;\n",
    "utf8",
  );
}

describe("Orchestrator", () => {
  const fixtureDir = path.resolve(__dirname, "../data/scenarios/test");
  const sourceRepoPath = path.join(fixtureDir, "client-repo");
  const oldSpecPath = path.join(fixtureDir, "sample-openapi-old.yaml");
  const newSpecPath = path.join(fixtureDir, "sample-openapi-new.yaml");

  let tempRoot: string;
  let tempRepoPath: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orchestrator-test-"));
    tempRepoPath = path.join(tempRoot, "client-repo");

    if (fs.existsSync(sourceRepoPath)) {
      copyDirRecursive(sourceRepoPath, tempRepoPath);
    } else {
      writeMinimalSampleApi(tempRepoPath);
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("should run the pipeline on an isolated repo copy and record iteration details", async () => {
    const { TypeRegenerator } = require("../src/components/TypeRegenerator");
    const { TypeValidator } = require("../src/components/TypeValidator");

    jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {
        const outFile = path.join(tempRepoPath, "src", "generated-types.ts");
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(
          outFile,
          "export interface paths {}\nexport type username = string;\n",
          "utf8",
        );
      });

    const tsError = {
      error_code: "TS2551",
      file_path: "src/api.ts",
      line: 1,
      character: 1,
      message_text: "Property user_name does not exist",
    };

    jest
      .spyOn(TypeValidator.prototype, "validate")
      .mockReturnValueOnce({ success: true, errors: [], rawOutput: "" })
      .mockReturnValue({ success: false, errors: [tsError], rawOutput: "" });

    const config: OrchestratorConfig = {
      repoPath: tempRepoPath,
      oldSpecPath,
      newSpecPath,
      generatedTypesPath: "src/generated-types.ts",
      maxIterations: 2,
      maxTokens: 100_000,
      maxTimeMs: 60_000,
      llmProvider: new MockLLMProvider(),
      enableChangeClassifier: false,
      enableErrorInterpreter: false,
      enableTestRunner: false,
      executionIsolation: "none",
    };

    const result = await new Orchestrator(config).run();

    expect(result.isolationModeUsed).toBe("none");
    expect(result.effectiveRepoPath).toBe(path.resolve(tempRepoPath));
    expect(result.baselineBeforeErrors).toEqual([]);
    expect(result.baselineErrors.length).toBeGreaterThan(0);
    expect(result.bcRecords.length).toBeGreaterThan(0);
    expect(result.totalIterations).toBeGreaterThan(0);
    expect(result.totalIterations).toBeLessThanOrEqual(2);
    expect(result.totalDurationMs).toBeGreaterThanOrEqual(0);
    expect(result.iterations.length).toBe(result.totalIterations);
    expect(result.iterations[0].patchGuardResult).toBeDefined();
  }, 120_000);

  it("should isolate execution with temp-copy and leave source repo untouched", async () => {
    const originalApiPath = path.join(tempRepoPath, "src", "api.ts");
    const originalContent = fs.readFileSync(originalApiPath, "utf8");

    const { TypeRegenerator } = require("../src/components/TypeRegenerator");
    const { TypeValidator } = require("../src/components/TypeValidator");

    jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {});

    const tsError = {
      error_code: "TS2551",
      file_path: "src/api.ts",
      line: 1,
      character: 1,
      message_text: "Property user_name does not exist",
    };

    jest
      .spyOn(TypeValidator.prototype, "validate")
      .mockReturnValueOnce({ success: true, errors: [], rawOutput: "" })
      .mockReturnValue({ success: false, errors: [tsError], rawOutput: "" });

    const patch = [
      "--- a/src/api.ts",
      "+++ b/src/api.ts",
      "@@ -1,1 +1,1 @@",
      "-export const getUser = (u: { user_name: string }) => u.user_name;",
      "+export const getUser = (u: { username: string }) => u.username;",
    ].join("\n");

    const result = await new Orchestrator({
      repoPath: tempRepoPath,
      oldSpecPath,
      newSpecPath,
      generatedTypesPath: "src/generated-types.ts",
      maxIterations: 1,
      maxTokens: 10_000,
      maxTimeMs: 30_000,
      llmProvider: new ScriptedPatchLLM(patch),
      enableErrorInterpreter: false,
      enableTestRunner: false,
      executionIsolation: "temp-copy",
    }).run();

    expect(result.isolationModeUsed).toBe("temp-copy");
    expect(result.effectiveRepoPath).not.toBe(path.resolve(tempRepoPath));
    expect(fs.existsSync(result.effectiveRepoPath)).toBe(false);
    expect(fs.readFileSync(originalApiPath, "utf8")).toBe(originalContent);
  });

  it("should extract multi-line edits preserving context lines from unified diff", () => {
    const orchestrator = new Orchestrator({
      repoPath: tempRepoPath,
      oldSpecPath,
      newSpecPath,
      generatedTypesPath: "src/generated-types.ts",
      maxIterations: 1,
      maxTokens: 10_000,
      maxTimeMs: 10_000,
    });

    const patch = [
      "--- a/src/api.ts",
      "+++ b/src/api.ts",
      "@@ -1,3 +1,3 @@",
      " import { User } from './types';",
      "-export const getName = (u: User) => u.user_name;",
      "+export const getName = (u: User) => u.username;",
      " export const ping = () => 'ok';",
    ].join("\n");

    const edits = (
      orchestrator as unknown as {
        extractEdits: (
          p: { patch: string },
          locs: Map<string, unknown[]>,
        ) => Array<{ file: string; search: string; replace: string }>;
      }
    ).extractEdits({ patch }, new Map());

    expect(edits).toEqual([
      {
        file: "src/api.ts",
        search:
          " import { User } from './types';\nexport const getName = (u: User) => u.user_name;\n export const ping = () => 'ok';".replace(
            /^ /gm,
            "",
          ),
        replace:
          "import { User } from './types';\nexport const getName = (u: User) => u.username;\nexport const ping = () => 'ok';",
      },
    ]);
  });

  it("should extract new file and deleted file edits from unified diff headers", () => {
    const orchestrator = new Orchestrator({
      repoPath: tempRepoPath,
      oldSpecPath,
      newSpecPath,
      generatedTypesPath: "src/generated-types.ts",
      maxIterations: 1,
      maxTokens: 10_000,
      maxTimeMs: 10_000,
    });

    const patch = [
      "--- /dev/null",
      "+++ b/src/new-client.ts",
      "@@ -0,0 +1,1 @@",
      "+export const version = 2;",
      "--- a/src/legacy.ts",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-export const legacy = true;",
    ].join("\n");

    const edits = (
      orchestrator as unknown as {
        extractEdits: (
          p: { patch: string },
          locs: Map<string, unknown[]>,
        ) => Array<{ file: string; search: string; replace: string }>;
      }
    ).extractEdits({ patch }, new Map());

    expect(edits).toEqual([
      {
        file: "src/new-client.ts",
        search: "",
        replace: "export const version = 2;",
      },
      {
        file: "src/legacy.ts",
        search: "export const legacy = true;",
        replace: "",
      },
    ]);
  });

  it("should fail fast with a clear reason if TypeRegenerator throws", async () => {
    const config: OrchestratorConfig = {
      repoPath: tempRepoPath,
      oldSpecPath,
      newSpecPath: path.join(tempRoot, "missing-openapi.yaml"),
      generatedTypesPath: "src/generated-types.ts",
      maxIterations: 1,
      maxTokens: 10_000,
      maxTimeMs: 10_000,
      llmProvider: new MockLLMProvider(),
    };

    const result = await new Orchestrator(config).run();

    expect(result.success).toBe(false);
    expect(result.reason).toContain("TypeRegenerator failed");
    expect(result.totalIterations).toBe(0);
  });

  it("should fail fast when strictBaseline is true and pre-regen errors exist", async () => {
    const { TypeValidator } = require("../src/components/TypeValidator");
    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValueOnce({
      success: false,
      errors: [
        {
          error_code: "TS2304",
          file_path: "src/api.ts",
          line: 1,
          character: 1,
          message_text: "Cannot find name foo",
        },
      ],
      rawOutput: "",
    });

    const config: OrchestratorConfig = {
      repoPath: tempRepoPath,
      oldSpecPath,
      newSpecPath,
      generatedTypesPath: "src/generated-types.ts",
      maxIterations: 1,
      maxTokens: 10_000,
      maxTimeMs: 10_000,
      strictBaseline: true,
    };

    const result = await new Orchestrator(config).run();

    expect(result.success).toBe(false);
    expect(result.reason).toContain("Invalid baseline");
    expect(result.baselineBeforeErrors.length).toBe(1);
    expect(result.totalIterations).toBe(0);
  });

  it("should not treat skipped tests as passing when enableTestRunner is true", async () => {
    const { TypeRegenerator } = require("../src/components/TypeRegenerator");
    const { DiffRunner } = require("../src/components/DiffRunner");
    const { TypeValidator } = require("../src/components/TypeValidator");
    const { TestRunner } = require("../src/components/TestRunner");

    jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {});
    jest.spyOn(DiffRunner.prototype, "run").mockReturnValue({
      rawJson: {},
      changes: [],
    });

    const tscError = {
      error_code: "TS2551",
      file_path: "src/api.ts",
      line: 1,
      character: 1,
      message_text: "Property user_name does not exist",
    };

    jest
      .spyOn(TypeValidator.prototype, "validate")
      .mockReturnValueOnce({ success: true, errors: [], rawOutput: "" })
      .mockReturnValueOnce({
        success: false,
        errors: [tscError],
        rawOutput: "",
      })
      .mockReturnValue({ success: true, errors: [], rawOutput: "" });

    jest.spyOn(TestRunner.prototype, "run").mockReturnValue({
      success: true,
      skipped: true,
      exitCode: 0,
      output: "SKIPPED",
      durationMs: 1,
      command: "npm test",
    });

    const result = await new Orchestrator({
      repoPath: tempRepoPath,
      oldSpecPath,
      newSpecPath,
      generatedTypesPath: "src/generated-types.ts",
      maxIterations: 1,
      maxTokens: 10_000,
      maxTimeMs: 30_000,
      enableTestRunner: true,
      testCommand: "npm test",
    }).run();

    expect(result.success).toBe(false);
    expect(result.iterations.length).toBeGreaterThan(0);
    expect(result.iterations[0]?.testResult?.skipped).toBe(true);
  });

  it("should pass regression feedback when enableTestRunner is true and tests fail after tsc passes", async () => {
    fs.writeFileSync(
      path.join(tempRepoPath, "package.json"),
      JSON.stringify({ name: "temp-repo", scripts: { test: "exit 1" } }),
      "utf8",
    );
    writeMinimalSampleApi(tempRepoPath);

    const { TypeRegenerator } = require("../src/components/TypeRegenerator");
    const { DiffRunner } = require("../src/components/DiffRunner");
    const { TypeValidator } = require("../src/components/TypeValidator");
    const { TestRunner } = require("../src/components/TestRunner");

    jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {});
    jest.spyOn(DiffRunner.prototype, "run").mockReturnValue({
      rawJson: {},
      changes: [
        {
          type: "deleted",
          path: "/components/schemas/User/properties",
          oldValue: "user_name",
          description: "removed user_name",
        },
      ],
    });

    const tscError = {
      error_code: "TS2551",
      file_path: "src/api.ts",
      line: 1,
      character: 1,
      message_text: "Property user_name does not exist",
    };

    const validateSpy = jest
      .spyOn(TypeValidator.prototype, "validate")
      .mockReturnValueOnce({
        success: false,
        errors: [tscError],
        rawOutput: "",
      })
      .mockReturnValueOnce({
        success: false,
        errors: [tscError],
        rawOutput: "",
      })
      .mockReturnValueOnce({
        success: false,
        errors: [tscError],
        rawOutput: "",
      })
      .mockReturnValueOnce({ success: true, errors: [], rawOutput: "" });

    const testSpy = jest.spyOn(TestRunner.prototype, "run").mockReturnValue({
      success: false,
      exitCode: 1,
      output: "FAIL src/api.test.ts",
      durationMs: 12,
      command: "npm test",
    });

    const patch = [
      "--- a/src/api.ts",
      "+++ b/src/api.ts",
      "@@ -1,1 +1,1 @@",
      "-export const getUser = (u: { user_name: string }) => u.user_name;",
      "+export const getUser = (u: { username: string }) => u.username;",
    ].join("\n");

    const config: OrchestratorConfig = {
      repoPath: tempRepoPath,
      oldSpecPath,
      newSpecPath,
      generatedTypesPath: "src/generated-types.ts",
      maxIterations: 1,
      maxTokens: 10_000,
      maxTimeMs: 30_000,
      llmProvider: new ScriptedPatchLLM(patch),
      enableErrorInterpreter: false,
      enableTestRunner: true,
      testCommand: "npm test",
    };

    const result = await new Orchestrator(config).run();

    expect(validateSpy).toHaveBeenCalledTimes(4);
    expect(testSpy).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.iterations[0]?.testResult?.success).toBe(false);
    expect(result.iterations[0]?.applyResult?.applied).toBe(true);
  });
});
