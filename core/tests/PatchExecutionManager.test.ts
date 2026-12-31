import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  PatchExecutionManager,
  type PatchSnapshot,
} from "../src/orchestrator/PatchExecutionManager";
import type { SearchReplaceEdit } from "../src/components/PatchApplier";
import { PatchGuard } from "../src/components/PatchGuard";
import { PatchApplier } from "../src/components/PatchApplier";

class FakeLogger {
  public warnCalls: Array<{ stage: string; msg: string }> = [];
  warn(stage: string, msg: string): void {
    this.warnCalls.push({ stage, msg });
  }
  info(): void {}
  error(): void {}
  debug(): void {}
}

class FakeArtifacts {
  public iterationWrites: Array<{
    iter: number;
    name: string;
    data: unknown;
  }> = [];
  writeIterationArtifact(iter: number, name: string, data: unknown): void {
    this.iterationWrites.push({ iter, name, data });
  }
}

describe("PatchExecutionManager", () => {
  let tempRepo: string;
  let logger: FakeLogger;
  let artifacts: FakeArtifacts;
  let manager: PatchExecutionManager;

  function setupRepo(): void {
    fs.mkdirSync(path.join(tempRepo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tempRepo, "src", "api.ts"),
      "export const getUser = (u: { user_name: string }) => u.user_name;\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(tempRepo, "src", "other.ts"),
      "export const other = 1;\n",
      "utf8",
    );
  }

  beforeEach(() => {
    jest.restoreAllMocks();
    tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "patch-exec-test-"));
    setupRepo();
    logger = new FakeLogger();
    artifacts = new FakeArtifacts();
    manager = new PatchExecutionManager(
      tempRepo,
      logger as any,
      artifacts as any,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempRepo, { recursive: true, force: true });
  });

  describe("resolveRepoFile()", () => {
    it("should resolve relative paths inside repo", () => {
      const resolved = manager.resolveRepoFile(tempRepo, "src/api.ts");
      expect(resolved).toBe(path.join(path.resolve(tempRepo), "src", "api.ts"));
    });

    it("should resolve absolute paths inside repo", () => {
      const abs = path.join(tempRepo, "src", "api.ts");
      const resolved = manager.resolveRepoFile(tempRepo, abs);
      expect(resolved).toBe(path.resolve(abs));
    });

    it("should reject paths escaping via ..", () => {
      expect(manager.resolveRepoFile(tempRepo, "../outside.ts")).toBeNull();
    });

    it("should reject absolute paths outside repo", () => {
      const outside = path.join(os.tmpdir(), "outside.ts");
      expect(manager.resolveRepoFile(tempRepo, outside)).toBeNull();
    });

    it("should reject empty relative path (repo root itself)", () => {
      expect(manager.resolveRepoFile(tempRepo, "")).toBeNull();
    });
  });

  describe("captureSnapshot() / restoreSnapshot()", () => {
    it("should capture and restore existing files", () => {
      const edits: SearchReplaceEdit[] = [
        { file: "src/api.ts", search: "user_name", replace: "username" },
      ];

      const snap = manager.captureSnapshot(tempRepo, edits);
      expect(snap.size).toBe(1);

      // فایل را تغییر می‌دهیم
      const fullPath = path.join(tempRepo, "src", "api.ts");
      const original = fs.readFileSync(fullPath, "utf8");
      fs.writeFileSync(fullPath, "CORRUPTED\n", "utf8");

      const ok = manager.restoreSnapshot(snap);
      expect(ok).toBe(true);
      expect(fs.readFileSync(fullPath, "utf8")).toBe(original);
    });

    it("should record non-existing files and delete them on restore", () => {
      const edits: SearchReplaceEdit[] = [
        { file: "src/new-file.ts", search: "a", replace: "b" },
      ];
      const snap = manager.captureSnapshot(tempRepo, edits);

      const fullPath = path.join(tempRepo, "src", "new-file.ts");
      expect(snap.get(fullPath)?.exists).toBe(false);

      // فایل را می‌سازیم
      fs.writeFileSync(fullPath, "created", "utf8");
      expect(fs.existsSync(fullPath)).toBe(true);

      const ok = manager.restoreSnapshot(snap);
      expect(ok).toBe(true);
      expect(fs.existsSync(fullPath)).toBe(false);
    });

    it("should skip paths outside repo in snapshot", () => {
      const edits: SearchReplaceEdit[] = [
        { file: "../escape.ts", search: "a", replace: "b" },
        { file: "src/api.ts", search: "a", replace: "b" },
      ];
      const snap = manager.captureSnapshot(tempRepo, edits);
      // فقط src/api.ts باید در snapshot باشد
      expect(snap.size).toBe(1);
    });

    it("should include touchedFiles in snapshot", () => {
      const snap = manager.captureSnapshot(tempRepo, [], ["src/api.ts"]);
      expect(snap.size).toBe(1);
    });
  });

  describe("applyWithGuard()", () => {
    it("should reject and return feedback when pre-guard fails", () => {
      const badPatch = "+ const x = data as any;";
      const edits: SearchReplaceEdit[] = [
        { file: "src/api.ts", search: "user_name", replace: "username" },
      ];

      const outcome = manager.applyWithGuard(1, badPatch, edits);

      expect(outcome.ok).toBe(false);
      expect(outcome.preGuard.isValid).toBe(false);
      expect(outcome.rolledBack).toBe(false);
      expect(outcome.feedback?.guardViolations).toBeDefined();
      expect(outcome.feedback?.guardViolations?.length).toBeGreaterThan(0);

      // فایل تغییر نکرده
      const content = fs.readFileSync(
        path.join(tempRepo, "src", "api.ts"),
        "utf8",
      );
      expect(content).toContain("user_name");

      // guard.json نوشته شده
      expect(
        artifacts.iterationWrites.some((w) => w.name === "guard.json"),
      ).toBe(true);
    });

    it("should apply valid edits and write applied.diff + guard.json", () => {
      const goodPatch = [
        "--- a/src/api.ts",
        "+++ b/src/api.ts",
        "@@ -1,1 +1,1 @@",
        "-export const getUser = (u: { user_name: string }) => u.user_name;",
        "+export const getUser = (u: { username: string }) => u.username;",
      ].join("\n");
      const edits: SearchReplaceEdit[] = [
        {
          file: "src/api.ts",
          search: "u.user_name",
          replace: "u.username",
        },
      ];

      const outcome = manager.applyWithGuard(1, goodPatch, edits);

      expect(outcome.ok).toBe(true);
      expect(outcome.preGuard.isValid).toBe(true);
      expect(outcome.postGuard?.isValid).toBe(true);
      expect(outcome.applyResult?.applied).toBe(true);
      expect(outcome.rolledBack).toBe(false);

      const content = fs.readFileSync(
        path.join(tempRepo, "src", "api.ts"),
        "utf8",
      );
      expect(content).toContain("u.username");
      expect(content).not.toContain("u.user_name");

      expect(
        artifacts.iterationWrites.some((w) => w.name === "applied.diff"),
      ).toBe(true);
      expect(
        artifacts.iterationWrites.some((w) => w.name === "guard.json"),
      ).toBe(true);
    });

    it("should return failure when edits array is empty", () => {
      const outcome = manager.applyWithGuard(1, "--- a/x\n+++ b/x\n", []);

      expect(outcome.ok).toBe(false);
      expect(outcome.applyResult?.applied).toBe(false);
      expect(outcome.applyResult?.errors[0]).toContain(
        "No structured edits produced by PatchAgent",
      );
      expect(outcome.feedback?.rawErrorSummary).toContain("Patch apply failed");
    });

    it("should rollback when applyEdits fails (e.g. search not found)", () => {
      const patch = "--- a/src/api.ts\n+++ b/src/api.ts\n-x\n+y";
      const edits: SearchReplaceEdit[] = [
        { file: "src/api.ts", search: "DOES_NOT_EXIST", replace: "new" },
      ];

      const outcome = manager.applyWithGuard(1, patch, edits);

      expect(outcome.ok).toBe(false);
      expect(outcome.applyResult?.applied).toBe(false);
      expect(outcome.rolledBack).toBe(true);
      expect(outcome.feedback?.rawErrorSummary).toContain("Patch apply failed");

      // فایل دست‌نخورده
      const content = fs.readFileSync(
        path.join(tempRepo, "src", "api.ts"),
        "utf8",
      );
      expect(content).toContain("user_name");
    });

    it("should rollback when post-guard fails (e.g. applied diff contains as any)", () => {
      // patchText تمیز است اما replace شامل as any است
      const cleanPatch = "--- a/src/api.ts\n+++ b/src/api.ts\n-old\n+new";
      const edits: SearchReplaceEdit[] = [
        {
          file: "src/api.ts",
          search: "u.user_name",
          replace: "(u as any).username",
        },
      ];

      const outcome = manager.applyWithGuard(1, cleanPatch, edits);

      expect(outcome.ok).toBe(false);
      expect(outcome.preGuard.isValid).toBe(true);
      expect(outcome.postGuard?.isValid).toBe(false);
      expect(outcome.rolledBack).toBe(true);
      expect(outcome.feedback?.guardViolations).toBeDefined();

      // فایل دست‌نخورده (rollback)
      const content = fs.readFileSync(
        path.join(tempRepo, "src", "api.ts"),
        "utf8",
      );
      expect(content).toContain("u.user_name");
      expect(content).not.toContain("as any");
    });
  });

  describe("rollbackIfEnabled()", () => {
    it("should not rollback when disabled", () => {
      const edits: SearchReplaceEdit[] = [
        { file: "src/api.ts", search: "user_name", replace: "username" },
      ];
      const snap = manager.captureSnapshot(tempRepo, edits);

      const ok = manager.rollbackIfEnabled(snap, false);
      expect(ok).toBe(false);
    });

    it("should not rollback when snapshot is undefined", () => {
      const ok = manager.rollbackIfEnabled(undefined, true);
      expect(ok).toBe(false);
    });

    it("should rollback when enabled and snapshot provided", () => {
      const fullPath = path.join(tempRepo, "src", "api.ts");
      const edits: SearchReplaceEdit[] = [
        { file: "src/api.ts", search: "user_name", replace: "username" },
      ];
      const snap = manager.captureSnapshot(tempRepo, edits);

      fs.writeFileSync(fullPath, "CHANGED\n", "utf8");

      const ok = manager.rollbackIfEnabled(snap, true);
      expect(ok).toBe(true);
      const content = fs.readFileSync(fullPath, "utf8");
      expect(content).toContain("user_name");
    });
  });
});
