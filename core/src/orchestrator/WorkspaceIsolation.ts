import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type { ExecutionIsolationMode } from "./OrchestratorTypes.js";
import type { Logger } from "../kernel/Logger.js";
import { execFileSync } from "child_process";

export interface IsolationContext {
  workingRepoPath: string;
  modeUsed: ExecutionIsolationMode;
  branchName?: string;
  cleanup: () => void;
}

export interface IsolationOptions {
  sourceRepoPath: string;
  runId: string;
  runArtifactsDir: string;
  executionIsolation?: ExecutionIsolationMode;
  preserveWorkspace?: boolean;
  logger: Logger;
}

export function createIsolationContext(
  options: IsolationOptions,
): IsolationContext {
  const { sourceRepoPath, runId, runArtifactsDir, preserveWorkspace, logger } =
    options;
  const requestedMode: ExecutionIsolationMode =
    options.executionIsolation ?? "none";
  const resolvedSource = path.resolve(sourceRepoPath);
  const keepWorkspace =
    preserveWorkspace ??
    (requestedMode === "git-branch" || requestedMode === "persistent-copy");

  if (requestedMode === "none") {
    return {
      workingRepoPath: resolvedSource,
      modeUsed: "none",
      cleanup: () => {},
    };
  }

  const gitDir = path.join(resolvedSource, ".git");
  if (requestedMode === "git-branch" && fs.existsSync(gitDir)) {
    const branchName = `apar/${runId}`;
    const originalBranch = execFileSync(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: resolvedSource, stdio: "pipe" },
    )
      .toString("utf8")
      .trim();
    try {
      execFileSync("git", ["checkout", "-b", branchName], {
        cwd: resolvedSource,
        stdio: "pipe",
      });
      return {
        workingRepoPath: resolvedSource,
        modeUsed: "git-branch",
        branchName,
        cleanup: () => {
          if (keepWorkspace) return;
          try {
            if (originalBranch && originalBranch !== "HEAD") {
              execFileSync("git", ["checkout", originalBranch], {
                cwd: resolvedSource,
                stdio: "pipe",
              });
            }
          } catch {}
        },
      };
    } catch (err) {
      logger.warn(
        "isolation",
        `git-branch fallback to persistent-copy: ${getErrorMessage(err)}`,
      );
    }
  }

  if (requestedMode === "persistent-copy") {
    const workspaceDir = path.join(runArtifactsDir, "workspace");
    copyDirRecursive(resolvedSource, workspaceDir);
    return {
      workingRepoPath: workspaceDir,
      modeUsed: "persistent-copy",
      cleanup: () => {
        if (!keepWorkspace) {
          fs.rmSync(runArtifactsDir, { recursive: true, force: true });
        }
      },
    };
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apar-iso-"));
  const targetDir = path.join(tempRoot, "repo");

  if (requestedMode === "git-worktree" && fs.existsSync(gitDir)) {
    try {
      execFileSync("git", ["worktree", "add", "--detach", targetDir, "HEAD"], {
        cwd: resolvedSource,
        stdio: "pipe",
      });
      return {
        workingRepoPath: targetDir,
        modeUsed: "git-worktree",
        cleanup: () => {
          if (keepWorkspace) return;
          try {
            execFileSync("git", ["worktree", "remove", "--force", targetDir], {
              cwd: resolvedSource,
              stdio: "pipe",
            });
          } catch {}
          fs.rmSync(tempRoot, { recursive: true, force: true });
        },
      };
    } catch (err) {
      logger.warn(
        "isolation",
        `git-worktree fallback to temp-copy: ${getErrorMessage(err)}`,
      );
    }
  }

  copyDirRecursive(resolvedSource, targetDir);
  return {
    workingRepoPath: targetDir,
    modeUsed: "temp-copy",
    cleanup: () => {
      if (!keepWorkspace) {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    },
  };
}

export function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

export function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
