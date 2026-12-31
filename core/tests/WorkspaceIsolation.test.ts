import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  copyDirRecursive,
  createIsolationContext,
  getErrorMessage,
} from "../src/orchestrator/WorkspaceIsolation";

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

class FakeLogger {
  public warnCalls: Array<{ stage: string; msg: string }> = [];
  warn(stage: string, msg: string): void {
    this.warnCalls.push({ stage, msg });
  }
  info(): void {}
  error(): void {}
  debug(): void {}
}

describe("WorkspaceIsolation", () => {
  let tempRoot: string;
  let sourceRepo: string;
  let runArtifactsDir: string;
  let logger: FakeLogger;

  function makeRepo(dir: string): void {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src", "api.ts"),
      "export const a = 1;\n",
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "README.md"), "# demo\n", "utf8");
    fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "node_modules", "pkg", "index.js"),
      "module.exports = 1;\n",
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
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "isolation-test-"));
    sourceRepo = path.join(tempRoot, "repo");
    runArtifactsDir = path.join(tempRoot, "runs", "run-1");
    fs.mkdirSync(sourceRepo, { recursive: true });
    makeRepo(sourceRepo);
    logger = new FakeLogger();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const options = (
    overrides: Partial<Parameters<typeof createIsolationContext>[0]> = {},
  ) => ({
    sourceRepoPath: sourceRepo,
    runId: "run-1",
    runArtifactsDir,
    logger: logger as any,
    ...overrides,
  });

  describe("mode: none", () => {
    it("should return source repo directly and no-op cleanup", () => {
      const ctx = createIsolationContext(
        options({ executionIsolation: "none" }),
      );

      expect(ctx.modeUsed).toBe("none");
      expect(ctx.workingRepoPath).toBe(path.resolve(sourceRepo));
      expect(ctx.branchName).toBeUndefined();

      // cleanup نباید چیزی حذف کند
      ctx.cleanup();
      expect(fs.existsSync(path.join(sourceRepo, "src", "api.ts"))).toBe(true);
    });

    it("should default to none when executionIsolation is omitted", () => {
      const ctx = createIsolationContext(options());
      expect(ctx.modeUsed).toBe("none");
    });
  });

  describe("mode: temp-copy", () => {
    it("should copy repo into a temp directory and filter node_modules/.git", () => {
      const ctx = createIsolationContext(
        options({ executionIsolation: "temp-copy" }),
      );

      expect(ctx.modeUsed).toBe("temp-copy");
      expect(ctx.workingRepoPath).not.toBe(path.resolve(sourceRepo));
      expect(fs.existsSync(ctx.workingRepoPath)).toBe(true);

      // فایل‌های ضروری کپی شده‌اند
      expect(
        fs.existsSync(path.join(ctx.workingRepoPath, "src", "api.ts")),
      ).toBe(true);
      expect(fs.existsSync(path.join(ctx.workingRepoPath, "README.md"))).toBe(
        true,
      );

      // node_modules و .git کپی نشده‌اند
      expect(
        fs.existsSync(path.join(ctx.workingRepoPath, "node_modules")),
      ).toBe(false);
      expect(fs.existsSync(path.join(ctx.workingRepoPath, ".git"))).toBe(false);
    });

    it("should cleanup temp directory by default", () => {
      const ctx = createIsolationContext(
        options({ executionIsolation: "temp-copy" }),
      );
      const workPath = ctx.workingRepoPath;
      expect(fs.existsSync(workPath)).toBe(true);

      ctx.cleanup();
      expect(fs.existsSync(workPath)).toBe(false);
    });

    it("should preserve temp directory when preserveWorkspace is true", () => {
      const ctx = createIsolationContext(
        options({ executionIsolation: "temp-copy", preserveWorkspace: true }),
      );
      const workPath = ctx.workingRepoPath;

      ctx.cleanup();
      expect(fs.existsSync(workPath)).toBe(true);
    });
  });

  describe("mode: persistent-copy", () => {
    it("should copy repo into runArtifactsDir/workspace", () => {
      const ctx = createIsolationContext(
        options({ executionIsolation: "persistent-copy" }),
      );

      expect(ctx.modeUsed).toBe("persistent-copy");
      expect(ctx.workingRepoPath).toBe(path.join(runArtifactsDir, "workspace"));
      expect(
        fs.existsSync(path.join(ctx.workingRepoPath, "src", "api.ts")),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(ctx.workingRepoPath, "node_modules")),
      ).toBe(false);
      expect(fs.existsSync(path.join(ctx.workingRepoPath, ".git"))).toBe(false);
    });

    it("should keep workspace by default (keepWorkspace=true)", () => {
      const ctx = createIsolationContext(
        options({ executionIsolation: "persistent-copy" }),
      );

      ctx.cleanup();
      // runArtifactsDir نباید حذف شود چون keepWorkspace پیش‌فرض true است
      expect(fs.existsSync(ctx.workingRepoPath)).toBe(true);
    });

    it("should remove runArtifactsDir when preserveWorkspace is explicitly false", () => {
      const ctx = createIsolationContext(
        options({
          executionIsolation: "persistent-copy",
          preserveWorkspace: false,
        }),
      );

      ctx.cleanup();
      expect(fs.existsSync(runArtifactsDir)).toBe(false);
    });
  });

  describe("mode: git-branch", () => {
    it("should create branch and switch to it when repo has .git", () => {
      mockedExecFileSync.mockImplementation(
        (bin: any, args: any, opts: any) => {
          const a = Array.isArray(args) ? args : [];
          if (a[0] === "rev-parse" && a[1] === "--abbrev-ref") {
            return Buffer.from("main\n", "utf8") as any;
          }
          if (a[0] === "checkout" && a[1] === "-b") {
            return Buffer.from("", "utf8") as any;
          }
          return actualExecFileSync(bin, args, opts) as any;
        },
      );

      const ctx = createIsolationContext(
        options({ executionIsolation: "git-branch" }),
      );

      expect(ctx.modeUsed).toBe("git-branch");
      expect(ctx.branchName).toBe("apar/run-1");
      expect(ctx.workingRepoPath).toBe(path.resolve(sourceRepo));

      // آرگومان‌های git checkout -b apar/run-1 صدا زده شده
      const checkoutCall = mockedExecFileSync.mock.calls.find(
        (c) => (c[1] as string[])?.[0] === "checkout",
      );
      expect(checkoutCall).toBeDefined();
      expect((checkoutCall![1] as string[])[1]).toBe("-b");
      expect((checkoutCall![1] as string[])[2]).toBe("apar/run-1");
    });

    it("should checkout original branch on cleanup when keepWorkspace is false", () => {
      mockedExecFileSync.mockImplementation(
        (bin: any, args: any, opts: any) => {
          const a = Array.isArray(args) ? args : [];
          if (a[0] === "rev-parse" && a[1] === "--abbrev-ref") {
            return Buffer.from("main\n", "utf8") as any;
          }
          return Buffer.from("", "utf8") as any;
        },
      );

      const ctx = createIsolationContext(
        options({
          executionIsolation: "git-branch",
          preserveWorkspace: false,
        }),
      );

      ctx.cleanup();

      // git checkout main صدا زده شده
      const checkoutCalls = mockedExecFileSync.mock.calls.filter(
        (c) => (c[1] as string[])?.[0] === "checkout",
      );
      expect(checkoutCalls.length).toBeGreaterThanOrEqual(2);
      // آخرین checkout به main برمی‌گرده
      const lastCheckout = checkoutCalls[checkoutCalls.length - 1];
      expect((lastCheckout[1] as string[]).includes("main")).toBe(true);
    });

    it("should keep branch (no checkout) when keepWorkspace is true (default)", () => {
      mockedExecFileSync.mockImplementation(
        (bin: any, args: any, opts: any) => {
          const a = Array.isArray(args) ? args : [];
          if (a[0] === "rev-parse" && a[1] === "--abbrev-ref") {
            return Buffer.from("main\n", "utf8") as any;
          }
          return Buffer.from("", "utf8") as any;
        },
      );

      const ctx = createIsolationContext(
        options({ executionIsolation: "git-branch" }),
      );

      ctx.cleanup();

      const checkoutCalls = mockedExecFileSync.mock.calls.filter(
        (c) =>
          (c[1] as string[])?.[0] === "checkout" &&
          (c[1] as string[])[1] !== "-b",
      );
      expect(checkoutCalls).toHaveLength(0);
    });

    it("should fallback to persistent-copy when checkout -b fails", () => {
      mockedExecFileSync.mockImplementation(
        (bin: any, args: any, opts: any) => {
          const a = Array.isArray(args) ? args : [];
          if (a[0] === "rev-parse") {
            return Buffer.from("main\n", "utf8") as any;
          }
          if (a[0] === "checkout" && a[1] === "-b") {
            throw new Error("branch already exists");
          }
          return actualExecFileSync(bin, args, opts) as any;
        },
      );

      const ctx = createIsolationContext(
        options({ executionIsolation: "git-branch" }),
      );

      expect(ctx.modeUsed).toBe("persistent-copy");
      expect(fs.existsSync(ctx.workingRepoPath)).toBe(true);
      expect(
        logger.warnCalls.some((w) =>
          w.msg.includes("git-branch fallback to persistent-copy"),
        ),
      ).toBe(true);
    });

    it("should fallback to persistent-copy when repo has no .git", () => {
      fs.rmSync(path.join(sourceRepo, ".git"), {
        recursive: true,
        force: true,
      });

      const ctx = createIsolationContext(
        options({ executionIsolation: "git-branch" }),
      );

      // چون .git نیست، مستقیم می‌رود به persistent-copy
      expect(ctx.modeUsed).toBe("persistent-copy");
    });
  });

  describe("mode: git-worktree", () => {
    it("should create worktree when repo has .git and worktree add succeeds", () => {
      mockedExecFileSync.mockImplementation(
        (bin: any, args: any, opts: any) => {
          const a = Array.isArray(args) ? args : [];
          if (a[0] === "worktree" && a[1] === "add") {
            return Buffer.from("", "utf8") as any;
          }
          return actualExecFileSync(bin, args, opts) as any;
        },
      );

      const ctx = createIsolationContext(
        options({ executionIsolation: "git-worktree" }),
      );

      expect(ctx.modeUsed).toBe("git-worktree");
      expect(ctx.workingRepoPath).not.toBe(path.resolve(sourceRepo));

      const addCall = mockedExecFileSync.mock.calls.find(
        (c) =>
          (c[1] as string[])?.[0] === "worktree" &&
          (c[1] as string[])[1] === "add",
      );
      expect(addCall).toBeDefined();
      const args = addCall![1] as string[];
      expect(args).toContain("--detach");
      expect(args).toContain("HEAD");
      expect(args).toContain(ctx.workingRepoPath);
    });

    it("should cleanup worktree via git worktree remove and remove temp root", () => {
      mockedExecFileSync.mockImplementation(
        (bin: any, args: any, opts: any) => {
          const a = Array.isArray(args) ? args : [];
          if (a[0] === "worktree" && a[1] === "add") {
            return Buffer.from("", "utf8") as any;
          }
          if (a[0] === "worktree" && a[1] === "remove") {
            return Buffer.from("", "utf8") as any;
          }
          return actualExecFileSync(bin, args, opts) as any;
        },
      );

      const ctx = createIsolationContext(
        options({ executionIsolation: "git-worktree" }),
      );
      const workPath = ctx.workingRepoPath;

      ctx.cleanup();

      const removeCall = mockedExecFileSync.mock.calls.find(
        (c) =>
          (c[1] as string[])?.[0] === "worktree" &&
          (c[1] as string[])[1] === "remove",
      );
      expect(removeCall).toBeDefined();
      expect((removeCall![1] as string[]).includes("--force")).toBe(true);
      expect(fs.existsSync(workPath)).toBe(false);
    });

    it("should fallback to temp-copy when worktree add fails", () => {
      mockedExecFileSync.mockImplementation(
        (bin: any, args: any, opts: any) => {
          const a = Array.isArray(args) ? args : [];
          if (a[0] === "worktree" && a[1] === "add") {
            throw new Error("worktree not supported");
          }
          return actualExecFileSync(bin, args, opts) as any;
        },
      );

      const ctx = createIsolationContext(
        options({ executionIsolation: "git-worktree" }),
      );

      expect(ctx.modeUsed).toBe("temp-copy");
      expect(
        fs.existsSync(path.join(ctx.workingRepoPath, "src", "api.ts")),
      ).toBe(true);
      expect(
        logger.warnCalls.some((w) =>
          w.msg.includes("git-worktree fallback to temp-copy"),
        ),
      ).toBe(true);
    });

    it("should fallback to temp-copy when repo has no .git", () => {
      fs.rmSync(path.join(sourceRepo, ".git"), {
        recursive: true,
        force: true,
      });

      const ctx = createIsolationContext(
        options({ executionIsolation: "git-worktree" }),
      );

      expect(ctx.modeUsed).toBe("temp-copy");
    });
  });

  describe("copyDirRecursive()", () => {
    it("should copy files recursively and skip node_modules/.git", () => {
      const dest = path.join(tempRoot, "copy-dest");
      copyDirRecursive(sourceRepo, dest);

      expect(fs.existsSync(path.join(dest, "src", "api.ts"))).toBe(true);
      expect(fs.existsSync(path.join(dest, "README.md"))).toBe(true);
      expect(fs.existsSync(path.join(dest, "node_modules"))).toBe(false);
      expect(fs.existsSync(path.join(dest, ".git"))).toBe(false);
    });
  });

  describe("getErrorMessage()", () => {
    it("should return message for Error instances", () => {
      expect(getErrorMessage(new Error("boom"))).toBe("boom");
    });

    it("should stringify non-Error values", () => {
      expect(getErrorMessage("plain string")).toBe("plain string");
      expect(getErrorMessage(123)).toBe("123");
      expect(getErrorMessage(null)).toBe("null");
    });
  });
});
