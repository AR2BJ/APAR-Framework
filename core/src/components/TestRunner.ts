import * as fs from "fs";
import * as path from "path";

import { execSync } from "child_process";

export interface TestRunnerOptions {
  /** دستور اجرای تست؛ اگر مشخص نشود از package.json یا پیش‌فرض npm test استفاده می‌شود */
  command?: string;
  timeoutMs?: number;
  maxBufferBytes?: number;
  maxOutputChars?: number;
}

export interface TestRunResult {
  success: boolean;
  exitCode: number;
  output: string;
  durationMs: number;
  command: string;
  skipped?: boolean;
  skipReason?: string;
  timedOut?: boolean;
  truncated?: boolean;
}

export class TestRunner {
  private readonly repoPath: string;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly maxOutputChars?: number;
  private readonly customCommand?: string;

  constructor(repoPath: string, options: TestRunnerOptions = {}) {
    this.repoPath = path.resolve(repoPath);
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.maxBufferBytes = options.maxBufferBytes ?? 10 * 1024 * 1024;
    this.maxOutputChars = options.maxOutputChars;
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

    if (!fs.existsSync(this.repoPath)) {
      return {
        success: false,
        exitCode: 1,
        output: `Repository path does not exist: ${this.repoPath}`,
        durationMs: Date.now() - startTime,
        command: resolvedCommand,
      };
    }

    console.log(
      `[TestRunner] Running '${resolvedCommand}' in ${this.repoPath}...`,
    );

    try {
      const rawOutput = execSync(resolvedCommand, {
        cwd: this.repoPath,
        stdio: "pipe",
        timeout: this.timeoutMs,
        maxBuffer: this.maxBufferBytes,
        env: this.buildExecEnv(),
      }).toString("utf8");

      const durationMs = Date.now() - startTime;
      const { text, truncated } = this.finalizeOutput(rawOutput);
      console.log(`[TestRunner] Tests passed (${durationMs}ms).`);

      return {
        success: true,
        exitCode: 0,
        output: text,
        durationMs,
        command: resolvedCommand,
        truncated,
      };
    } catch (error: unknown) {
      const err = error as {
        stdout?: Buffer | string;
        stderr?: Buffer | string;
        status?: number | null;
        code?: string;
        signal?: string | null;
        message?: string;
      };

      const stdout = err?.stdout ? err.stdout.toString("utf8") : "";
      const stderr = err?.stderr ? err.stderr.toString("utf8") : "";
      const timedOut = err?.code === "ETIMEDOUT" || err?.signal === "SIGTERM";

      const parts = [stdout, stderr].map((s) => s.trim()).filter(Boolean);
      if (parts.length === 0 && err?.message) {
        parts.push(String(err.message).trim());
      }
      if (timedOut) {
        parts.push(`Test execution timed out after ${this.timeoutMs}ms.`);
      }

      const durationMs = Date.now() - startTime;
      const exitCode = typeof err?.status === "number" ? err.status : 1;
      const { text, truncated } = this.finalizeOutput(parts.join("\n"));

      console.warn(
        `[TestRunner] Tests failed (exitCode=${exitCode}, timedOut=${timedOut}, ${durationMs}ms).`,
      );

      return {
        success: false,
        exitCode,
        output: text,
        durationMs,
        command: resolvedCommand,
        timedOut,
        truncated,
      };
    }
  }

  private buildExecEnv(): NodeJS.ProcessEnv {
    const localBin = path.join(this.repoPath, "node_modules", ".bin");
    const currentPath = process.env.PATH ?? "";
    const entries = currentPath.split(path.delimiter).filter(Boolean);
    const mergedPath =
      fs.existsSync(localBin) && !entries.includes(localBin)
        ? [localBin, ...entries].join(path.delimiter)
        : currentPath;

    return {
      ...process.env,
      PATH: mergedPath,
      CI: "true",
    };
  }

  private finalizeOutput(raw: string): { text: string; truncated: boolean } {
    if (!this.maxOutputChars || raw.length <= this.maxOutputChars) {
      return { text: raw, truncated: false };
    }
    const omitted = raw.length - this.maxOutputChars;
    return {
      text: `${raw.slice(0, this.maxOutputChars)}\n... [truncated ${omitted} chars]`,
      truncated: true,
    };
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
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, unknown>;
      };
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
