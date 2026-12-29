import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { PatchApplier } from "../src/components/PatchApplier";
import { execFileSync } from "child_process";

jest.mock("fs", () => {
  const actual = jest.requireActual<typeof import("fs")>("fs");
  return {
    ...actual,
    renameSync: jest.fn((...args: Parameters<typeof actual.renameSync>) =>
      actual.renameSync(...args),
    ),
  };
});

const mockedRenameSync = fs.renameSync as jest.MockedFunction<
  typeof fs.renameSync
>;
const actualFs = jest.requireActual<typeof import("fs")>("fs");

describe("PatchApplier", () => {
  let tempRepo: string;

  beforeEach(() => {
    mockedRenameSync.mockReset();
    mockedRenameSync.mockImplementation((...args) =>
      actualFs.renameSync(...args),
    );

    tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "patch-applier-test-"));
    fs.mkdirSync(path.join(tempRepo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tempRepo, "src/api.ts"),
      "export function getName(user: { user_name: string }) {\n  return user.user_name;\n}\n",
      "utf8",
    );
  });

  afterEach(() => {
    fs.rmSync(tempRepo, { recursive: true, force: true });
  });

  it("should reject empty edits array", () => {
    const applier = new PatchApplier(tempRepo);
    const result = applier.applyEdits([]);

    expect(result.applied).toBe(false);
    expect(result.touchedFiles).toEqual([]);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("should apply unique search/replace edits atomically and return unifiedDiff", () => {
    const applier = new PatchApplier(tempRepo);
    const result = applier.applyEdits([
      {
        file: "src/api.ts",
        search: "return user.user_name;",
        replace: "return user.username;",
      },
    ]);

    expect(result.applied).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.touchedFiles).toEqual(["src/api.ts"]);
    expect(result.unifiedDiff).toContain("--- a/src/api.ts");
    expect(result.unifiedDiff).toContain("+++ b/src/api.ts");
    expect(result.unifiedDiff).toContain("-  return user.user_name;");
    expect(result.unifiedDiff).toContain("+  return user.username;");

    const updated = fs.readFileSync(path.join(tempRepo, "src/api.ts"), "utf8");
    expect(updated).toContain("return user.username;");
  });

  it("should reject paths escaping the repository root", () => {
    const applier = new PatchApplier(tempRepo);
    const result = applier.applyEdits([
      {
        file: "../outside.ts",
        search: "a",
        replace: "b",
      },
    ]);

    expect(result.applied).toBe(false);
    expect(result.errors[0]).toContain("خارج از مخزن");
  });

  it("should reject edits targeting forbidden files such as tests or generated types", () => {
    fs.writeFileSync(
      path.join(tempRepo, "src/api.test.ts"),
      "const x = 1;\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(tempRepo, "src/generated-types.d.ts"),
      "export interface User {}\n",
      "utf8",
    );

    const applier = new PatchApplier(tempRepo);
    const result = applier.applyEdits([
      { file: "src/api.test.ts", search: "x = 1", replace: "x = 2" },
      { file: "src/generated-types.d.ts", search: "User", replace: "UserV2" },
    ]);

    expect(result.applied).toBe(false);
    expect(result.errors).toHaveLength(2);
  });

  it("should fail atomically without modifying any file if search is missing or ambiguous", () => {
    const filePath = path.join(tempRepo, "src/dup.ts");
    fs.writeFileSync(filePath, "const a = 1;\nconst a = 1;\n", "utf8");

    const applier = new PatchApplier(tempRepo);
    const ambiguousResult = applier.applyEdits([
      {
        file: "src/api.ts",
        search: "return user.user_name;",
        replace: "return user.username;",
      },
      { file: "src/dup.ts", search: "const a = 1;", replace: "const a = 2;" },
    ]);

    expect(ambiguousResult.applied).toBe(false);
    expect(ambiguousResult.errors.some((e) => e.includes("یکتا نیست"))).toBe(
      true,
    );
    // فایل اول هم نباید تغییر کرده باشد
    expect(
      fs.readFileSync(path.join(tempRepo, "src/api.ts"), "utf8"),
    ).toContain("user.user_name");

    const missingResult = applier.applyEdits([
      { file: "src/api.ts", search: "does-not-exist", replace: "x" },
    ]);
    expect(missingResult.applied).toBe(false);
    expect(missingResult.errors.some((e) => e.includes("یافت نشد"))).toBe(true);
  });

  it("should rollback previously written files if an atomic rename fails", () => {
    const secondFile = path.join(tempRepo, "src/second.ts");
    fs.writeFileSync(secondFile, "export const v = 1;\n", "utf8");

    const originalApiContent = fs.readFileSync(
      path.join(tempRepo, "src/api.ts"),
      "utf8",
    );

    mockedRenameSync.mockImplementationOnce(() => {
      throw new Error("simulated rename failure");
    });

    const applier = new PatchApplier(tempRepo);
    const result = applier.applyEdits([
      {
        file: "src/api.ts",
        search: "return user.user_name;",
        replace: "return user.username;",
      },
      { file: "src/second.ts", search: "v = 1", replace: "v = 2" },
    ]);

    expect(mockedRenameSync).toHaveBeenCalled();
    expect(result.applied).toBe(false);
    expect(result.errors[0]).toContain("rollback");
    expect(fs.readFileSync(path.join(tempRepo, "src/api.ts"), "utf8")).toBe(
      originalApiContent,
    );
    expect(fs.readFileSync(secondFile, "utf8")).toBe("export const v = 1;\n");
  });

  it("should validate unified diff with git apply --check and clean up temp patch file", () => {
    execFileSync("git", ["init"], { cwd: tempRepo, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: tempRepo,
      stdio: "pipe",
    });
    execFileSync("git", ["config", "user.name", "Test User"], {
      cwd: tempRepo,
      stdio: "pipe",
    });
    execFileSync("git", ["add", "."], { cwd: tempRepo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: tempRepo,
      stdio: "pipe",
    });

    const validPatch = [
      "diff --git a/src/api.ts b/src/api.ts",
      "--- a/src/api.ts",
      "+++ b/src/api.ts",
      "@@ -1,3 +1,3 @@",
      " export function getName(user: { user_name: string }) {",
      "-  return user.user_name;",
      "+  return user.username;",
      " }",
      "",
    ].join("\n");

    const applier = new PatchApplier(tempRepo);
    expect(applier.checkUnifiedDiff(validPatch)).toEqual({ ok: true });

    const invalidPatch =
      "--- a/src/api.ts\n+++ b/src/api.ts\n@@ -99,1 +99,1 @@\n-nope\n+still nope\n";
    const checkInvalid = applier.checkUnifiedDiff(invalidPatch);
    expect(checkInvalid.ok).toBe(false);
    expect(checkInvalid.error).toBeTruthy();

    const leftoverPatches = fs
      .readdirSync(tempRepo)
      .filter(
        (name) => name.startsWith(".apar-check-") && name.endsWith(".patch"),
      );
    expect(leftoverPatches).toHaveLength(0);
  });
});
