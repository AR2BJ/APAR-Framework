import * as fs from "fs";
import * as path from "path";

import { execSync } from "child_process";

export interface TestRunnerOptions {
  /** دستور اجرای تست؛ اگر مشخص نشود از package.json یا پیش‌فرض npm test استفاده می‌شود */
  command?: string;
  timeoutMs?: number;
  maxBufferBytes?: number;
}

export interface TestRunResult {
  success: boolean;
  exitCode: number;
  output: string;
  durationMs: number;
  command: string;
  skipped?: boolean;
  skipReason?: string;
}

export class TestRunner {
  private readonly repoPath: string;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly customCommand?: string;

  constructor(repoPath: string, options: TestRunnerOptions = {}) {
    this.repoPath = path.resolve(repoPath);
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.maxBufferBytes = options.maxBufferBytes ?? 10 * 1024 * 1024;
    this.customCommand = options.command;
  }

  /**
   * آزمون‌های رگرسیون مخزن را اجرا می‌کند.
   * اگر اسکریپت test در package.json تعریف نشده باشد، به‌صورت امن skip می‌شود.
   */
  public run(): TestRunResult {
    const startTime = Date.now();
    const resolvedCommand = this.resolveTestCommand();

    if (!resolvedCommand) {
      return {
        success: true,
        exitCode: 0,
        output: "",
        durationMs: 0,
        command: "",
        skipped: true,
        skipReason: "No valid test script found in package.json.",
      };
    }

    console.log(
      `[TestRunner] Running '${resolvedCommand}' in ${this.repoPath}...`,
    );

    try {
      const output = execSync(resolvedCommand, {
        cwd: this.repoPath,
        stdio: "pipe",
        timeout: this.timeoutMs,
        maxBuffer: this.maxBufferBytes,
        env: { ...process.env, CI: "true" },
      }).toString("utf8");

      const durationMs = Date.now() - startTime;
      console.log(`[TestRunner] Tests passed (${durationMs}ms).`);

      return {
        success: true,
        exitCode: 0,
        output,
        durationMs,
        command: resolvedCommand,
      };
    } catch (error: any) {
      const stdout = error?.stdout ? error.stdout.toString("utf8") : "";
      const stderr = error?.stderr ? error.stderr.toString("utf8") : "";
      const output = `${stdout}\n${stderr}`.trim();
      const durationMs = Date.now() - startTime;
      const exitCode = typeof error?.status === "number" ? error.status : 1;

      console.warn(
        `[TestRunner] Tests failed (exitCode=${exitCode}, ${durationMs}ms).`,
      );

      return {
        success: false,
        exitCode,
        output,
        durationMs,
        command: resolvedCommand,
      };
    }
  }

  private resolveTestCommand(): string | null {
    if (this.customCommand && this.customCommand.trim().length > 0) {
      return this.customCommand.trim();
    }

    const pkgPath = path.join(this.repoPath, "package.json");
    if (!fs.existsSync(pkgPath)) {
      return null;
    }

    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const testScript = pkg?.scripts?.test;

      if (typeof testScript !== "string" || testScript.trim().length === 0) {
        return null;
      }

      // جلوگیری از اجرای اسکریپت پیش‌فرض npm init که خطا می‌دهد
      if (testScript.includes("no test specified")) {
        return null;
      }

      return "npm test";
    } catch {
      return null;
    }
  }
}
