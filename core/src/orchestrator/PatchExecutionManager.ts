import * as fs from "fs";
import * as path from "path";

import type { ArtifactStore } from "../kernel/Artifacts.js";
import type { Logger } from "../kernel/Logger.js";
import {
  PatchApplier,
  type ApplyResult,
  type SearchReplaceEdit,
} from "../components/PatchApplier.js";
import { PatchGuard, type GuardResult } from "../components/PatchGuard.js";
import type { PatchFeedbackInput } from "./OrchestratorTypes.js";
import { getErrorMessage } from "./WorkspaceIsolation.js";

interface FileSnapshotEntry {
  exists: boolean;
  content?: Buffer;
}

export type PatchSnapshot = Map<string, FileSnapshotEntry>;

export interface PatchExecutionOptions {
  rollbackFailedIterations?: boolean;
}

export interface PatchExecutionOutcome {
  ok: boolean;
  snapshot?: PatchSnapshot;
  preGuard: GuardResult;
  postGuard?: GuardResult;
  applyResult?: ApplyResult;
  rolledBack: boolean;
  feedback?: PatchFeedbackInput;
}

export class PatchExecutionManager {
  private readonly patchGuard: PatchGuard;
  private readonly patchApplier: PatchApplier;

  constructor(
    private readonly workingRepoPath: string,
    private readonly logger: Logger,
    private readonly artifacts: ArtifactStore,
  ) {
    this.patchGuard = new PatchGuard();
    this.patchApplier = new PatchApplier(workingRepoPath);
  }

  public resolveRepoFile(
    repoRootPath: string,
    relOrAbs: string,
  ): string | null {
    const repoRoot = path.resolve(repoRootPath);
    const candidate = path.isAbsolute(relOrAbs)
      ? path.resolve(relOrAbs)
      : path.resolve(repoRoot, relOrAbs);
    const rel = path.relative(repoRoot, candidate);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return candidate;
  }

  public captureSnapshot(
    repoRootPath: string,
    edits: SearchReplaceEdit[],
    touchedFiles: string[] = [],
  ): PatchSnapshot {
    const snapshot: PatchSnapshot = new Map();
    for (const rel of new Set([...edits.map((e) => e.file), ...touchedFiles])) {
      const fullPath = this.resolveRepoFile(repoRootPath, rel);
      if (!fullPath || snapshot.has(fullPath)) continue;
      snapshot.set(
        fullPath,
        fs.existsSync(fullPath)
          ? { exists: true, content: fs.readFileSync(fullPath) }
          : { exists: false },
      );
    }
    return snapshot;
  }

  public restoreSnapshot(snapshot: PatchSnapshot): boolean {
    let ok = true;
    for (const [fullPath, entry] of snapshot.entries()) {
      try {
        if (entry.exists && entry.content !== undefined) {
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, entry.content);
        } else if (!entry.exists && fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
        }
      } catch (err) {
        ok = false;
        this.logger.warn(
          "rollback",
          `Rollback failed for ${fullPath}: ${getErrorMessage(err)}`,
        );
      }
    }
    return ok;
  }

  public applyWithGuard(
    iteration: number,
    patchText: string,
    edits: SearchReplaceEdit[],
  ): PatchExecutionOutcome {
    const preGuard = this.patchGuard.checkPatch(patchText);
    if (!preGuard.isValid) {
      this.artifacts.writeIterationArtifact(iteration, "guard.json", {
        preGuard,
      });
      return {
        ok: false,
        preGuard,
        rolledBack: false,
        feedback: { guardViolations: preGuard.violations },
      };
    }

    const snapshot = this.captureSnapshot(this.workingRepoPath, edits);
    const applyResult: ApplyResult =
      edits.length > 0
        ? this.patchApplier.applyEdits(edits)
        : {
            applied: false,
            touchedFiles: [],
            unifiedDiff: patchText,
            errors: ["No structured edits produced by PatchAgent."],
          };

    if (!applyResult.applied) {
      const rolledBack = this.restoreSnapshot(
        this.captureSnapshot(
          this.workingRepoPath,
          edits,
          applyResult.touchedFiles,
        ),
      );
      return {
        ok: false,
        snapshot,
        preGuard,
        applyResult,
        rolledBack,
        feedback: {
          rawErrorSummary: `Patch apply failed:\n${applyResult.errors.join("\n")}`,
        },
      };
    }

    this.artifacts.writeIterationArtifact(
      iteration,
      "applied.diff",
      applyResult.unifiedDiff,
    );

    const postGuard = this.patchGuard.checkPatch(applyResult.unifiedDiff);
    this.artifacts.writeIterationArtifact(iteration, "guard.json", {
      preGuard,
      postGuard,
    });

    if (!postGuard.isValid) {
      const rolledBack = this.restoreSnapshot(snapshot);
      return {
        ok: false,
        snapshot,
        preGuard,
        postGuard,
        applyResult,
        rolledBack,
        feedback: { guardViolations: postGuard.violations },
      };
    }

    return {
      ok: true,
      snapshot,
      preGuard,
      postGuard,
      applyResult,
      rolledBack: false,
    };
  }

  public rollbackIfEnabled(
    snapshot: PatchSnapshot | undefined,
    enabled: boolean,
  ): boolean {
    if (!enabled || !snapshot) return false;
    return this.restoreSnapshot(snapshot);
  }
}
