export interface GuardResult {
  isValid: boolean;
  violations: string[];
}

export interface PatchGuardOptions {
  minChangesForDeletionCheck?: number;
  maxDeletionRatio?: number;
  testFilesPattern?: RegExp;
}

export class PatchGuard {
  private readonly minChangesForDeletionCheck: number;
  private readonly maxDeletionRatio: number;
  private readonly testFilesPattern: RegExp;

  constructor(options: PatchGuardOptions = {}) {
    this.minChangesForDeletionCheck = options.minChangesForDeletionCheck ?? 5;
    this.maxDeletionRatio = options.maxDeletionRatio ?? 0.3;
    this.testFilesPattern =
      options.testFilesPattern ?? /\.(test|spec)\.[jt]sx?$/;
  }

  public checkPatch(patchText: string, testFilesPattern?: RegExp): GuardResult {
    const violations: string[] = [];
    const activeTestPattern = testFilesPattern ?? this.testFilesPattern;

    // 1. بررسی @ts-ignore و @ts-expect-error در محتوای پچ
    if (/@ts-ignore|@ts-expect-error/.test(patchText)) {
      violations.push(
        "پچ شامل @ts-ignore یا @ts-expect-error است (دور زدن کامپایلر).",
      );
    }

    // 2. بررسی as any
    if (/\bas\s+any\b/.test(patchText)) {
      violations.push('پچ شامل استفاده از "as any" است (دور زدن تایپ).');
    }

    const lines = patchText.split(/\r?\n/);

    // 3. بررسی تغییر فایل‌های تست فقط بر اساس مسیر فایل‌های ویرایش‌شده
    const touchedFiles = this.extractTouchedFiles(lines);
    if (touchedFiles.some((filePath) => activeTestPattern.test(filePath))) {
      violations.push("پچ شامل تغییر در فایل‌های تست است.");
    }

    // 4. بررسی حذف خالص روی خطوط واقعی diff (بدون هدرها و متادیتا)
    let addedLines = 0;
    let deletedLines = 0;

    for (const line of lines) {
      if (this.isDiffMetadataLine(line)) {
        continue;
      }

      if (line.startsWith("+")) {
        addedLines++;
      } else if (line.startsWith("-")) {
        deletedLines++;
      }
    }

    const totalChanges = addedLines + deletedLines;
    const netDeletions = Math.max(0, deletedLines - addedLines);

    if (totalChanges >= this.minChangesForDeletionCheck) {
      const netDeletionRatio = netDeletions / totalChanges;
      if (netDeletionRatio > this.maxDeletionRatio) {
        const percent = Math.round(this.maxDeletionRatio * 100);
        violations.push(
          `پچ بیش از ${percent}٪ حذف خالص دارد (${netDeletions} از ${totalChanges}). احتمال حذف کد مشروع.`,
        );
      }
    }

    return {
      isValid: violations.length === 0,
      violations,
    };
  }

  private isDiffMetadataLine(line: string): boolean {
    return (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("@@ ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("old mode ") ||
      line.startsWith("new mode ") ||
      line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("dissimilarity index ") ||
      line.startsWith("\\ No newline at end of file")
    );
  }

  private unquoteGitPath(raw: string): string {
    const trimmed = raw.trim().split("\t")[0].trim();
    if (
      trimmed.startsWith('"') &&
      trimmed.endsWith('"') &&
      trimmed.length >= 2
    ) {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    return trimmed;
  }

  private normalizeRepoPath(filePath: string): string {
    return this.unquoteGitPath(filePath)
      .replace(/\\/g, "/")
      .replace(/^[ab]\//, "")
      .replace(/^\.?\//, "");
  }

  private extractTouchedFiles(lines: string[]): string[] {
    const files = new Set<string>();

    for (const line of lines) {
      if (line.startsWith("+++ ")) {
        const rawTarget = this.unquoteGitPath(line.slice(4));
        if (rawTarget && rawTarget !== "/dev/null") {
          files.add(this.normalizeRepoPath(rawTarget));
        }
      } else if (line.startsWith("rename to ")) {
        const target = this.normalizeRepoPath(line.slice("rename to ".length));
        if (target && target !== "/dev/null") {
          files.add(target);
        }
      } else if (line.startsWith("diff --git ")) {
        const rest = line.slice("diff --git ".length).trim();
        const quotedMatch = rest.match(/^"([^"]+)"\s+"([^"]+)"$/);
        if (quotedMatch?.[2]) {
          const target = this.normalizeRepoPath(quotedMatch[2]);
          if (target && target !== "/dev/null") {
            files.add(target);
          }
          continue;
        }

        const plainMatch = rest.match(/^(\S+)\s+(\S+)$/);
        if (plainMatch?.[2]) {
          const target = this.normalizeRepoPath(plainMatch[2]);
          if (target && target !== "/dev/null") {
            files.add(target);
          }
        }
      }
    }

    return Array.from(files);
  }
}
