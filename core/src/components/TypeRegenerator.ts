import * as fs from "fs";
import * as path from "path";

import { execFileSync } from "child_process";

export interface TypeRegeneratorOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
  tscArgs?: string[];
}

export interface TscBaselineResult {
  hasErrors: boolean;
  output: string;
  exitCode?: number;
  timedOut?: boolean;
}

export class TypeRegenerator {
  private readonly repoPath: string;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly tscArgs: string[];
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
    this.tscArgs = options.tscArgs ?? ["--noEmit", "--pretty", "false"];
    this.projectRoot = path.resolve(__dirname, "../..");
  }

  private resolveBin(binName: "openapi-typescript" | "tsc"): {
    file: string;
    prefixArgs: string[];
  } {
    const localBin = path.join(
      this.projectRoot,
      "node_modules",
      ".bin",
      binName,
    );
    if (fs.existsSync(localBin)) {
      return { file: localBin, prefixArgs: [] };
    }
    return { file: "npx", prefixArgs: [binName] };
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

    const bin = this.resolveBin("openapi-typescript");
    const args = [
      ...bin.prefixArgs,
      absoluteSpecPath,
      "-o",
      absoluteOutputPath,
    ];

    try {
      const output = execFileSync(bin.file, args, {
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
    } catch (error: unknown) {
      const err = error as {
        stderr?: Buffer | string;
        stdout?: Buffer | string;
        message?: string;
      };
      const stderr = err?.stderr ? err.stderr.toString("utf8") : "";
      const stdout = err?.stdout ? err.stdout.toString("utf8") : "";
      const details = (stderr || stdout || err?.message || "").trim();

      console.error("[TypeRegenerator] Failed to generate types.");
      if (details) {
        console.error(details);
      }
      throw new Error(
        `TypeRegenerator failed for ${absoluteSpecPath}: ${details || "unknown error"}`,
      );
    }
  }

  /**
   * خط پایه tsc را ثبت می‌کند (باید صفر باشد قبل از تغییر)
   */
  public getTscBaseline(): TscBaselineResult {
    console.log("[TypeRegenerator] Running tsc baseline check...");
    const bin = this.resolveBin("tsc");
    const args = [...bin.prefixArgs, ...this.tscArgs];

    try {
      const output = execFileSync(bin.file, args, {
        cwd: this.repoPath,
        stdio: "pipe",
        timeout: this.timeoutMs,
        maxBuffer: this.maxBufferBytes,
        env: this.buildExecEnv(),
      }).toString("utf8");
      return { hasErrors: false, output, exitCode: 0, timedOut: false };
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
        parts.push(`tsc baseline timed out after ${this.timeoutMs}ms.`);
      }

      return {
        hasErrors: true,
        output: parts.join("\n"),
        exitCode: typeof err?.status === "number" ? err.status : 1,
        timedOut,
      };
    }
  }
}
