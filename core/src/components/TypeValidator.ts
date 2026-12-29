import * as fs from "fs";
import * as path from "path";

import { execSync } from "child_process";

export interface TscError {
  error_code: string;
  file_path: string;
  line: number;
  character: number;
  message_text: string;
  context_code?: string;
}

export interface TypeValidatorOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
}

export class TypeValidator {
  private readonly repoPath: string;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly projectRoot: string;

  constructor(repoPath: string, options: TypeValidatorOptions = {}) {
    this.repoPath = path.resolve(repoPath);
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxBufferBytes = options.maxBufferBytes ?? 10 * 1024 * 1024;
    this.projectRoot = path.resolve(__dirname, "../..");
  }

  private resolveTscCommand(): string {
    const localBin = path.join(this.projectRoot, "node_modules", ".bin", "tsc");
    if (fs.existsSync(localBin)) {
      return `"${localBin}" --noEmit --pretty false`;
    }
    return "npx tsc --noEmit --pretty false";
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

  public validate(): {
    success: boolean;
    errors: TscError[];
    rawOutput: string;
  } {
    console.log(`[TypeValidator] Running tsc --noEmit in ${this.repoPath}...`);

    const command = this.resolveTscCommand();
    let output = "";
    let success = false;

    try {
      output = execSync(command, {
        cwd: this.repoPath,
        stdio: "pipe",
        timeout: this.timeoutMs,
        maxBuffer: this.maxBufferBytes,
        env: this.buildExecEnv(),
      }).toString("utf8");
      success = true;
    } catch (error: any) {
      const stdout = error?.stdout ? error.stdout.toString("utf8") : "";
      const stderr = error?.stderr ? error.stderr.toString("utf8") : "";
      const fallbackMsg =
        !stdout && !stderr && error?.message ? String(error.message) : "";
      output = `${stdout}\n${stderr}\n${fallbackMsg}`.trim();
      success = false;
    }

    const errors = this.parseTscOutput(output);
    console.log(
      `[TypeValidator] Success: ${success}, Errors: ${errors.length}`,
    );
    return { success, errors, rawOutput: output };
  }

  private parseTscOutput(output: string): TscError[] {
    const errors: TscError[] = [];
    const lines = output.split(/\r?\n/);

    // پشتیبانی از هر دو فرمت استاندارد tsc:
    // 1. src/file.ts(12,5): error TS2322: ...
    // 2. src/file.ts:12:5 - error TS2322: ...
    const regexParen = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.+)$/;
    const regexColon = /^(.+?):(\d+):(\d+)\s+-\s+error\s+(TS\d+):\s+(.+)$/;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      const match = trimmed.match(regexParen) || trimmed.match(regexColon);
      if (match) {
        const [, rawFilePath, lineNum, charNum, code, message] = match;
        const normalizedFilePath = rawFilePath.trim().replace(/\\/g, "/");
        const parsedLine = parseInt(lineNum, 10);
        const parsedChar = parseInt(charNum, 10);

        errors.push({
          error_code: code,
          file_path: normalizedFilePath,
          line: parsedLine,
          character: parsedChar,
          message_text: message.trim(),
          context_code: this.getContextCode(normalizedFilePath, parsedLine),
        });
      }
    }

    return errors;
  }

  private getContextCode(filePath: string, line: number): string {
    try {
      const fullPath = path.resolve(this.repoPath, filePath);
      if (!fs.existsSync(fullPath)) return "";

      const content = fs.readFileSync(fullPath, "utf8");
      const lines = content.split(/\r?\n/);
      const zeroBasedLine = Math.max(0, line - 1);
      const start = Math.max(0, zeroBasedLine - 2);
      const end = Math.min(lines.length, zeroBasedLine + 3);
      return lines.slice(start, end).join("\n");
    } catch {
      return "";
    }
  }
}
