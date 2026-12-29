import * as fs from "fs";
import * as path from "path";

import { execFileSync } from "child_process";

export type IsolationStrategy = "git-worktree" | "copy";

export interface WorkspaceSpec {
  runId: string;
  scenarioId: string;
  repoPath: string;
  baseCommit?: string;
  workspacesRoot: string; // مثلاً <projectRoot>/workspaces
  runsRoot: string; // مثلاً <projectRoot>/runs
}

export interface PreparedWorkspace {
  strategy: IsolationStrategy;
  workspacePath: string;
  scenarioRunDir: string;
  eventsLogPath: string;
  resultJsonPath: string;
  finalDiffPath: string;
  cleanup: (opts?: { keep?: boolean }) => void;
}

export class WorkspaceManager {
  public prepare(spec: WorkspaceSpec): PreparedWorkspace {
    const scenarioRunDir = path.join(
      spec.runsRoot,
      spec.runId,
      spec.scenarioId,
    );
    const workspacePath = path.join(
      spec.workspacesRoot,
      spec.runId,
      spec.scenarioId,
    );

    fs.mkdirSync(scenarioRunDir, { recursive: true });
    fs.mkdirSync(path.dirname(workspacePath), { recursive: true });

    if (fs.existsSync(workspacePath)) {
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }

    const eventsLogPath = path.join(scenarioRunDir, "events.jsonl");
    const resultJsonPath = path.join(scenarioRunDir, "result.json");
    const finalDiffPath = path.join(scenarioRunDir, "final.diff");

    const strategy = this.tryCreateGitWorktree(
      spec.repoPath,
      workspacePath,
      spec.baseCommit,
    )
      ? "git-worktree"
      : "copy";

    if (strategy === "copy") {
      this.copyRepoFiltered(spec.repoPath, workspacePath);
    }

    const cleanup = (opts?: { keep?: boolean }) => {
      if (opts?.keep) return;
      if (strategy === "git-worktree") {
        try {
          execFileSync(
            "git",
            ["worktree", "remove", "--force", workspacePath],
            { cwd: spec.repoPath, stdio: "pipe" },
          );
          return;
        } catch {
          // fallback به حذف مستقیم دایرکتوری در صورت خطای worktree
        }
      }
      if (fs.existsSync(workspacePath)) {
        fs.rmSync(workspacePath, { recursive: true, force: true });
      }
    };

    return {
      strategy,
      workspacePath,
      scenarioRunDir,
      eventsLogPath,
      resultJsonPath,
      finalDiffPath,
      cleanup,
    };
  }

  public writeFinalDiff(
    prepared: PreparedWorkspace,
    baseRepoPath: string,
    baseCommit?: string,
  ): string {
    let diffText = "";

    if (prepared.strategy === "git-worktree") {
      try {
        const targetRef = baseCommit ? baseCommit : "HEAD";
        diffText = execFileSync("git", ["diff", "--no-color", targetRef], {
          cwd: prepared.workspacePath,
          stdio: "pipe",
          maxBuffer: 8 * 1024 * 1024,
        }).toString("utf8");
      } catch {
        diffText = "";
      }
    } else {
      diffText = this.buildSimpleCopyDiff(baseRepoPath, prepared.workspacePath);
    }

    fs.writeFileSync(prepared.finalDiffPath, diffText, "utf8");
    return diffText;
  }

  private tryCreateGitWorktree(
    repoPath: string,
    workspacePath: string,
    baseCommit?: string,
  ): boolean {
    const gitDir = path.join(repoPath, ".git");
    if (!fs.existsSync(gitDir)) return false;

    try {
      const ref =
        baseCommit && baseCommit.trim().length > 0 ? baseCommit.trim() : "HEAD";
      execFileSync("git", ["worktree", "add", "--detach", workspacePath, ref], {
        cwd: repoPath,
        stdio: "pipe",
      });
      return true;
    } catch {
      return false;
    }
  }

  private copyRepoFiltered(src: string, dest: string): void {
    const ignoredNames = new Set([
      "node_modules",
      ".git",
      "dist",
      "build",
      "coverage",
    ]);

    fs.cpSync(src, dest, {
      recursive: true,
      filter: (sourcePath) => {
        const base = path.basename(sourcePath);
        return !ignoredNames.has(base);
      },
    });
  }

  private buildSimpleCopyDiff(baseDir: string, modifiedDir: string): string {
    const chunks: string[] = [];
    const walk = (dir: string, prefix = "") => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".git", "dist"].includes(entry.name)) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const fullMod = path.join(dir, entry.name);
        const fullBase = path.join(baseDir, rel);

        if (entry.isDirectory()) {
          walk(fullMod, rel);
        } else if (entry.isFile()) {
          const nextContent = fs.readFileSync(fullMod, "utf8");
          const prevContent = fs.existsSync(fullBase)
            ? fs.readFileSync(fullBase, "utf8")
            : "";
          if (prevContent !== nextContent) {
            chunks.push(`--- a/${rel}`);
            chunks.push(`+++ b/${rel}`);
            chunks.push(`@@ -1,1 +1,1 @@`);
            chunks.push(`-${prevContent.split(/\r?\n/)[0] ?? ""}`);
            chunks.push(`+${nextContent.split(/\r?\n/)[0] ?? ""}`);
          }
        }
      }
    };
    walk(modifiedDir);
    return chunks.join("\n");
  }
}
