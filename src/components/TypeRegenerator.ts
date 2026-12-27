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
  private readonly projectRoot: string;

  constructor(
    repoPath: string,
    private readonly openApiSpecPath: string,
    private readonly outputTypesPath: string,
    options: TypeRegeneratorOptions = {},
  ) {
    this.repoPath = path.resolve(repoPath);
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxBufferBytes = options.maxBufferBytes ?? 10 * 1024 * 1024;
    this.projectRoot = path.resolve(__dirname, "../..");
  }

  private resolveBinCommand(
    binName: "openapi-typescript" | "tsc",
    fallbackCommand: string,
  ): string {
    const localBin = path.join(
      this.projectRoot,
      "node_modules",
      ".bin",
      binName,
    );
    if (fs.existsSync(localBin)) {
      return `"${localBin}"`;
    }
    return fallbackCommand;
  }

  private buildExecEnv(): NodeJS.ProcessEnv {
    const rootNodeModules = path.join(this.projectRoot, "node_modules");
    const rootBin = path.join(rootNodeModules, ".bin");
    const currentPath = process.env.PATH ?? "";
    const pathEntries = currentPath.split(path.delimiter).filter(Boolean);
    const mergedPath = pathEntries.includes(rootBin)
      ? currentPath
      : [rootBin, ...pathEntries].join(path.delimiter);

    const existingNodePath = process.env.NODE_PATH ?? "";
    const mergedNodePath = existingNodePath
      ? `${rootNodeModules}${path.delimiter}${existingNodePath}`
      : rootNodeModules;

    return {
      ...process.env,
      PATH: mergedPath,
      NODE_PATH: mergedNodePath,
    };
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

    const binCmd = this.resolveBinCommand(
      "openapi-typescript",
      "npx openapi-typescript",
    );
    const command = `${binCmd} "${absoluteSpecPath}" -o "${absoluteOutputPath}"`;

    try {
      const output = execSync(command, {
        cwd: this.repoPath,
        stdio: "pipe",
        timeout: this.timeoutMs,
        maxBuffer: this.maxBufferBytes,
        env: this.buildExecEnv(),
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
    const binCmd = this.resolveBinCommand("tsc", "npx tsc");
    const command = `${binCmd} --noEmit --pretty false`;

    try {
      const output = execSync(command, {
        cwd: this.repoPath,
        stdio: "pipe",
        timeout: this.timeoutMs,
        maxBuffer: this.maxBufferBytes,
        env: this.buildExecEnv(),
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
