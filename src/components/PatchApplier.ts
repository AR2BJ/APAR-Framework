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

  constructor(repoPath: string, options: PatchApplierOptions = {}) {
    this.repoRoot = path.resolve(repoPath);
    this.forbiddenPatterns = options.forbiddenPatterns ?? [
      /(?:^|\/)node_modules\//,
      /(?:^|\/)\.git\//,
      /\.(test|spec)\.[jt]sx?$/,
      /(?:^|\/)__tests__\//,
      /generated-types\.d?\.ts$/,
    ];
  }

  /**
   * اعمال اتمی مجموعه‌ای از ویرایش‌های search/replace روی مخزن.
   * اگر هر edit نامعتبر باشد یا search دقیقاً یک‌بار پیدا نشود، هیچ فایلی تغییر نمی‌کند.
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
      const matchCount = this.countOccurrences(current, edit.search);

      if (matchCount === 0) {
        errors.push(`عبارت search در فایل '${edit.file}' یافت نشد (۰ مورد).`);
      } else if (matchCount > 1) {
        errors.push(
          `عبارت search در فایل '${edit.file}' یکتا نیست (${matchCount} مورد یافت شد).`,
        );
      } else {
        const updated = current.replace(edit.search, edit.replace);
        stagedContents.set(absPath, updated);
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
