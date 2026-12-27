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
}

export interface ApplyResult {
  applied: boolean;
  touchedFiles: string[];
  unifiedDiff: string;
  errors: string[];
}

export class PatchApplier {
  private readonly repoRoot: string;
  private readonly forbiddenPatterns: RegExp[];
  private readonly allowFuzzyFallback: boolean;

  constructor(repoPath: string, options: PatchApplierOptions = {}) {
    this.repoRoot = path.resolve(repoPath);
    this.forbiddenPatterns = options.forbiddenPatterns ?? [
      /(?:^|\/)node_modules\//,
      /(?:^|\/)\.git\//,
      /\.(test|spec)\.[jt]sx?$/,
      /(?:^|\/)__tests__\//,
      /generated-types\.d?\.ts$/,
    ];
    this.allowFuzzyFallback = options.allowFuzzyFallback ?? true;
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
    for (const edit of edits) {
      const check = this.resolveAllowedPath(edit.file);
      if (!check.ok) {
        errors.push(check.reason);
        continue;
      }
      if (!edit.search || edit.search.length === 0) {
        errors.push(`فیلد search برای فایل '${edit.file}' خالی است.`);
        continue;
      }
      resolvedTargets.set(edit.file, check.absPath);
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
      if (!originalContents.has(absPath)) {
        const content = fs.readFileSync(absPath, "utf8");
        originalContents.set(absPath, content);
        stagedContents.set(absPath, content);
      }
    }

    if (errors.length > 0) {
      return { applied: false, touchedFiles: [], unifiedDiff: "", errors };
    }

    for (const edit of edits) {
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

    // 3. نوشتن اتمی با امکان rollback کامل در صورت خطای I/O
    const writtenFiles: string[] = [];
    try {
      for (const [absPath, nextContent] of stagedContents.entries()) {
        const prevContent = originalContents.get(absPath)!;
        if (prevContent === nextContent) continue;

        const tmpPath = `${absPath}.apar-tmp-${process.pid}`;
        fs.writeFileSync(tmpPath, nextContent, "utf8");
        fs.renameSync(tmpPath, absPath);
        writtenFiles.push(absPath);
      }
    } catch (err: any) {
      for (const absPath of writtenFiles) {
        try {
          fs.writeFileSync(absPath, originalContents.get(absPath)!, "utf8");
        } catch {
          // نادیده گرفتن خطای ثانویه در rollback
        }
      }
      return {
        applied: false,
        touchedFiles: [],
        unifiedDiff: "",
        errors: [
          `خطا در اعمال اتمی فایل‌ها و rollback انجام شد: ${err?.message || err}`,
        ],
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

    // 4. Fallback عمومی برای تغییر نام/فیلد تک‌شناسه (مثلاً user_name -> username)
    if (isIdentifierRename) {
      const propRegex = new RegExp(
        `(\\.)\\b${this.escapeRegExp(oldIdent)}\\b`,
        "g",
      );
      if (propRegex.test(normalizedContent)) {
        const updated = normalizedContent.replace(
          new RegExp(`(\\.)\\b${this.escapeRegExp(oldIdent)}\\b`, "g"),
          `$1${newIdent}`,
        );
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
    const indentedReplace = replaceLines.map((line, idx) => {
      if (line.trim().length === 0) return line;
      return line.startsWith(" ") || line.startsWith("\t")
        ? line
        : idx === 0
          ? `${firstIndent}${line}`
          : line;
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
    } catch (err: any) {
      const stderr = err?.stderr ? err.stderr.toString("utf8") : "";
      return {
        ok: false,
        error: stderr || err?.message || "git apply --check failed",
      };
    } finally {
      if (fs.existsSync(tmpPatch)) {
        fs.unlinkSync(tmpPatch);
      }
    }
  }

  private resolveAllowedPath(
    targetFile: string,
  ): { ok: true; absPath: string } | { ok: false; reason: string } {
    const normalizedRel = targetFile.replace(/\\/g, "/").replace(/^\/+/, "");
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

      chunks.push(`--- a/${rel}`);
      chunks.push(`+++ b/${rel}`);
      chunks.push(`@@ -1,${beforeLines.length} +1,${afterLines.length} @@`);

      for (const line of beforeLines) {
        if (!afterLines.includes(line)) {
          chunks.push(`-${line}`);
        }
      }
      for (const line of afterLines) {
        if (!beforeLines.includes(line)) {
          chunks.push(`+${line}`);
        }
      }
    }

    return chunks.join("\n");
  }
}
