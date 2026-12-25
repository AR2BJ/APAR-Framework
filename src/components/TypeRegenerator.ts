import * as fs from "fs";
import * as path from "path";

import { execSync } from "child_process";

export interface TypeRegeneratorOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
}

export interface TscBaselineResult {
  hasErrors: boolean;
  output: string;
}

export class TypeRegenerator {
  private readonly repoPath: string;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;

  constructor(
    repoPath: string,
    private readonly openApiSpecPath: string,
    private readonly outputTypesPath: string,
    options: TypeRegeneratorOptions = {},
  ) {
    this.repoPath = path.resolve(repoPath);
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxBufferBytes = options.maxBufferBytes ?? 10 * 1024 * 1024;
  }

  /**
   * تایپ‌های TypeScript را از OpenAPI Spec بازتولید می‌کند
   */
  public generateTypes(): void {
    console.log(
      `[TypeRegenerator] Generating types from ${this.openApiSpecPath}...`,
    );

    const absoluteSpecPath = path.resolve(this.repoPath, this.openApiSpecPath);
    const absoluteOutputPath = path.resolve(
      this.repoPath,
      this.outputTypesPath,
    );

    if (!fs.existsSync(absoluteSpecPath)) {
      throw new Error(`Spec file not found: ${absoluteSpecPath}`);
    }

    fs.mkdirSync(path.dirname(absoluteOutputPath), { recursive: true });

    const command = `npx openapi-typescript "${absoluteSpecPath}" -o "${absoluteOutputPath}"`;

    try {
      const output = execSync(command, {
        cwd: this.repoPath,
        stdio: "pipe",
        timeout: this.timeoutMs,
        maxBuffer: this.maxBufferBytes,
      }).toString("utf8");

      if (output.trim()) {
        console.log(output.trim());
      }
      console.log(
        `[TypeRegenerator] Types generated successfully at ${absoluteOutputPath}`,
      );
    } catch (error: any) {
      const stderr = error?.stderr ? error.stderr.toString("utf8") : "";
      const stdout = error?.stdout ? error.stdout.toString("utf8") : "";
      console.error("[TypeRegenerator] Failed to generate types.");
      console.error((stderr || stdout || error?.message || "").trim());
      throw error;
    }
  }

  /**
   * خط پایه tsc را ثبت می‌کند (باید صفر باشد قبل از تغییر)
   */
  public getTscBaseline(): TscBaselineResult {
    console.log("[TypeRegenerator] Running tsc baseline check...");
    try {
      const output = execSync("npx tsc --noEmit --pretty false", {
        cwd: this.repoPath,
        stdio: "pipe",
        timeout: this.timeoutMs,
        maxBuffer: this.maxBufferBytes,
      }).toString("utf8");
      return { hasErrors: false, output };
    } catch (error: any) {
      const stdout = error?.stdout ? error.stdout.toString("utf8") : "";
      const stderr = error?.stderr ? error.stderr.toString("utf8") : "";
      return {
        hasErrors: true,
        output: `${stdout}\n${stderr}`.trim(),
      };
    }
  }
}
