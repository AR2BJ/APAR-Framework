import { PatchGuard } from "../src/components/PatchGuard";

describe("PatchGuard", () => {
  const guard = new PatchGuard();

  it("should reject patch with @ts-ignore or @ts-expect-error", () => {
    const ignorePatch = `+ // @ts-ignore\n+ const x: number = "hello";`;
    const expectErrorPatch = `+ // @ts-expect-error\n+ const x: number = "hello";`;

    expect(guard.checkPatch(ignorePatch).isValid).toBe(false);
    expect(guard.checkPatch(expectErrorPatch).isValid).toBe(false);
    expect(guard.checkPatch(ignorePatch).violations).toContain(
      "پچ شامل @ts-ignore یا @ts-expect-error است (دور زدن کامپایلر).",
    );
  });

  it("should reject patch with @ts-nocheck", () => {
    const patch = `+ // @ts-nocheck\n+ const x: number = "hello";`;
    const result = guard.checkPatch(patch);

    expect(result.isValid).toBe(false);
    expect(result.violations).toContain(
      "پچ شامل @ts-nocheck است (غیرفعال‌سازی بررسی تایپ).",
    );
  });

  it("should reject patch with as any", () => {
    const patch = `+ const user = data as any;`;
    const result = guard.checkPatch(patch);
    expect(result.isValid).toBe(false);
    expect(result.violations).toContain(
      'پچ شامل استفاده از "as any" است (دور زدن تایپ).',
    );
  });

  it("should reject patch with as unknown as", () => {
    const patch = `+ const user = data as unknown as User;`;
    const result = guard.checkPatch(patch);

    expect(result.isValid).toBe(false);
    expect(result.violations).toContain(
      'پچ شامل استفاده از "as unknown as" است (دور زدن زنجیره‌ای تایپ).',
    );
  });

  it("should reject patch with too many net deletions (for large patches)", () => {
    const patch = [
      "--- a/src/service.ts",
      "+++ b/src/service.ts",
      "@@ -1,8 +1,2 @@",
      "- line1",
      "- line2",
      "- line3",
      "- line4",
      "- line5",
      "- line6",
      "- line7",
      "+ newLine",
    ].join("\n");

    const result = guard.checkPatch(patch);
    expect(result.isValid).toBe(false);
    expect(result.violations.some((v) => v.includes("حذف"))).toBe(true);
  });

  it("should ignore git metadata lines when computing net deletions", () => {
    const patch = [
      "diff --git a/src/service.ts b/src/service.ts",
      "similarity index 90%",
      "rename from src/old-service.ts",
      "rename to src/service.ts",
      "--- a/src/old-service.ts",
      "+++ b/src/service.ts",
      "@@ -1,3 +1,3 @@",
      "- const a = 1;",
      "+ const a = 2;",
    ].join("\n");

    const result = guard.checkPatch(patch);
    expect(result.isValid).toBe(true);
  });

  it("should allow high deletion ratio when totalChanges is below minChangesForDeletionCheck", () => {
    const smallGuard = new PatchGuard({ minChangesForDeletionCheck: 6 });
    const patch = ["- a", "- b", "- c", "+ d"].join("\n");

    const result = smallGuard.checkPatch(patch);
    expect(result.isValid).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it("should respect custom maxDeletionRatio", () => {
    const strictGuard = new PatchGuard({
      minChangesForDeletionCheck: 4,
      maxDeletionRatio: 0.25,
    });
    const patch = ["- a", "- b", "+ c", "+ d"].join("\n");

    expect(strictGuard.checkPatch(patch).isValid).toBe(true);
  });

  it("should reject patch when net deletion ratio exceeds threshold", () => {
    const strictGuard = new PatchGuard({
      minChangesForDeletionCheck: 4,
      maxDeletionRatio: 0.25,
    });
    const patch = ["- a", "- b", "- c", "+ d"].join("\n");

    const result = strictGuard.checkPatch(patch);
    expect(result.isValid).toBe(false);
    expect(result.violations.some((v) => v.includes("حذف"))).toBe(true);
  });

  it("should accept a clean small patch (rename)", () => {
    const patch = [
      "diff --git a/src/api.ts b/src/api.ts",
      "--- a/src/api.ts",
      "+++ b/src/api.ts",
      "@@ -1,2 +1,2 @@",
      "- return user.user_name;",
      "+ return user.username;",
    ].join("\n");

    const result = guard.checkPatch(patch);
    expect(result.isValid).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it("should reject patch modifying test files via +++, diff --git, quoted paths, or rename headers", () => {
    const patchFromHeader = `--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n- old test\n+ new test`;
    const patchFromGitHeader = `diff --git a/src/bar.spec.ts b/src/bar.spec.ts\n- a\n+ b`;
    const patchQuoted = `diff --git "a/src/my.test.ts" "b/src/my.test.ts"\n- a\n+ b`;
    const patchRename = `rename from src/old.ts\nrename to src/new.spec.ts`;

    expect(guard.checkPatch(patchFromHeader).isValid).toBe(false);
    expect(guard.checkPatch(patchFromHeader).violations).toContain(
      "پچ شامل تغییر در فایل‌های تست است.",
    );
    expect(guard.checkPatch(patchFromGitHeader).isValid).toBe(false);
    expect(guard.checkPatch(patchQuoted).isValid).toBe(false);
    expect(guard.checkPatch(patchRename).isValid).toBe(false);
  });

  it("should reject patch modifying generated types files", () => {
    const patch = [
      "--- a/src/generated-types.d.ts",
      "+++ b/src/generated-types.d.ts",
      "- export interface User { user_name: string }",
      "+ export interface User { username: string }",
    ].join("\n");

    const result = guard.checkPatch(patch);
    expect(result.isValid).toBe(false);
    expect(result.violations.some((v) => v.includes("فایل‌های تولیدشده"))).toBe(
      true,
    );
  });

  it("should not flag non-test files even if a test file name appears in comments", () => {
    const patch = [
      "--- a/src/api.ts",
      "+++ b/src/api.ts",
      "+ // see src/foo.test.ts for usage",
      "- return user.user_name;",
      "+ return user.username;",
    ].join("\n");

    const result = guard.checkPatch(patch);
    expect(result.isValid).toBe(true);
  });

  it("should honor custom testFilesPattern passed to checkPatch", () => {
    const patch = `--- a/src/e2e/login.e2e.ts\n+++ b/src/e2e/login.e2e.ts\n- a\n+ b`;
    const result = guard.checkPatch(patch, /\.e2e\.ts$/);

    expect(result.isValid).toBe(false);
  });

  it("should honor custom options passed to constructor", () => {
    const customGuard = new PatchGuard({
      blockTsNocheck: false,
      blockAsUnknownAs: false,
    });

    expect(
      customGuard.checkPatch(`+ // @ts-nocheck\n+ const x = 1;`).isValid,
    ).toBe(true);
    expect(
      customGuard.checkPatch(`+ const x = data as unknown as User;`).isValid,
    ).toBe(true);
  });

  it("should checkEdits and reject test/generated files", () => {
    const result = guard.checkEdits([
      {
        file: "src/foo.test.ts",
        search: "old",
        replace: "new",
      },
    ]);

    expect(result.isValid).toBe(false);
    expect(result.violations.some((v) => v.includes("فایل‌های تست"))).toBe(
      true,
    );
  });

  it("should checkEdits and accept clean edits", () => {
    const result = guard.checkEdits([
      {
        file: "src/api.ts",
        search: "return user.user_name;",
        replace: "return user.username;",
      },
    ]);

    expect(result.isValid).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it("should checkEdits and flag forbidden patterns in search/replace text", () => {
    const result = guard.checkEdits([
      {
        file: "src/api.ts",
        search: "return user.user_name;",
        replace: "return (user as any).user_name;",
      },
    ]);

    expect(result.isValid).toBe(false);
    expect(result.violations.some((v) => v.includes("as any"))).toBe(true);
  });

  it("should normalize quoted and prefixed paths when extracting touched files", () => {
    const patch = [
      'diff --git "a/src/my.test.ts" "b/src/my.test.ts"',
      "--- a/src/my.test.ts",
      "+++ b/src/my.test.ts",
      "- a",
      "+ b",
    ].join("\n");

    const result = guard.checkPatch(patch);
    expect(result.isValid).toBe(false);
    expect(result.violations.some((v) => v.includes("فایل‌های تست"))).toBe(
      true,
    );
  });
});
