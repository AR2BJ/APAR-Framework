import * as fs from "fs";
import * as path from "path";

import { execFileSync } from "child_process";

export interface SearchReplaceEdit {
  file: string;
  search: string;
  replace: string;
}

export interface PatchApplierOptions {
  /** الگوهای مسیر فایل‌های ممنوع (مثلاً تست یا تایپ‌های تولیدشده) */
  forbiddenPatterns?: RegExp[];
  /** استفاده از git apply به جای ویرایش اتمی search/replace (اختیاری) */
  useGitWorktreeCheck?: boolean;
  /** اجازه به fallbackهای کنترل‌شده (نرمال‌سازی CRLF، بلوک هم‌تراز یکتا، تغییر نام شناسه) */
  allowFuzzyFallback?: boolean;
  /** محدود کردن fallback تغییر نام شناسه به رخدادهای موجود در search/replace به‌جای کل فایل */
  strictRenameScope?: boolean;
  /** حداکثر ابعاد ماتریس LCS برای ساخت unified diff */
  maxDiffMatrixCells?: number;
}

export interface ApplyResult {
  applied: boolean;
  touchedFiles: string[];
  unifiedDiff: string;
  errors: string[];
}

export class PatchApplier {
  private readonly repoRoot: string;
  private readonly realRepoRoot: string;
  private readonly forbiddenPatterns: RegExp[];
  private readonly allowFuzzyFallback: boolean;
  private readonly strictRenameScope: boolean;
  private readonly maxDiffMatrixCells: number;

  constructor(repoPath: string, options: PatchApplierOptions = {}) {
    this.repoRoot = path.resolve(repoPath);
    this.realRepoRoot = this.safeRealpath(this.repoRoot);
    this.forbiddenPatterns = options.forbiddenPatterns ?? [
      /(?:^|\/)node_modules\//,
      /(?:^|\/)\.git\//,
      /\.(test|spec)\.[jt]sx?$/,
      /(?:^|\/)__tests__\//,
      /generated-types\.d?\.ts$/,
    ];
    this.allowFuzzyFallback = options.allowFuzzyFallback ?? true;
    this.strictRenameScope = options.strictRenameScope ?? true;
    this.maxDiffMatrixCells = options.maxDiffMatrixCells ?? 4_000_000;
  }

  private safeRealpath(targetPath: string): string {
    try {
      return fs.realpathSync(targetPath);
    } catch {
      const parent = path.dirname(targetPath);
      if (parent === targetPath) return path.resolve(targetPath);
      return path.join(this.safeRealpath(parent), path.basename(targetPath));
    }
  }

  private normalizeRelPath(filePath: string): string {
    return filePath
      .replace(/\\/g, "/")
      .replace(/^\.?\//, "")
      .replace(/^\/+/, "");
  }

  /**
   * اعمال اتمی مجموعه‌ای از ویرایش‌های search/replace روی مخزن.
   * اگر هر edit نامعتبر باشد یا نتوان به‌صورت یکتا و ایمن اعمالش کرد، هیچ فایلی تغییر نمی‌کند.
   */
  public applyEdits(edits: SearchReplaceEdit[]): ApplyResult {
    const errors: string[] = [];

    if (!Array.isArray(edits) || edits.length === 0) {
      return {
        applied: false,
        touchedFiles: [],
        unifiedDiff: "",
        errors: ["هیچ ویرایشی (edits) برای اعمال ارسال نشده است."],
      };
    }

    // 1. اعتبارسنجی مسیرها و مجوزها قبل از هرگونه خواندن/نوشتن
    const resolvedTargets = new Map<string, string>();
    const normalizedEdits: SearchReplaceEdit[] = [];

    for (const edit of edits) {
      const normFile = this.normalizeRelPath(edit.file);
      const check = this.resolveAllowedPath(normFile);
      if (!check.ok) {
        errors.push(check.reason);
        continue;
      }
      if (!edit.search || edit.search.length === 0) {
        errors.push(`فیلد search برای فایل '${normFile}' خالی است.`);
        continue;
      }
      resolvedTargets.set(normFile, check.absPath);
      normalizedEdits.push({ ...edit, file: normFile });
    }

    if (errors.length > 0) {
      return { applied: false, touchedFiles: [], unifiedDiff: "", errors };
    }

    // 2. خواندن وضعیت اولیه و شبیه‌سازی اعمال روی حافظه (Atomic staging)
    const originalContents = new Map<string, string>();
    const stagedContents = new Map<string, string>();

    for (const [relFile, absPath] of resolvedTargets.entries()) {
      if (!fs.existsSync(absPath)) {
        errors.push(`فایل هدف وجود ندارد: ${relFile}`);
        continue;
      }
      const symlinkCheck = this.verifyNoSymlinkEscape(absPath);
      if (!symlinkCheck.ok) {
        errors.push(symlinkCheck.reason);
        continue;
      }
      if (!originalContents.has(absPath)) {
        const content = fs.readFileSync(absPath, "utf8");
        originalContents.set(absPath, content);
        stagedContents.set(absPath, content);
      }
    }

    if (errors.length > 0) {
      return { applied: false, touchedFiles: [], unifiedDiff: "", errors };
    }

    for (const edit of normalizedEdits) {
      const absPath = resolvedTargets.get(edit.file)!;
      const current = stagedContents.get(absPath)!;
      const result = this.applySingleEdit(current, edit);

      if (!result.ok) {
        errors.push(`در فایل '${edit.file}': ${result.error}`);
      } else {
        stagedContents.set(absPath, result.updated);
      }
    }

    if (errors.length > 0) {
      return { applied: false, touchedFiles: [], unifiedDiff: "", errors };
    }

    // 3. نوشتن اتمی با امکان rollback کامل و پاک‌سازی فایل‌های موقت
    const writtenFiles: string[] = [];
    try {
      for (const [absPath, nextContent] of stagedContents.entries()) {
        const prevContent = originalContents.get(absPath)!;
        if (prevContent === nextContent) continue;

        this.writeFileAtomic(absPath, nextContent);
        writtenFiles.push(absPath);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      for (const absPath of writtenFiles) {
        try {
          this.writeFileAtomic(absPath, originalContents.get(absPath)!);
        } catch {
          // نادیده گرفتن خطای ثانویه در rollback
        }
      }
      return {
        applied: false,
        touchedFiles: [],
        unifiedDiff: "",
        errors: [`خطا در اعمال اتمی فایل‌ها و rollback انجام شد: ${message}`],
      };
    }

    const touchedRelFiles = writtenFiles.map((absPath) =>
      path.relative(this.repoRoot, absPath).replace(/\\/g, "/"),
    );
    const unifiedDiff = this.buildUnifiedDiff(originalContents, stagedContents);

    return {
      applied: true,
      touchedFiles: touchedRelFiles,
      unifiedDiff,
      errors: [],
    };
  }

  private writeFileAtomic(absPath: string, content: string): void {
    const tmpPath = `${absPath}.apar-tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
    try {
      fs.writeFileSync(tmpPath, content, "utf8");
      fs.renameSync(tmpPath, absPath);
    } finally {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // نادیده گرفتن خطای پاک‌سازی فایل موقت
        }
      }
    }
  }

  private applySingleEdit(
    content: string,
    edit: SearchReplaceEdit,
  ): { ok: true; updated: string } | { ok: false; error: string } {
    // 1. تطبیق دقیق
    const exactCount = this.countOccurrences(content, edit.search);
    if (exactCount === 1) {
      return { ok: true, updated: content.replace(edit.search, edit.replace) };
    }

    const oldIdent = edit.search.trim();
    const newIdent = edit.replace.trim();
    const identRegex = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
    const isIdentifierRename =
      identRegex.test(oldIdent) &&
      identRegex.test(newIdent) &&
      oldIdent !== newIdent;

    if (exactCount > 1 && !this.allowFuzzyFallback) {
      return {
        ok: false,
        error: `عبارت search یکتا نیست (${exactCount} مورد یافت شد).`,
      };
    }

    if (!this.allowFuzzyFallback) {
      return { ok: false, error: "عبارت search یافت نشد (۰ مورد)." };
    }

    // 2. نرمال‌سازی CRLF -> LF (فقط وقتی search چندخطی/عبارتی باشد، نه rename تک‌شناسه)
    const normalizedContent = content.replace(/\r\n/g, "\n");
    const normalizedSearch = edit.search.replace(/\r\n/g, "\n");
    const normalizedReplace = edit.replace.replace(/\r\n/g, "\n");

    if (!isIdentifierRename) {
      const normCount = this.countOccurrences(
        normalizedContent,
        normalizedSearch,
      );
      if (normCount === 1) {
        const updated = normalizedContent.replace(
          normalizedSearch,
          normalizedReplace,
        );
        return {
          ok: true,
          updated: content.includes("\r\n")
            ? updated.replace(/\n/g, "\r\n")
            : updated,
        };
      }
      if (normCount > 1) {
        return {
          ok: false,
          error: `عبارت search پس از نرمال‌سازی یکتا نیست (${normCount} مورد).`,
        };
      }

      // 3. تطبیق بلوکی با خطوط trim‌شده (فقط وقتی دقیقاً یک بلاک منطبق باشد)
      const blockMatch = this.tryBlockMatch(
        normalizedContent,
        normalizedSearch,
        normalizedReplace,
      );
      if (blockMatch.status === "unique") {
        return {
          ok: true,
          updated: content.includes("\r\n")
            ? blockMatch.updated.replace(/\n/g, "\r\n")
            : blockMatch.updated,
        };
      }
      if (blockMatch.status === "ambiguous") {
        return {
          ok: false,
          error: `بلوک search در تطبیق نرمال‌شده یکتا نیست (${blockMatch.count} مورد).`,
        };
      }
    }

    // 4. Fallback کنترل‌شده برای تغییر نام/فیلد تک‌شناسه
    if (isIdentifierRename) {
      const propRegex = new RegExp(
        `(\\.)\\b${this.escapeRegExp(oldIdent)}\\b`,
        "g",
      );
      const matches = normalizedContent.match(propRegex);
      if (matches && matches.length > 0) {
        if (this.strictRenameScope && matches.length > 1) {
          return {
            ok: false,
            error: `تغییر نام '${oldIdent}' در حالت محدود یکتا نیست (${matches.length} مورد property-access یافت شد).`,
          };
        }
        const updated = normalizedContent.replace(propRegex, `$1${newIdent}`);
        return {
          ok: true,
          updated: content.includes("\r\n")
            ? updated.replace(/\n/g, "\r\n")
            : updated,
        };
      }
    }

    if (exactCount > 1) {
      return {
        ok: false,
        error: `عبارت search یکتا نیست (${exactCount} مورد یافت شد).`,
      };
    }

    return { ok: false, error: "عبارت search یافت نشد (۰ مورد)." };
  }

  private tryBlockMatch(
    content: string,
    search: string,
    replace: string,
  ):
    | { status: "unique"; updated: string }
    | { status: "ambiguous"; count: number }
    | { status: "none" } {
    const contentLines = content.split("\n");
    const searchLines = search.split("\n").map((l) => l.trim());
    const replaceLines = replace.split("\n");

    if (searchLines.length === 0 || searchLines.every((l) => l.length === 0)) {
      return { status: "none" };
    }

    const matches: number[] = [];
    for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
      let allMatch = true;
      for (let j = 0; j < searchLines.length; j++) {
        if (contentLines[i + j].trim() !== searchLines[j]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        matches.push(i);
      }
    }

    if (matches.length === 0) return { status: "none" };
    if (matches.length > 1) {
      return { status: "ambiguous", count: matches.length };
    }

    const startIdx = matches[0];
    const firstIndent = contentLines[startIdx].match(/^\s*/)?.[0] ?? "";
    const indentedReplace = replaceLines.map((line) => {
      if (line.trim().length === 0) return line;
      return line.startsWith(" ") || line.startsWith("\t")
        ? line
        : `${firstIndent}${line}`;
    });

    const nextLines = [
      ...contentLines.slice(0, startIdx),
      ...indentedReplace,
      ...contentLines.slice(startIdx + searchLines.length),
    ];
    return { status: "unique", updated: nextLines.join("\n") };
  }

  private escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  /**
   * بررسی dry-run برای unified diff با git apply --check (در صورت نیاز به مسیر جایگزین)
   */
  public checkUnifiedDiff(patchText: string): { ok: boolean; error?: string } {
    const tmpPatch = path.join(
      this.repoRoot,
      `.apar-check-${process.pid}.patch`,
    );
    try {
      fs.writeFileSync(tmpPatch, patchText, "utf8");
      execFileSync("git", ["apply", "--check", tmpPatch], {
        cwd: this.repoRoot,
        stdio: "pipe",
      });
      return { ok: true };
    } catch (err: unknown) {
      const execErr = err as { stderr?: Buffer; message?: string };
      const stderr = execErr?.stderr ? execErr.stderr.toString("utf8") : "";
      return {
        ok: false,
        error: stderr || execErr?.message || "git apply --check failed",
      };
    } finally {
      if (fs.existsSync(tmpPatch)) {
        fs.unlinkSync(tmpPatch);
      }
    }
  }

  private verifyNoSymlinkEscape(
    absPath: string,
  ): { ok: true } | { ok: false; reason: string } {
    const realTarget = this.safeRealpath(absPath);
    const rootWithSep = this.realRepoRoot.endsWith(path.sep)
      ? this.realRepoRoot
      : `${this.realRepoRoot}${path.sep}`;

    if (
      realTarget !== this.realRepoRoot &&
      !realTarget.startsWith(rootWithSep)
    ) {
      return {
        ok: false,
        reason: `مسیر symlink خارج از مخزن مجاز نیست: ${absPath}`,
      };
    }
    return { ok: true };
  }

  private resolveAllowedPath(
    targetFile: string,
  ): { ok: true; absPath: string } | { ok: false; reason: string } {
    const normalizedRel = this.normalizeRelPath(targetFile);
    const absPath = path.resolve(this.repoRoot, normalizedRel);
    const rootWithSep = this.repoRoot.endsWith(path.sep)
      ? this.repoRoot
      : `${this.repoRoot}${path.sep}`;

    if (absPath !== this.repoRoot && !absPath.startsWith(rootWithSep)) {
      return {
        ok: false,
        reason: `مسیر خارج از مخزن مجاز نیست: ${targetFile}`,
      };
    }

    const relForMatch = path
      .relative(this.repoRoot, absPath)
      .replace(/\\/g, "/");
    if (this.forbiddenPatterns.some((re) => re.test(relForMatch))) {
      return { ok: false, reason: `تغییر این فایل مجاز نیست: ${targetFile}` };
    }

    const symlinkCheck = this.verifyNoSymlinkEscape(absPath);
    if (!symlinkCheck.ok) {
      return { ok: false, reason: symlinkCheck.reason };
    }

    return { ok: true, absPath };
  }

  private countOccurrences(haystack: string, needle: string): number {
    let count = 0;
    let idx = haystack.indexOf(needle);
    while (idx !== -1) {
      count++;
      idx = haystack.indexOf(needle, idx + needle.length);
    }
    return count;
  }

  private buildUnifiedDiff(
    beforeMap: Map<string, string>,
    afterMap: Map<string, string>,
  ): string {
    const chunks: string[] = [];

    for (const [absPath, beforeText] of beforeMap.entries()) {
      const afterText = afterMap.get(absPath) ?? beforeText;
      if (beforeText === afterText) continue;

      const rel = path.relative(this.repoRoot, absPath).replace(/\\/g, "/");
      const beforeLines = beforeText.split(/\r?\n/);
      const afterLines = afterText.split(/\r?\n/);

      // محاسبهٔ LCS ساده برای حفظ ترتیب و تکرار خطوط در diff
      const m = beforeLines.length;
      const n = afterLines.length;

      const hunkLines: string[] = [];

      if ((m + 1) * (n + 1) <= this.maxDiffMatrixCells) {
        const dp: number[][] = Array.from({ length: m + 1 }, () =>
          new Array<number>(n + 1).fill(0),
        );
        for (let i = m - 1; i >= 0; i--) {
          for (let j = n - 1; j >= 0; j--) {
            dp[i][j] =
              beforeLines[i] === afterLines[j]
                ? 1 + dp[i + 1][j + 1]
                : Math.max(dp[i + 1][j], dp[i][j + 1]);
          }
        }

        let i = 0;
        let j = 0;
        while (i < m && j < n) {
          if (beforeLines[i] === afterLines[j]) {
            hunkLines.push(` ${beforeLines[i]}`);
            i++;
            j++;
          } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            hunkLines.push(`-${beforeLines[i]}`);
            i++;
          } else {
            hunkLines.push(`+${afterLines[j]}`);
            j++;
          }
        }
        while (i < m) {
          hunkLines.push(`-${beforeLines[i]}`);
          i++;
        }
        while (j < n) {
          hunkLines.push(`+${afterLines[j]}`);
          j++;
        }
      } else {
        for (const line of beforeLines) hunkLines.push(`-${line}`);
        for (const line of afterLines) hunkLines.push(`+${line}`);
      }

      chunks.push(`--- a/${rel}`);
      chunks.push(`+++ b/${rel}`);
      chunks.push(`@@ -1,${m} +1,${n} @@`);
      chunks.push(...hunkLines);
    }

    return chunks.join("\n");
  }
}
