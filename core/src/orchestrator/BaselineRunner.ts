import type { SharedState } from "../kernel/State.js";
import { TypeRegenerator } from "../components/TypeRegenerator.js";
import { TypeValidator, type TscError } from "../components/TypeValidator.js";
import { getErrorMessage } from "./WorkspaceIsolation.js";

export interface BaselineRunInput {
  workingRepoPath: string;
  newSpecPath: string;
  generatedTypesPath: string;
  strictBaseline?: boolean;
}

export interface BaselineRunResult {
  ok: boolean;
  beforeErrors: TscError[];
  afterErrors: TscError[];
  reason?: string;
}

export class BaselineRunner {
  public run(input: BaselineRunInput, state: SharedState): BaselineRunResult {
    const regenerator = new TypeRegenerator(
      input.workingRepoPath,
      input.newSpecPath,
      input.generatedTypesPath,
    );
    const typeValidator = new TypeValidator(input.workingRepoPath);

    const baselineBefore = typeValidator.validate();
    state.baseline.beforeErrors = baselineBefore.errors;
    if (baselineBefore.errors.length > 0 && input.strictBaseline) {
      state.status = "invalid_scenario";
      return {
        ok: false,
        beforeErrors: baselineBefore.errors,
        afterErrors: [],
        reason: `Invalid baseline: ${baselineBefore.errors.length} pre-existing tsc error(s)`,
      };
    }

    try {
      regenerator.generateTypes();
    } catch (err) {
      state.status = "invalid_scenario";
      return {
        ok: false,
        beforeErrors: baselineBefore.errors,
        afterErrors: [],
        reason: `TypeRegenerator failed: ${getErrorMessage(err)}`,
      };
    }

    const baselineAfter = typeValidator.validate();
    state.baseline.afterErrors = baselineAfter.errors;
    state.baseline.valid = baselineAfter.errors.length > 0;
    if (baselineAfter.errors.length === 0) {
      state.status = "invalid_scenario";
      return {
        ok: false,
        beforeErrors: baselineBefore.errors,
        afterErrors: baselineAfter.errors,
        reason: "TypeRegenerator did not introduce any errors (no scenario)",
      };
    }

    return {
      ok: true,
      beforeErrors: baselineBefore.errors,
      afterErrors: baselineAfter.errors,
    };
  }
}
