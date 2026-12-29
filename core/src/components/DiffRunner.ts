import * as fs from "fs";
import * as path from "path";

import { execFileSync } from "child_process";

export interface RawChange {
  type: "added" | "deleted" | "modified" | string;
  path: string;
  oldValue?: unknown;
  newValue?: unknown;
  description: string;
}

export interface DiffRunnerOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
  oasdiffBin?: string;
}

export class DiffRunner {
  private readonly oldSpecPath: string;
  private readonly newSpecPath: string;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly oasdiffBin: string;

  constructor(
    oldSpecPath: string,
    newSpecPath: string,
    options: DiffRunnerOptions = {},
  ) {
    this.oldSpecPath = path.resolve(oldSpecPath);
    this.newSpecPath = path.resolve(newSpecPath);
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxBufferBytes = options.maxBufferBytes ?? 10 * 1024 * 1024;
    this.oasdiffBin = options.oasdiffBin ?? "oasdiff";
  }

  public run(): { rawJson: Record<string, unknown>; changes: RawChange[] } {
    console.log(`[DiffRunner] Comparing specs:`);
    console.log(`  - Old: ${this.oldSpecPath}`);
    console.log(`  - New: ${this.newSpecPath}`);

    if (!fs.existsSync(this.oldSpecPath)) {
      throw new Error(`Old spec not found: ${this.oldSpecPath}`);
    }
    if (!fs.existsSync(this.newSpecPath)) {
      throw new Error(`New spec not found: ${this.newSpecPath}`);
    }

    const args = ["diff", this.oldSpecPath, this.newSpecPath, "--format=json"];
    let rawOutput = "";

    try {
      rawOutput = execFileSync(this.oasdiffBin, args, {
        stdio: "pipe",
        timeout: this.timeoutMs,
        maxBuffer: this.maxBufferBytes,
      }).toString("utf8");
    } catch (error: unknown) {
      const err = error as {
        stdout?: Buffer | string;
        stderr?: Buffer | string;
        message?: string;
      };
      const stdout = err?.stdout ? err.stdout.toString("utf8") : "";
      const stderr = err?.stderr ? err.stderr.toString("utf8") : "";
      if (stdout.trim()) {
        rawOutput = stdout;
      } else {
        throw new Error(
          `oasdiff failed: ${(stderr || err?.message || "").trim()}`,
        );
      }
    }

    if (!rawOutput.trim()) {
      console.log("[DiffRunner] No differences detected.");
      return { rawJson: {}, changes: [] };
    }

    let parsedOutput: Record<string, unknown>;
    try {
      parsedOutput = JSON.parse(rawOutput) as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        `DiffRunner failed to parse oasdiff JSON output: ${String(err)}\nOutput snippet: ${rawOutput.slice(0, 300)}`,
      );
    }

    const changes: RawChange[] = [];
    this.traverse(parsedOutput, "", changes);

    console.log(`[DiffRunner] Extracted ${changes.length} granular changes.`);
    return { rawJson: parsedOutput, changes };
  }

  /**
   * کل درخت را پیمایش می‌کند و added / deleted / modified ({ from, to }) را ثبت می‌کند.
   */
  private traverse(
    node: unknown,
    currentPath: string,
    changes: RawChange[],
  ): void {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;

    const record = node as Record<string, unknown>;
    const safePath = currentPath || "/";

    // تشخیص تغییر مقدار/نوع در خروجی oasdiff ({ from, to })
    if ("from" in record && "to" in record) {
      const oldVal =
        typeof record.from === "string"
          ? record.from
          : JSON.stringify(record.from);
      const newVal =
        typeof record.to === "string" ? record.to : JSON.stringify(record.to);
      changes.push({
        type: "modified",
        path: safePath,
        oldValue: record.from,
        newValue: record.to,
        description: `changed from '${oldVal}' to '${newVal}' at ${safePath}`,
      });
    }

    if (Array.isArray(record.added)) {
      for (const item of record.added) {
        const val = typeof item === "string" ? item : JSON.stringify(item);
        changes.push({
          type: "added",
          path: safePath,
          newValue: item,
          description: `'${val}' added at ${safePath}`,
        });
      }
    }

    if (Array.isArray(record.deleted)) {
      for (const item of record.deleted) {
        const val = typeof item === "string" ? item : JSON.stringify(item);
        changes.push({
          type: "deleted",
          path: safePath,
          oldValue: item,
          description: `'${val}' removed at ${safePath}`,
        });
      }
    }

    for (const [key, value] of Object.entries(record)) {
      if (
        key === "added" ||
        key === "deleted" ||
        key === "from" ||
        key === "to"
      ) {
        continue;
      }
      if (value && typeof value === "object") {
        this.traverse(value, `${currentPath}/${key}`, changes);
      }
    }
  }
}
