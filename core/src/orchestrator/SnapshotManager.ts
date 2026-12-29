import * as fs from "fs";
import * as path from "path";

import type { Logger } from "../kernel/Logger.js";
import type { SearchReplaceEdit } from "../components/PatchApplier.js";
import { getErrorMessage } from "./WorkspaceIsolation.js";

interface FileSnapshotEntry {
  exists: boolean;
  content?: Buffer;
}

export class SnapshotManager {
  constructor(private readonly logger: Logger) {}

  public resolveRepoFile(
    repoRootPath: string,
    relOrAbs: string,
  ): string | null {
    const repoRoot = path.resolve(repoRootPath);
    const candidate = path.isAbsolute(relOrAbs)
      ? path.resolve(relOrAbs)
      : path.resolve(repoRoot, relOrAbs);
    const rel = path.relative(repoRoot, candidate);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return candidate;
  }

  public captureSnapshot(
    repoRootPath: string,
    edits: SearchReplaceEdit[],
    touchedFiles: string[] = [],
  ): Map<string, FileSnapshotEntry> {
    const snapshot = new Map<string, FileSnapshotEntry>();
    for (const rel of new Set([...edits.map((e) => e.file), ...touchedFiles])) {
      const fullPath = this.resolveRepoFile(repoRootPath, rel);
      if (!fullPath || snapshot.has(fullPath)) continue;
      snapshot.set(
        fullPath,
        fs.existsSync(fullPath)
          ? { exists: true, content: fs.readFileSync(fullPath) }
          : { exists: false },
      );
    }
    return snapshot;
  }

  public restoreSnapshot(snapshot: Map<string, FileSnapshotEntry>): boolean {
    let ok = true;
    for (const [fullPath, entry] of snapshot.entries()) {
      try {
        if (entry.exists && entry.content !== undefined) {
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, entry.content);
        } else if (!entry.exists && fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
        }
      } catch (err) {
        ok = false;
        this.logger.warn(
          "rollback",
          `Rollback failed for ${fullPath}: ${getErrorMessage(err)}`,
        );
      }
    }
    return ok;
  }
}
