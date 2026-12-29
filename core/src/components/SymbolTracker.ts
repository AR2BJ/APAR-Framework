import * as fs from "fs";
import * as path from "path";

import { Node, Project, SyntaxKind } from "ts-morph";

import type { BCRecord } from "./RecordValidator.js";

export interface CodeLocation {
  file: string; // مسیر نسبی از ریشه مخزن (مثلاً src/api.ts)
  line: number;
  column: number;
  text: string;
  context: string; // چند خط قبل و بعد
}

export interface CodeSlice {
  bcId: string;
  file: string;
  startLine: number;
  endLine: number;
  code: string;
  symbol: string;
  schema?: string;
}

export interface FindReferencesOptions {
  schemaName?: string;
  contextLines?: number;
  maxResults?: number;
}

export class SymbolTracker {
  private readonly project: Project;
  private readonly repoPath: string;

  constructor(repoPath: string) {
    this.repoPath = path.resolve(repoPath);
    const tsConfigPath = path.join(this.repoPath, "tsconfig.json");

    if (fs.existsSync(tsConfigPath)) {
      this.project = new Project({
        tsConfigFilePath: tsConfigPath,
        skipAddingFilesFromTsConfig: false,
      });
    } else {
      this.project = new Project({
        skipAddingFilesFromTsConfig: true,
      });
      this.project.addSourceFilesAtPaths([
        path.join(this.repoPath, "src/**/*.ts"),
        path.join(this.repoPath, "src/**/*.tsx"),
      ]);
    }
  }

  /**
   * با استفاده از ts-morph ارجاعات به یک نماد/ویژگی را پیدا می‌کند.
   */
  public findReferences(
    symbolName: string,
    options: FindReferencesOptions = {},
  ): CodeLocation[] {
    const contextLines = options.contextLines ?? 2;
    const maxResults = options.maxResults ?? 50;
    const schemaHint = options.schemaName?.trim();

    console.log(
      `[SymbolTracker] Searching for references to '${symbolName}'${schemaHint ? ` (schema hint: ${schemaHint})` : ""}...`,
    );

    const locations: CodeLocation[] = [];
    const seen = new Set<string>();

    for (const sourceFile of this.project.getSourceFiles()) {
      if (locations.length >= maxResults) break;

      const fullPath = sourceFile.getFilePath().replace(/\\/g, "/");
      if (fullPath.includes("/node_modules/")) continue;
      if (fullPath.includes("generated-types")) continue;

      const relativeFile = path
        .relative(this.repoPath, fullPath)
        .replace(/\\/g, "/");
      const lines = sourceFile.getFullText().split(/\r?\n/);

      const identifiers = sourceFile.getDescendantsOfKind(
        SyntaxKind.Identifier,
      );

      for (const id of identifiers) {
        if (locations.length >= maxResults) break;
        if (id.getText() !== symbolName) continue;

        if (!this.isRelevantPropertyNode(id)) continue;

        if (schemaHint && !this.matchesSchemaHint(id, schemaHint)) {
          continue;
        }

        const lineAndCol = sourceFile.getLineAndColumnAtPos(id.getStart());
        const dedupeKey = `${relativeFile}:${lineAndCol.line}:${lineAndCol.column}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const startLine = Math.max(0, lineAndCol.line - 1 - contextLines);
        const endLine = Math.min(
          lines.length - 1,
          lineAndCol.line - 1 + contextLines,
        );
        const context = lines.slice(startLine, endLine + 1).join("\n");

        locations.push({
          file: relativeFile,
          line: lineAndCol.line,
          column: lineAndCol.column,
          text: id.getText(),
          context,
        });
      }
    }

    console.log(
      `[SymbolTracker] Found ${locations.length} references to '${symbolName}'.`,
    );
    return locations;
  }

  /**
   * بر اساس لیست BC Records، مکان‌های کد متأثر را پیدا می‌کند.
   */
  public locateFromBCRecords(records: BCRecord[]): Map<string, CodeLocation[]> {
    const result = new Map<string, CodeLocation[]>();

    for (const record of records) {
      const targetSymbol =
        record.type === "PROPERTY_RENAMED" ||
        record.type === "PROPERTY_REMOVED" ||
        record.type === "TYPE_CHANGED"
          ? record.old
          : null;

      if (!targetSymbol) continue;

      const locations = this.findReferences(targetSymbol, {
        schemaName:
          record.schema && record.schema !== "Unknown"
            ? record.schema
            : undefined,
      });

      if (locations.length > 0) {
        result.set(record.id, locations);
      }
    }

    return result;
  }

  /**
   * تبدیل مکان‌های یافت‌شده به برش‌های کد (Slice) برای مصرف در PatchAgent و State مشترک.
   */
  public buildSlicesFromLocations(
    records: BCRecord[],
    locationsMap: Map<string, CodeLocation[]>,
    contextLines = 2,
  ): CodeSlice[] {
    const slices: CodeSlice[] = [];
    const recordById = new Map(records.map((r) => [r.id, r]));

    for (const [bcId, locs] of locationsMap.entries()) {
      const record = recordById.get(bcId);
      const symbol = record?.old ?? "";

      for (const loc of locs) {
        const startLine = Math.max(1, loc.line - contextLines);
        const contextLineCount = loc.context.split(/\r?\n/).length;
        const endLine = Math.max(startLine, startLine + contextLineCount - 1);

        slices.push({
          bcId,
          file: loc.file,
          startLine,
          endLine,
          code: loc.context,
          symbol: symbol || loc.text,
          schema: record?.schema ?? "",
        });
      }
    }

    return slices;
  }

  private isRelevantPropertyNode(id: Node): boolean {
    const parent = id.getParent();
    if (!parent) return false;

    if (
      Node.isPropertyAccessExpression(parent) &&
      parent.getNameNode() === id
    ) {
      return true;
    }
    if (Node.isPropertyAssignment(parent) && parent.getNameNode() === id) {
      return true;
    }
    if (
      Node.isShorthandPropertyAssignment(parent) &&
      parent.getNameNode() === id
    ) {
      return true;
    }
    if (Node.isPropertySignature(parent) && parent.getNameNode() === id) {
      return true;
    }
    if (Node.isBindingElement(parent)) {
      const propNameNode = parent.getPropertyNameNode();
      return propNameNode ? propNameNode === id : parent.getNameNode() === id;
    }

    return false;
  }

  private matchesSchemaHint(id: Node, schemaName: string): boolean {
    const normalizedHint = schemaName.toLowerCase();
    const baseHint = normalizedHint.replace(/(dto|model|schema|type)$/i, "");
    const parent = id.getParent();
    if (!parent) return true;

    let candidateTypeText = "";

    try {
      if (
        Node.isPropertyAccessExpression(parent) &&
        parent.getNameNode() === id
      ) {
        candidateTypeText = parent.getExpression().getType().getText();
      } else if (
        Node.isPropertyAssignment(parent) &&
        parent.getNameNode() === id
      ) {
        const objLiteral = parent.getParent();
        if (objLiteral && Node.isObjectLiteralExpression(objLiteral)) {
          candidateTypeText = objLiteral.getType().getText();
        }
      } else if (
        Node.isShorthandPropertyAssignment(parent) &&
        parent.getNameNode() === id
      ) {
        const objLiteral = parent.getParent();
        if (objLiteral && Node.isObjectLiteralExpression(objLiteral)) {
          candidateTypeText = objLiteral.getType().getText();
        }
      } else if (Node.isBindingElement(parent)) {
        const propNameNode = parent.getPropertyNameNode();
        const isTargetNode = propNameNode
          ? propNameNode === id
          : parent.getNameNode() === id;
        if (!isTargetNode) {
          return false;
        }

        const bindingPattern = parent.getParent();
        if (bindingPattern && Node.isObjectBindingPattern(bindingPattern)) {
          candidateTypeText = bindingPattern.getType().getText();
        }
      }
    } catch {
      return true;
    }

    if (!candidateTypeText) {
      return true;
    }

    if (
      candidateTypeText === "any" ||
      candidateTypeText === "unknown" ||
      candidateTypeText.startsWith("{")
    ) {
      return true;
    }

    let symbolName = "";
    let aliasSymbolName = "";
    try {
      const parentType = parent.getType();
      symbolName = parentType.getSymbol()?.getName()?.toLowerCase() ?? "";
      aliasSymbolName =
        parentType.getAliasSymbol()?.getName()?.toLowerCase() ?? "";
    } catch {
      // نادیده گرفتن خطای استخراج symbol در تایپ‌های ناقص
    }

    const lowerType = candidateTypeText.toLowerCase();
    const matchesHint = (hint: string) =>
      hint.length > 0 &&
      (lowerType.includes(hint) ||
        symbolName.includes(hint) ||
        aliasSymbolName.includes(hint));

    return matchesHint(normalizedHint) || matchesHint(baseHint);
  }
}
