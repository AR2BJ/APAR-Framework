import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  WorkspaceManager,
  type WorkspaceSpec,
} from "../src/orchestrator/WorkspaceManager";
import * as childProcess from "child_process";

jest.mock("child_process", () => {
  const actual =
    jest.requireActual<typeof import("child_process")>("child_process");
  return {
    ...actual,
    execFileSync: jest.fn(),
  };
});

const mockedExecFileSync = childProcess.execFileSync as jest.MockedFunction<
  typeof childProcess.execFileSync
>;
const actualExecFileSync =
  jest.requireActual<typeof import("child_process")>(
    "child_process",
  ).execFileSync;

describe("WorkspaceManager", () => {
  let tempRoot: string;
  let repoPath: string;
  let workspacesRoot: string;
  let runsRoot: string;
  let manager: WorkspaceManager;

  function makeRepo(dir: string): void {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src", "api.ts"),
      "export const a = 1;\n",
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "README.md"), "# demo\n", "utf8");
    // پوشه‌هایی که باید در copy فیلتر شوند
    fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "node_modules", "pkg", "index.js"),
      "module.exports = 1;\n",
      "utf8",
    );
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "dist", "bundle.js"),
      "// bundle\n",
      "utf8",
    );
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".git", "HEAD"),
      "ref: refs/heads/main\n",
      "utf8",
    );
  }

  beforeEach(() => {
    jest.resetAllMocks();
    mockedExecFileSync.mockImplementation((...args) =>
      actualExecFileSync(...args),
    );

    tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "workspace-manager-test-"),
    );
    repoPath = path.join(tempRoot, "repo");
    workspacesRoot = path.join(tempRoot, "workspaces");
    runsRoot = path.join(tempRoot, "runs");
    fs.mkdirSync(repoPath, { recursive: true });
    makeRepo(repoPath);

    manager = new WorkspaceManager();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const baseSpec = (): WorkspaceSpec => ({
    runId: "run-1",
    scenarioId: "scenario-1",
    repoPath,
    workspacesRoot,
    runsRoot,
  });

  it("should prepare a copy workspace when repo has no .git", () => {
    // .git را حذف می‌کنیم تا worktree ممکن نباشد
    fs.rmSync(path.join(repoPath, ".git"), { recursive: true, force: true });

    const prepared = manager.prepare(baseSpec());

    expect(prepared.strategy).toBe("copy");
    expect(fs.existsSync(prepared.workspacePath)).toBe(true);
    expect(
      fs.existsSync(path.join(prepared.workspacePath, "src", "api.ts")),
    ).toBe(true);
    expect(fs.existsSync(prepared.scenarioRunDir)).toBe(true);
    expect(prepared.eventsLogPath).toBe(
      path.join(prepared.scenarioRunDir, "events.jsonl"),
    );
    expect(prepared.resultJsonPath).toBe(
      path.join(prepared.scenarioRunDir, "result.json"),
    );
    expect(prepared.finalDiffPath).toBe(
      path.join(prepared.scenarioRunDir, "final.diff"),
    );
  });

  it("should filter node_modules, .git, dist, build, coverage in copy strategy", () => {
    fs.rmSync(path.join(repoPath, ".git"), { recursive: true, force: true });

    const prepared = manager.prepare(baseSpec());

    expect(
      fs.existsSync(path.join(prepared.workspacePath, "node_modules")),
    ).toBe(false);
    expect(fs.existsSync(path.join(prepared.workspacePath, "dist"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(prepared.workspacePath, ".git"))).toBe(
      false,
    );
    expect(
      fs.existsSync(path.join(prepared.workspacePath, "src", "api.ts")),
    ).toBe(true);
    expect(fs.existsSync(path.join(prepared.workspacePath, "README.md"))).toBe(
      true,
    );
  });

  it("should use git-worktree strategy when repo has .git and worktree succeeds", () => {
    // execFileSync را برای worktree add موفق mock می‌کنیم
    mockedExecFileSync.mockImplementation((bin: any, args: any) => {
      const a = Array.isArray(args) ? args : [];
      if (a[0] === "worktree" && a[1] === "add") {
        return Buffer.from("", "utf8") as any;
      }
      return actualExecFileSync(bin, args, ...([] as any)) as any;
    });

    const prepared = manager.prepare(baseSpec());

    expect(prepared.strategy).toBe("git-worktree");
    // آرگومان worktree add با ref پیش‌فرض HEAD
    const calls = mockedExecFileSync.mock.calls.filter(
      (c) => (c[1] as string[])?.[0] === "worktree",
    );
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const addCall = calls.find((c) => (c[1] as string[])[1] === "add");
    expect(addCall).toBeDefined();
    const args = addCall![1] as string[];
    expect(args).toContain("--detach");
    expect(args).toContain(prepared.workspacePath);
    expect(args).toContain("HEAD");
  });

  it("should pass baseCommit to git worktree add when provided", () => {
    mockedExecFileSync.mockImplementation((bin: any, args: any) => {
      const a = Array.isArray(args) ? args : [];
      if (a[0] === "worktree" && a[1] === "add") {
        return Buffer.from("", "utf8") as any;
      }
      return actualExecFileSync(bin, args) as any;
    });

    manager.prepare({ ...baseSpec(), baseCommit: "abc1234" });

    const addCall = mockedExecFileSync.mock.calls.find(
      (c) =>
        (c[1] as string[])?.[0] === "worktree" &&
        (c[1] as string[])[1] === "add",
    );
    expect(addCall).toBeDefined();
    const args = addCall![1] as string[];
    expect(args).toContain("abc1234");
    expect(args).not.toContain("HEAD");
  });

  it("should fall back to copy when git worktree add throws", () => {
    mockedExecFileSync.mockImplementation((bin: any, args: any) => {
      const a = Array.isArray(args) ? args : [];
      if (a[0] === "worktree" && a[1] === "add") {
        throw new Error("worktree failed");
      }
      return actualExecFileSync(bin, args) as any;
    });

    const prepared = manager.prepare(baseSpec());

    expect(prepared.strategy).toBe("copy");
    expect(fs.existsSync(prepared.workspacePath)).toBe(true);
  });

  it("should remove existing workspace directory before preparing", () => {
    fs.rmSync(path.join(repoPath, ".git"), { recursive: true, force: true });

    const existing = path.join(workspacesRoot, "run-1", "scenario-1");
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, "stale.txt"), "old", "utf8");

    const prepared = manager.prepare(baseSpec());

    expect(fs.existsSync(path.join(prepared.workspacePath, "stale.txt"))).toBe(
      false,
    );
  });

  it("should cleanup workspace by default and keep it when opts.keep is true", () => {
    fs.rmSync(path.join(repoPath, ".git"), { recursive: true, force: true });

    const prepared = manager.prepare(baseSpec());
    expect(fs.existsSync(prepared.workspacePath)).toBe(true);

    prepared.cleanup({ keep: true });
    expect(fs.existsSync(prepared.workspacePath)).toBe(true);

    prepared.cleanup();
    expect(fs.existsSync(prepared.workspacePath)).toBe(false);
  });

  it("should write final diff for copy strategy based on changed files", () => {
    fs.rmSync(path.join(repoPath, ".git"), { recursive: true, force: true });

    const prepared = manager.prepare(baseSpec());
    // فایل workspace را تغییر می‌دهیم
    fs.writeFileSync(
      path.join(prepared.workspacePath, "src", "api.ts"),
      "export const a = 2;\n",
      "utf8",
    );

    const diff = manager.writeFinalDiff(prepared, repoPath);

    expect(fs.existsSync(prepared.finalDiffPath)).toBe(true);
    expect(diff).toContain("--- a/src/api.ts");
    expect(diff).toContain("+++ b/src/api.ts");
    expect(diff).toContain("-export const a = 1;");
    expect(diff).toContain("+export const a = 2;");
  });

  it("should include only changed files in copy diff and skip ignored dirs", () => {
    fs.rmSync(path.join(repoPath, ".git"), { recursive: true, force: true });

    const prepared = manager.prepare(baseSpec());
    // فقط README را تغییر می‌دهیم
    fs.writeFileSync(
      path.join(prepared.workspacePath, "README.md"),
      "# changed\n",
      "utf8",
    );
    // یک فایل جدید هم اضافه می‌کنیم
    fs.writeFileSync(
      path.join(prepared.workspacePath, "src", "new.ts"),
      "export const n = 1;\n",
      "utf8",
    );

    const diff = manager.writeFinalDiff(prepared, repoPath);

    expect(diff).toContain("--- a/README.md");
    expect(diff).toContain("+ # changed".replace("+ ", "+"));
    expect(diff).toContain("--- a/src/new.ts");
    expect(diff).toContain("+export const n = 1;");
    // فایل تغییرنکرده نباید در diff باشد
    expect(diff).not.toContain("--- a/src/api.ts");
  });

  it("should write final diff using git diff for worktree strategy", () => {
    mockedExecFileSync.mockImplementation((bin: any, args: any) => {
      const a = Array.isArray(args) ? args : [];
      if (a[0] === "worktree" && a[1] === "add") {
        return Buffer.from("", "utf8") as any;
      }
      if (a[0] === "diff") {
        return Buffer.from("--- a/x\n+++ b/x\n+diff-from-git\n", "utf8") as any;
      }
      return actualExecFileSync(bin, args) as any;
    });

    const prepared = manager.prepare({ ...baseSpec(), baseCommit: "deadbeef" });
    expect(prepared.strategy).toBe("git-worktree");

    const diff = manager.writeFinalDiff(prepared, repoPath, "deadbeef");

    expect(diff).toContain("diff-from-git");
    const diffCall = mockedExecFileSync.mock.calls.find(
      (c) => (c[1] as string[])?.[0] === "diff",
    );
    expect(diffCall).toBeDefined();
    const args = diffCall![1] as string[];
    expect(args).toContain("--no-color");
    expect(args).toContain("deadbeef");
  });

  it("should fall back to empty diff when git diff fails in worktree strategy", () => {
    mockedExecFileSync.mockImplementation((bin: any, args: any) => {
      const a = Array.isArray(args) ? args : [];
      if (a[0] === "worktree" && a[1] === "add") {
        return Buffer.from("", "utf8") as any;
      }
      if (a[0] === "diff") {
        throw new Error("diff failed");
      }
      return actualExecFileSync(bin, args) as any;
    });

    const prepared = manager.prepare(baseSpec());
    const diff = manager.writeFinalDiff(prepared, repoPath);

    expect(diff).toBe("");
    expect(fs.readFileSync(prepared.finalDiffPath, "utf8")).toBe("");
  });

  it("should try git worktree remove first on cleanup for worktree strategy and fall back to rmSync", () => {
    mockedExecFileSync.mockImplementation((bin: any, args: any) => {
      const a = Array.isArray(args) ? args : [];
      if (a[0] === "worktree" && a[1] === "add") {
        return Buffer.from("", "utf8") as any;
      }
      if (a[0] === "worktree" && a[1] === "remove") {
        throw new Error("remove failed");
      }
      return actualExecFileSync(bin, args) as any;
    });

    const prepared = manager.prepare(baseSpec());
    expect(prepared.strategy).toBe("git-worktree");

    // cleanup نباید throw کند و باید به rmSync fallback کند
    expect(() => prepared.cleanup()).not.toThrow();

    // worktree remove تلاش شده
    const removeCall = mockedExecFileSync.mock.calls.find(
      (c) =>
        (c[1] as string[])?.[0] === "worktree" &&
        (c[1] as string[])[1] === "remove",
    );
    expect(removeCall).toBeDefined();
  });
});
