import * as fs from "fs";
import * as path from "path";

import Ajv, { ValidateFunction } from "ajv";

import { RawChange } from "./DiffRunner";

export type BreakingChangeType =
  | "PROPERTY_RENAMED"
  | "PROPERTY_REMOVED"
  | "PROPERTY_ADDED"
  | "TYPE_CHANGED"
  | "COMPOSITE"
  | "UNKNOWN";

export interface BCRecord {
  id: string;
  type: BreakingChangeType;
  schema?: string;
  old: string | null;
  new: string | null;
  endpoint: string | null;
  source_path: string;
}

interface ChangeGroup {
  path: string;
  added: string[];
  deleted: string[];
}

export class RecordValidator {
  private readonly ajv: Ajv;
  private readonly validateFn: ValidateFunction<BCRecord>;

  constructor(schemaPath?: string) {
    this.ajv = new Ajv({ allErrors: true });
    const resolvedSchemaPath =
      schemaPath ?? path.resolve(__dirname, "../schemas/bc-record.schema.json");
    const schema = JSON.parse(fs.readFileSync(resolvedSchemaPath, "utf-8"));
    this.validateFn = this.ajv.compile<BCRecord>(schema);
  }

  /**
   * تغییرات خام را به BC Records استاندارد تبدیل و اعتبارسنجی می‌کند.
   */
  public process(rawChanges: RawChange[]): BCRecord[] {
    console.log(
      `[RecordValidator] Processing ${rawChanges.length} raw changes...`,
    );
    const records: BCRecord[] = [];
    const seenKeys = new Set<string>();
    let idCounter = 1;

    const grouped = this.groupChanges(rawChanges);

    for (const group of grouped) {
      const hasAdded = group.added.length > 0;
      const hasDeleted = group.deleted.length > 0;

      const type = this.determineType(group);
      const oldVal = hasDeleted ? group.deleted[0] : null;
      const newVal = hasAdded ? group.added[0] : null;
      const endpoint = this.extractEndpoint(group.path);
      const schemaName = this.extractSchemaName(group.path);

      const dedupeKey = `${type}|${schemaName}|${oldVal ?? ""}|${newVal ?? ""}|${endpoint ?? ""}|${group.path}`;
      if (seenKeys.has(dedupeKey)) {
        continue;
      }
      seenKeys.add(dedupeKey);

      const record: BCRecord = {
        id: `BC-${idCounter++}`,
        type,
        schema: schemaName,
        old: oldVal,
        new: newVal,
        endpoint,
        source_path: group.path,
      };

      if (!this.validateFn(record)) {
        console.error(
          `[RecordValidator] Invalid record:`,
          this.validateFn.errors,
        );
        continue;
      }

      records.push(record);
    }

    console.log(
      `[RecordValidator] Generated ${records.length} valid BC Records.`,
    );
    return records;
  }

  /**
   * اعتبارسنجی رکوردهای آماده (مثلاً خروجی ChangeClassifier) با JSON Schema
   */
  public validateRecords(records: unknown[]): BCRecord[] {
    const validRecords: BCRecord[] = [];
    for (const record of records) {
      if (this.validateFn(record)) {
        validRecords.push(record);
      } else {
        const recordId =
          typeof record === "object" && record !== null && "id" in record
            ? String((record as { id?: unknown }).id ?? "unknown")
            : "unknown";
        console.warn(
          `[RecordValidator] Dropping invalid record ${recordId}:`,
          this.validateFn.errors,
        );
      }
    }
    return validRecords;
  }

  private groupChanges(changes: RawChange[]): ChangeGroup[] {
    const groups: ChangeGroup[] = [];
    const pathMap = new Map<string, ChangeGroup>();

    for (const change of changes) {
      let group = pathMap.get(change.path);
      if (!group) {
        group = { path: change.path, added: [], deleted: [] };
        pathMap.set(change.path, group);
        groups.push(group);
      }

      if (
        change.type === "added" &&
        typeof change.newValue === "string" &&
        change.newValue.length > 0
      ) {
        if (!group.added.includes(change.newValue)) {
          group.added.push(change.newValue);
        }
      }

      if (
        change.type === "deleted" &&
        typeof change.oldValue === "string" &&
        change.oldValue.length > 0
      ) {
        if (!group.deleted.includes(change.oldValue)) {
          group.deleted.push(change.oldValue);
        }
      }
    }

    return groups;
  }

  private determineType(group: ChangeGroup): BreakingChangeType {
    const hasAdded = group.added.length > 0;
    const hasDeleted = group.deleted.length > 0;

    if (hasAdded && hasDeleted) {
      return "PROPERTY_RENAMED";
    }
    if (hasAdded) {
      return "PROPERTY_ADDED";
    }
    if (hasDeleted) {
      return "PROPERTY_REMOVED";
    }
    return "UNKNOWN";
  }

  private extractSchemaName(targetPath: string): string {
    const match = targetPath.match(/schemas\/(?:modified\/)?(\w+)/);
    return match ? match[1] : "Unknown";
  }

  private extractEndpoint(targetPath: string): string | null {
    const match = targetPath.match(/\/([a-zA-Z0-9\/{}_-]+)\/operations/);
    return match ? match[1] : null;
  }
}
