import * as fs from "fs";
import * as path from "path";

import { execSync } from "child_process";

export interface RawChange {
  type: "added" | "deleted" | string;
  path: string;
  oldValue?: any;
  newValue?: any;
  description: string;
}

export interface DiffRunnerOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
}

export class DiffRunner {
  private readonly oldSpecPath: string;
  private readonly newSpecPath: string;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;

  constructor(
    oldSpecPath: string,
    newSpecPath: string,
    options: DiffRunnerOptions = {},
  ) {
    this.oldSpecPath = path.resolve(oldSpecPath);
    this.newSpecPath = path.resolve(newSpecPath);
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxBufferBytes = options.maxBufferBytes ?? 10 * 1024 * 1024;
  }

  public run(): { rawJson: any; changes: RawChange[] } {
    console.log(`[DiffRunner] Comparing specs:`);
    console.log(`  - Old: ${this.oldSpecPath}`);
    console.log(`  - New: ${this.newSpecPath}`);

    if (!fs.existsSync(this.oldSpecPath)) {
      throw new Error(`Old spec not found: ${this.oldSpecPath}`);
    }
    if (!fs.existsSync(this.newSpecPath)) {
      throw new Error(`New spec not found: ${this.newSpecPath}`);
    }

    const command = `oasdiff diff "${this.oldSpecPath}" "${this.newSpecPath}" --format=json`;
    let rawOutput = "";

    try {
      rawOutput = execSync(command, {
        stdio: "pipe",
        timeout: this.timeoutMs,
        maxBuffer: this.maxBufferBytes,
      }).toString("utf8");
    } catch (error: any) {
      const stdout = error?.stdout ? error.stdout.toString("utf8") : "";
      const stderr = error?.stderr ? error.stderr.toString("utf8") : "";
      if (stdout.trim()) {
        rawOutput = stdout;
      } else {
        throw new Error(
          `oasdiff failed: ${(stderr || error?.message || "").trim()}`,
        );
      }
    }

    if (!rawOutput.trim()) {
      console.log("[DiffRunner] No differences detected.");
      return { rawJson: {}, changes: [] };
    }

    let parsedOutput: any;
    try {
      parsedOutput = JSON.parse(rawOutput);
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
   * کل درخت را پیمایش می‌کند و هر جا added/deleted پیدا کرد، ثبت می‌کند.
   */
  private traverse(node: any, currentPath: string, changes: RawChange[]): void {
    if (!node || typeof node !== "object") return;

    const safePath = currentPath || "/";

    if (Array.isArray(node.added)) {
      for (const item of node.added) {
        const val = typeof item === "string" ? item : JSON.stringify(item);
        changes.push({
          type: "added",
          path: safePath,
          newValue: item,
          description: `'${val}' added at ${safePath}`,
        });
      }
    }

    if (Array.isArray(node.deleted)) {
      for (const item of node.deleted) {
        const val = typeof item === "string" ? item : JSON.stringify(item);
        changes.push({
          type: "deleted",
          path: safePath,
          oldValue: item,
          description: `'${val}' removed at ${safePath}`,
        });
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "added" || key === "deleted") continue;
      if (value && typeof value === "object") {
        this.traverse(value, `${currentPath}/${key}`, changes);
      }
    }
  }
}
