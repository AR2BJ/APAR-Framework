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
      fs.mkdirSync(path.join(tempRepoPath, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tempRepoPath, "src", "api.ts"),
        "export const getUser = (u: { user_name: string }) => u.user_name;\n",
        "utf8",
      );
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

    jest
      .spyOn(TypeValidator.prototype, "validate")
      .mockReturnValueOnce({
        success: true,
        errors: [],
        rawOutput: "",
      })
      .mockReturnValueOnce({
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
      })
      .mockReturnValue({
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
    };

    const orchestrator = new Orchestrator(config);
    const result = await orchestrator.run();

    expect(result).toBeDefined();
    expect(result.bcRecords.length).toBeGreaterThan(0);
    expect(result.totalIterations).toBeGreaterThan(0);
    expect(result.totalIterations).toBeLessThanOrEqual(2);
    expect(result.totalDurationMs).toBeGreaterThanOrEqual(0);
    expect(result.iterations.length).toBe(result.totalIterations);
    expect(result.iterations[0].patchGuardResult).toBeDefined();
  }, 120_000);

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

  it("should pass regression feedback when enableTestRunner is true and tests fail after tsc passes", async () => {
    fs.writeFileSync(
      path.join(tempRepoPath, "package.json"),
      JSON.stringify({ name: "temp-repo", scripts: { test: "exit 1" } }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tempRepoPath, "src", "api.ts"),
      "export const getUser = (u: { user_name: string }) => u.user_name;\n",
      "utf8",
    );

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
      }) // baselineBefore
      .mockReturnValueOnce({
        success: false,
        errors: [tscError],
        rawOutput: "",
      }) // baselineAfter
      .mockReturnValueOnce({
        success: false,
        errors: [tscError],
        rawOutput: "",
      }) // iter 1 tscBefore
      .mockReturnValueOnce({ success: true, errors: [], rawOutput: "" }); // iter 1 tscAfter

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
      maxTimeMs: 10_000,
      llmProvider: new ScriptedPatchLLM(patch),
      enableErrorInterpreter: false,
      enableTestRunner: true,
      testCommand: "npm test",
    };

    const result = await new Orchestrator(config).run();

    expect(validateSpy).toHaveBeenCalledTimes(4);
    expect(testSpy).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.iterations[0].testResult?.success).toBe(false);
    expect(result.iterations[0].applyResult?.applied).toBe(true);
  });
});
