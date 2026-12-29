import * as fs from "fs";
import * as path from "path";

import type { Agent, AgentContext, AgentOutput } from "../kernel/Agent.js";
import {
  type CodeLocation,
  SymbolTracker,
} from "../components/SymbolTracker.js";

import type { BCRecord } from "../components/RecordValidator.js";
import type { TscError } from "../components/TypeValidator.js";

export interface LocalizationInput {
  workspacePath: string;
  bcRecords: BCRecord[];
  tscErrors?: TscError[];
  maxContextLines?: number;
}

export interface LocalizationSlice {
  bcId: string;
  file: string;
  line: number;
  column?: number;
  symbol?: string;
  snippet?: string;
}

export interface LocalizationOutput {
  locationsMap: Map<string, CodeLocation[]>;
  locationsRecord: Record<string, CodeLocation[]>;
  slices: LocalizationSlice[];
  totalLocations: number;
}

export class LocalizationAgent implements Agent<
  LocalizationInput,
  LocalizationOutput
> {
  public readonly name = "LocalizationAgent";
  public readonly stage = "localization" as const;

  public async execute(
    input: LocalizationInput,
    ctx: AgentContext,
  ): Promise<AgentOutput<LocalizationOutput>> {
    const startedAt = Date.now();
    const warnings: string[] = [];

    try {
      const tracker = new SymbolTracker(input.workspacePath);
      const rawMap = tracker.locateFromBCRecords(input.bcRecords);

      const locationsMap = new Map<string, CodeLocation[]>();
      const locationsRecord: Record<string, CodeLocation[]> = {};
      const slices: LocalizationSlice[] = [];

      const normalize = (p: string) =>
        p.replace(/\\/g, "/").replace(/^\.?\//, "");

      for (const record of input.bcRecords) {
        const existing = rawMap.get(record.id) ?? [];
        const deduped: CodeLocation[] = [];
        const seenLoc = new Set<string>();

        for (const loc of existing) {
          const relFile = normalize(loc.file);
          const key = `${relFile}:${loc.line ?? 0}:${loc.column ?? 0}`;
          if (seenLoc.has(key)) continue;
          seenLoc.add(key);

          const normalizedLoc: CodeLocation = { ...loc, file: relFile };
          deduped.push(normalizedLoc);

          slices.push({
            bcId: record.id,
            file: relFile,
            line: loc.line ?? 1,
            column: loc.column,
            symbol: record.old ?? record.schema ?? "",
            snippet: this.readSnippet(
              input.workspacePath,
              relFile,
              loc.line ?? 1,
              input.maxContextLines ?? 2,
            ),
          });
        }

        locationsMap.set(record.id, deduped);
        locationsRecord[record.id] = deduped;
      }

      // بذر کمکی از خطاهای tsc اگر مکان‌یابی نمادی خالی بود
      if (
        slices.length === 0 &&
        input.tscErrors &&
        input.tscErrors.length > 0
      ) {
        const seenErr = new Set<string>();
        const seedLocs: CodeLocation[] = [];

        for (const err of input.tscErrors.slice(0, 25)) {
          const relFile = normalize(err.file_path);
          const key = `${relFile}:${err.line}`;
          if (seenErr.has(key)) continue;
          seenErr.add(key);

          slices.push({
            bcId: "TSC_SEED",
            file: relFile,
            line: err.line,
            column: err.character,
            symbol: err.error_code,
            snippet: this.readSnippet(
              input.workspacePath,
              relFile,
              err.line,
              input.maxContextLines ?? 2,
            ),
          });

          seedLocs.push({
            file: relFile,
            line: err.line,
            column: err.character,
            text: err.message_text,
            context:
              this.readSnippet(
                input.workspacePath,
                relFile,
                err.line,
                input.maxContextLines ?? 2,
              ) ?? "",
          });
        }

        if (seedLocs.length > 0) {
          locationsMap.set("TSC_SEED", seedLocs);
          locationsRecord["TSC_SEED"] = seedLocs;
        }

        warnings.push(
          `SymbolTracker returned 0 slices; seeded ${slices.length} location(s) from tsc errors.`,
        );
        ctx.logger.warn(this.stage, warnings[warnings.length - 1]);
      }

      ctx.state.locations = locationsRecord;
      ctx.state.slices = slices as unknown as typeof ctx.state.slices;

      ctx.artifacts.writeJson("slices.json", {
        locations: locationsRecord,
        slices,
      });

      ctx.logger.info(
        this.stage,
        `Located ${slices.length} slice(s) across ${locationsMap.size} BC record(s)`,
        undefined,
        {
          mode: "deterministic",
          modelUsed: "none",
        },
      );

      return {
        ok: true,
        data: {
          locationsMap,
          locationsRecord,
          slices,
          totalLocations: slices.length,
        },
        meta: {
          durationMs: Date.now() - startedAt,
          tokensUsed: 0,
          warnings: warnings.length > 0 ? warnings : undefined,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.logger.error(this.stage, `LocalizationAgent failed: ${message}`);

      return {
        ok: false,
        data: {
          locationsMap: new Map(),
          locationsRecord: {},
          slices: [],
          totalLocations: 0,
        },
        errors: [message],
        meta: {
          durationMs: Date.now() - startedAt,
          tokensUsed: 0,
          warnings: warnings.length > 0 ? warnings : undefined,
        },
      };
    }
  }

  private readSnippet(
    workspacePath: string,
    relFile: string,
    line: number,
    radius: number,
  ): string | undefined {
    try {
      const fullPath = path.resolve(workspacePath, relFile);
      if (!fs.existsSync(fullPath)) return undefined;
      const lines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/);
      const start = Math.max(0, line - 1 - radius);
      const end = Math.min(lines.length, line + radius);
      return lines
        .slice(start, end)
        .map((text, idx) => `${start + idx + 1}: ${text}`)
        .join("\n");
    } catch {
      return undefined;
    }
  }
}
