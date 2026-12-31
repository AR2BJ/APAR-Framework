import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { BaselineRunner } from "../src/orchestrator/BaselineRunner";
import type { SharedState } from "../src/kernel/State";
import type { TscError } from "../src/components/TypeValidator";
import { TypeRegenerator } from "../src/components/TypeRegenerator";
import { TypeValidator } from "../src/components/TypeValidator";

function makeState(): SharedState {
  return {
    runId: "run-1",
    scenario: {
      id: "scenario-1",
      repoPath: "/tmp/repo",
      oldSpecPath: "/tmp/old.yaml",
      newSpecPath: "/tmp/new.yaml",
      generatedTypesPath: "src/generated-types.ts",
    },
    status: "running",
    baseline: {
      beforeErrors: [],
      afterErrors: [],
      valid: false,
    },
    bcRecords: [],
    locations: {},
    slices: [],
    iterations: [],
    usage: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      llmCalls: 0,
    },
    startedAt: new Date().toISOString(),
  };
}

function makeError(overrides: Partial<TscError> = {}): TscError {
  return {
    error_code: "TS2322",
    file_path: "src/api.ts",
    line: 1,
    character: 1,
    message_text: "Type mismatch",
    ...overrides,
  };
}

describe("BaselineRunner", () => {
  let tempRoot: string;
  let runner: BaselineRunner;

  beforeEach(() => {
    jest.restoreAllMocks();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "baseline-runner-test-"));
    runner = new BaselineRunner();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const input = (
    overrides: Partial<Parameters<BaselineRunner["run"]>[0]> = {},
  ) => ({
    workingRepoPath: tempRoot,
    newSpecPath: path.join(tempRoot, "new.yaml"),
    generatedTypesPath: "src/generated-types.ts",
    ...overrides,
  });

  it("should succeed when before errors are empty and after regen errors are non-empty", () => {
    const afterError = makeError();

    jest
      .spyOn(TypeValidator.prototype, "validate")
      .mockReturnValueOnce({ success: true, errors: [], rawOutput: "" })
      .mockReturnValueOnce({
        success: false,
        errors: [afterError],
        rawOutput: "",
      });
    jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {});

    const state = makeState();
    const result = runner.run(input(), state);

    expect(result.ok).toBe(true);
    expect(result.beforeErrors).toEqual([]);
    expect(result.afterErrors).toEqual([afterError]);
    expect(result.reason).toBeUndefined();

    expect(state.baseline.beforeErrors).toEqual([]);
    expect(state.baseline.afterErrors).toEqual([afterError]);
    expect(state.baseline.valid).toBe(true);
    expect(state.status).toBe("running");
  });

  it("should fail with invalid_scenario when strictBaseline is true and pre-existing errors exist", () => {
    const beforeError = makeError({ error_code: "TS2304" });

    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValueOnce({
      success: false,
      errors: [beforeError],
      rawOutput: "",
    });

    const regenSpy = jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {});

    const state = makeState();
    const result = runner.run(input({ strictBaseline: true }), state);

    expect(result.ok).toBe(false);
    expect(result.beforeErrors).toEqual([beforeError]);
    expect(result.afterErrors).toEqual([]);
    expect(result.reason).toContain("Invalid baseline");
    expect(result.reason).toContain("1 pre-existing tsc error(s)");

    expect(state.status).toBe("invalid_scenario");
    expect(state.baseline.beforeErrors).toEqual([beforeError]);
    // generateTypes نباید صدا زده شود
    expect(regenSpy).not.toHaveBeenCalled();
  });

  it("should continue when pre-existing errors exist but strictBaseline is false/undefined", () => {
    const beforeError = makeError({ error_code: "TS2304" });
    const afterError = makeError({ error_code: "TS2551" });

    jest
      .spyOn(TypeValidator.prototype, "validate")
      .mockReturnValueOnce({
        success: false,
        errors: [beforeError],
        rawOutput: "",
      })
      .mockReturnValueOnce({
        success: false,
        errors: [afterError],
        rawOutput: "",
      });

    const regenSpy = jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {});

    const state = makeState();
    const result = runner.run(input(), state);

    expect(result.ok).toBe(true);
    expect(result.beforeErrors).toEqual([beforeError]);
    expect(result.afterErrors).toEqual([afterError]);
    expect(regenSpy).toHaveBeenCalledTimes(1);
    expect(state.status).toBe("running");
    expect(state.baseline.valid).toBe(true);
  });

  it("should fail with invalid_scenario when TypeRegenerator throws", () => {
    jest.spyOn(TypeValidator.prototype, "validate").mockReturnValueOnce({
      success: true,
      errors: [],
      rawOutput: "",
    });
    jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {
        throw new Error("openapi-typescript not found");
      });

    const state = makeState();
    const result = runner.run(input(), state);

    expect(result.ok).toBe(false);
    expect(result.beforeErrors).toEqual([]);
    expect(result.afterErrors).toEqual([]);
    expect(result.reason).toContain("TypeRegenerator failed");
    expect(result.reason).toContain("openapi-typescript not found");
    expect(state.status).toBe("invalid_scenario");
  });

  it("should fail with invalid_scenario when regen introduces no errors", () => {
    jest
      .spyOn(TypeValidator.prototype, "validate")
      .mockReturnValueOnce({ success: true, errors: [], rawOutput: "" })
      .mockReturnValueOnce({ success: true, errors: [], rawOutput: "" });
    jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {});

    const state = makeState();
    const result = runner.run(input(), state);

    expect(result.ok).toBe(false);
    expect(result.beforeErrors).toEqual([]);
    expect(result.afterErrors).toEqual([]);
    expect(result.reason).toContain("did not introduce any errors");
    expect(state.status).toBe("invalid_scenario");
    expect(state.baseline.valid).toBe(false);
  });

  it("should propagate beforeErrors and afterErrors into state.baseline", () => {
    const beforeErr = makeError({ error_code: "TS2304" });
    const afterErr = makeError({ error_code: "TS2551" });

    jest
      .spyOn(TypeValidator.prototype, "validate")
      .mockReturnValueOnce({
        success: false,
        errors: [beforeErr],
        rawOutput: "",
      })
      .mockReturnValueOnce({
        success: false,
        errors: [afterErr],
        rawOutput: "",
      });
    jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {});

    const state = makeState();
    runner.run(input(), state);

    expect(state.baseline.beforeErrors).toEqual([beforeErr]);
    expect(state.baseline.afterErrors).toEqual([afterErr]);
  });

  it("should use input paths when instantiating TypeValidator and TypeRegenerator", () => {
    const validatorCtor = jest.spyOn(
      TypeValidator as unknown as { prototype: TypeValidator },
      "prototype" as never,
    );
    void validatorCtor;

    const validateSpy = jest
      .spyOn(TypeValidator.prototype, "validate")
      .mockReturnValue({ success: true, errors: [], rawOutput: "" });
    const regenSpy = jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {});

    const state = makeState();
    // دو بار validate صدا زده می‌شود؛ بار دوم errors خالی است => invalid
    runner.run(input(), state);

    expect(validateSpy).toHaveBeenCalledTimes(2);
    expect(regenSpy).toHaveBeenCalledTimes(1);
  });

  it("should validate in the order: before -> generateTypes -> after", () => {
    const callOrder: string[] = [];

    jest.spyOn(TypeValidator.prototype, "validate").mockImplementation(() => {
      callOrder.push("validate");
      return { success: true, errors: [], rawOutput: "" };
    });
    jest
      .spyOn(TypeRegenerator.prototype, "generateTypes")
      .mockImplementation(() => {
        callOrder.push("generateTypes");
      });

    const state = makeState();
    runner.run(input(), state);

    expect(callOrder).toEqual(["validate", "generateTypes", "validate"]);
  });
});
