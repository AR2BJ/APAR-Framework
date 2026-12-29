import * as fs from "fs";
import * as path from "path";

export class ArtifactStore {
  public readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
    fs.mkdirSync(this.baseDir, { recursive: true });
  }

  public iterationDir(iteration: number): string {
    const dir = path.join(this.baseDir, `iter-${iteration}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  public writeJson(relativePath: string, data: unknown): string {
    const fullPath = this.resolveInsideBase(relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    return fullPath;
  }

  public writeText(relativePath: string, content: string): string {
    const fullPath = this.resolveInsideBase(relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf8");
    return fullPath;
  }

  public appendJsonl(
    relativePath: string,
    record: Record<string, unknown>,
  ): string {
    const fullPath = this.resolveInsideBase(relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`;
    fs.appendFileSync(fullPath, line, "utf8");
    return fullPath;
  }

  public writeIterationArtifact(
    iteration: number,
    fileName: string,
    content: string | unknown,
  ): string {
    const rel = path.join(`iter-${iteration}`, fileName);
    if (typeof content === "string") {
      return this.writeText(rel, content);
    }
    return this.writeJson(rel, content);
  }

  public exists(relativePath: string): boolean {
    const fullPath = this.resolveInsideBase(relativePath);
    return fs.existsSync(fullPath);
  }

  private resolveInsideBase(relativePath: string): string {
    const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
    const resolved = path.resolve(this.baseDir, normalized);
    const baseWithSep = this.baseDir.endsWith(path.sep)
      ? this.baseDir
      : `${this.baseDir}${path.sep}`;

    if (resolved !== this.baseDir && !resolved.startsWith(baseWithSep)) {
      throw new Error(`Artifact path escapes baseDir: ${relativePath}`);
    }
    return resolved;
  }
}
