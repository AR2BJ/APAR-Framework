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

    // 3. بررسی تغییر فایل‌های تست فقط بر اساس مسیر فایل‌های ویرایش‌شده (نه کل متن/توضیحات)
    const touchedFiles = this.extractTouchedFiles(lines);
    if (touchedFiles.some((filePath) => activeTestPattern.test(filePath))) {
      violations.push("پچ شامل تغییر در فایل‌های تست است.");
    }

    // 4. بررسی حذف خالص روی خطوط واقعی diff (بدون هدرهای --- / +++ و @@)
    let addedLines = 0;
    let deletedLines = 0;

    for (const line of lines) {
      if (
        line.startsWith("diff --git ") ||
        line.startsWith("index ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        line.startsWith("@@ ")
      ) {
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

  private extractTouchedFiles(lines: string[]): string[] {
    const files = new Set<string>();

    for (const line of lines) {
      if (line.startsWith("+++ ")) {
        const target = line.slice(4).trim().replace(/^b\//, "");
        if (target && target !== "/dev/null") {
          files.add(target);
        }
      } else if (line.startsWith("diff --git ")) {
        const match = line.match(/^diff --git\s+a\/(.+?)\s+b\/(.+)$/);
        if (match?.[2] && match[2] !== "/dev/null") {
          files.add(match[2].trim());
        }
      }
    }

    return Array.from(files);
  }
}
