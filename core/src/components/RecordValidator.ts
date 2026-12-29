import * as fs from "fs";
import * as path from "path";

import Ajv, { type ValidateFunction } from "ajv";

import type { RawChange } from "./DiffRunner.js";

export type BreakingChangeType =
  | "PROPERTY_RENAMED"
  | "PROPERTY_REMOVED"
  | "PROPERTY_ADDED"
  | "TYPE_CHANGED"
  | "COMPOSITE"
  | "UNKNOWN";

export type BreakingChangeSeverity = "low" | "medium" | "high" | "critical";
export type BreakingChangeClassifier = "heuristic" | "llm" | "hybrid";
export type HttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "OPTIONS"
  | "HEAD";

export interface BCRecord {
  id: string;
  type: BreakingChangeType;
  breaking: boolean;
  severity?: BreakingChangeSeverity;
  source_path: string;
  endpoint: string | null;
  method?: HttpMethod | null;
  schema?: string | null;
  old: string | null;
  new: string | null;
  old_type?: string | null;
  new_type?: string | null;
  confidence?: number;
  classifier?: BreakingChangeClassifier;
  children_ids?: string[];
  metadata?: Record<string, unknown>;
}

interface ChangeGroup {
  path: string;
  added: string[];
  deleted: string[];
}

const HTTP_METHODS = new Set<HttpMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD",
]);

const SEVERITIES = new Set<BreakingChangeSeverity>([
  "low",
  "medium",
  "high",
  "critical",
]);

const CLASSIFIERS = new Set<BreakingChangeClassifier>([
  "heuristic",
  "llm",
  "hybrid",
]);

export class RecordValidator {
  private readonly ajv: Ajv;
  private readonly validateFn: ValidateFunction<BCRecord>;

  constructor(schemaPath?: string) {
    this.ajv = new Ajv({ allErrors: true });
    const resolvedSchemaPath = schemaPath ?? this.resolveDefaultSchemaPath();
    const schema = JSON.parse(fs.readFileSync(resolvedSchemaPath, "utf-8"));
    this.validateFn = this.ajv.compile<BCRecord>(schema);
  }

  private resolveDefaultSchemaPath(): string {
    const candidates = [
      path.resolve(__dirname, "../schemas/bc-record.schema.json"),
      path.resolve(process.cwd(), "core/src/schemas/bc-record.schema.json"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return candidates[0];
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
      const endpoint = this.extractEndpoint(group.path);
      const schemaName = this.extractSchemaName(group.path);
      const candidates = this.buildCandidatesForGroup(group);

      for (const candidate of candidates) {
        const dedupeKey = this.buildDedupeKey({
          type: candidate.type,
          schema: schemaName,
          old: candidate.old,
          new: candidate.new,
          endpoint,
          source_path: group.path,
        });
        if (seenKeys.has(dedupeKey)) {
          continue;
        }
        seenKeys.add(dedupeKey);

        const record: BCRecord = {
          id: `BC-${idCounter++}`,
          type: candidate.type,
          breaking: candidate.breaking,
          severity: candidate.severity,
          source_path: group.path,
          endpoint,
          schema: schemaName,
          old: candidate.old,
          new: candidate.new,
          confidence: 0.8,
          classifier: "heuristic",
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
    }

    console.log(
      `[RecordValidator] Generated ${records.length} valid BC Records.`,
    );
    return records;
  }

  /**
   * اعتبارسنجی، هم‌ترازی با اسکیما و حذف تکرار رکوردهای آماده (مثلاً خروجی ChangeClassifier)
   */
  public validateRecords(records: unknown[]): BCRecord[] {
    const validRecords: BCRecord[] = [];
    const seenKeys = new Set<string>();

    for (const raw of records) {
      const candidate = this.normalizeCandidate(raw);
      if (!candidate || !this.validateFn(candidate)) {
        const recordId =
          typeof raw === "object" && raw !== null && "id" in raw
            ? String((raw as { id?: unknown }).id ?? "unknown")
            : "unknown";
        console.warn(
          `[RecordValidator] Dropping invalid record ${recordId}:`,
          this.validateFn.errors,
        );
        continue;
      }

      const key = this.buildDedupeKey(candidate);
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      validRecords.push(candidate);
    }

    return validRecords;
  }

  private normalizeCandidate(raw: unknown): BCRecord | null {
    if (typeof raw !== "object" || raw === null) return null;
    const obj = raw as Record<string, unknown>;

    const type = obj.type as BreakingChangeType | undefined;
    if (!type) return null;

    const defaultBreaking =
      type === "PROPERTY_RENAMED" ||
      type === "PROPERTY_REMOVED" ||
      type === "TYPE_CHANGED" ||
      type === "COMPOSITE";

    let oldVal = typeof obj.old === "string" ? obj.old : null;
    let newVal = typeof obj.new === "string" ? obj.new : null;

    if (type === "PROPERTY_REMOVED") {
      newVal = null;
    } else if (type === "PROPERTY_ADDED") {
      oldVal = null;
    }

    const record: BCRecord = {
      id:
        typeof obj.id === "string" && obj.id.length > 0 ? obj.id : "BC-UNKNOWN",
      type,
      breaking:
        typeof obj.breaking === "boolean" ? obj.breaking : defaultBreaking,
      source_path:
        typeof obj.source_path === "string" && obj.source_path.length > 0
          ? obj.source_path
          : "unknown",
      endpoint: typeof obj.endpoint === "string" ? obj.endpoint : null,
      schema:
        typeof obj.schema === "string" || obj.schema === null
          ? obj.schema
          : "Unknown",
      old: oldVal,
      new: newVal,
    };

    if (
      typeof obj.severity === "string" &&
      SEVERITIES.has(obj.severity as BreakingChangeSeverity)
    ) {
      record.severity = obj.severity as BreakingChangeSeverity;
    }

    if (obj.method === null) {
      record.method = null;
    } else if (
      typeof obj.method === "string" &&
      HTTP_METHODS.has(obj.method.toUpperCase() as HttpMethod)
    ) {
      record.method = obj.method.toUpperCase() as HttpMethod;
    }

    if (typeof obj.old_type === "string" || obj.old_type === null) {
      record.old_type = obj.old_type;
    }

    if (typeof obj.new_type === "string" || obj.new_type === null) {
      record.new_type = obj.new_type;
    }

    if (
      typeof obj.confidence === "number" &&
      obj.confidence >= 0 &&
      obj.confidence <= 1
    ) {
      record.confidence = obj.confidence;
    }

    if (
      typeof obj.classifier === "string" &&
      CLASSIFIERS.has(obj.classifier as BreakingChangeClassifier)
    ) {
      record.classifier = obj.classifier as BreakingChangeClassifier;
    }

    if (Array.isArray(obj.children_ids)) {
      record.children_ids = obj.children_ids.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      );
    }

    if (
      typeof obj.metadata === "object" &&
      obj.metadata !== null &&
      !Array.isArray(obj.metadata)
    ) {
      record.metadata = obj.metadata as Record<string, unknown>;
    }

    return record;
  }

  private buildDedupeKey(record: {
    type: BreakingChangeType;
    schema?: string | null;
    old: string | null;
    new: string | null;
    endpoint: string | null;
    source_path?: string;
  }): string {
    const schemaNorm = (record.schema ?? "").trim().toLowerCase();
    const oldNorm = (record.old ?? "").trim();
    const newNorm = (record.new ?? "").trim();
    const endpointNorm = (record.endpoint ?? "").trim();
    const pathScope =
      schemaNorm === "unknown" || schemaNorm === ""
        ? (record.source_path ?? "").trim()
        : "";
    return `${record.type}|${schemaNorm}|${oldNorm}|${newNorm}|${endpointNorm}|${pathScope}`;
  }

  private buildCandidatesForGroup(group: ChangeGroup): Array<{
    type: BreakingChangeType;
    breaking: boolean;
    severity: BreakingChangeSeverity;
    old: string | null;
    new: string | null;
  }> {
    const pairCount = Math.min(group.added.length, group.deleted.length);
    const candidates: Array<{
      type: BreakingChangeType;
      breaking: boolean;
      severity: BreakingChangeSeverity;
      old: string | null;
      new: string | null;
    }> = [];

    for (let i = 0; i < pairCount; i++) {
      candidates.push({
        type: "PROPERTY_RENAMED",
        breaking: true,
        severity: "high",
        old: group.deleted[i],
        new: group.added[i],
      });
    }

    for (let i = pairCount; i < group.deleted.length; i++) {
      candidates.push({
        type: "PROPERTY_REMOVED",
        breaking: true,
        severity: "high",
        old: group.deleted[i],
        new: null,
      });
    }

    for (let i = pairCount; i < group.added.length; i++) {
      candidates.push({
        type: "PROPERTY_ADDED",
        breaking: false,
        severity: "low",
        old: null,
        new: group.added[i],
      });
    }

    if (candidates.length === 0) {
      candidates.push({
        type: "UNKNOWN",
        breaking: false,
        severity: "low",
        old: null,
        new: null,
      });
    }

    return candidates;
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

  private extractSchemaName(targetPath: string): string {
    const match = targetPath.match(/schemas\/(?:modified\/)?(\w+)/);
    return match ? match[1] : "Unknown";
  }

  private extractEndpoint(targetPath: string): string | null {
    const match = targetPath.match(/\/([a-zA-Z0-9\/{}_-]+)\/operations/);
    return match ? match[1] : null;
  }
}
