import * as path from "path";

import { Node, Project, SyntaxKind } from "ts-morph";

import { BCRecord } from "./RecordValidator";

export interface CodeLocation {
  file: string; // مسیر نسبی از ریشه مخزن (مثلاً src/api.ts)
  line: number;
  column: number;
  text: string;
  context: string; // چند خط قبل و بعد
}

export interface FindReferencesOptions {
  schemaName?: string;
  contextLines?: number;
}

export class SymbolTracker {
  private readonly project: Project;
  private readonly repoPath: string;

  constructor(repoPath: string) {
    this.repoPath = path.resolve(repoPath);
    this.project = new Project({
      tsConfigFilePath: path.join(this.repoPath, "tsconfig.json"),
      skipAddingFilesFromTsConfig: false,
    });
  }

  /**
   * با استفاده از ts-morph ارجاعات به یک نماد/ویژگی را پیدا می‌کند.
   */
  public findReferences(
    symbolName: string,
    options: FindReferencesOptions = {},
  ): CodeLocation[] {
    const contextLines = options.contextLines ?? 2;
    const schemaHint = options.schemaName?.trim();

    console.log(
      `[SymbolTracker] Searching for references to '${symbolName}'${schemaHint ? ` (schema hint: ${schemaHint})` : ""}...`,
    );

    const locations: CodeLocation[] = [];
    const seen = new Set<string>();

    for (const sourceFile of this.project.getSourceFiles()) {
      const fullPath = sourceFile.getFilePath();
      if (fullPath.includes("node_modules")) continue;
      if (fullPath.includes("generated-types")) continue;

      const relativeFile = path
        .relative(this.repoPath, fullPath)
        .replace(/\\/g, "/");
      const lines = sourceFile.getFullText().split(/\r?\n/);

      const identifiers = sourceFile.getDescendantsOfKind(
        SyntaxKind.Identifier,
      );

      for (const id of identifiers) {
        if (id.getText() !== symbolName) continue;

        // فیلتر سبک برای کاهش مثبت کاذب:
        // فقط PropertyAccess، PropertyAssignment، ShorthandProperty، PropertySignature یا BindingElement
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
    const parent = id.getParent();
    if (!parent) return true;

    let candidateTypeText = "";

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

    const symbolName =
      parent.getType().getSymbol()?.getName()?.toLowerCase() ?? "";
    const aliasSymbolName =
      parent.getType().getAliasSymbol()?.getName()?.toLowerCase() ?? "";

    return (
      candidateTypeText.toLowerCase().includes(normalizedHint) ||
      symbolName.includes(normalizedHint) ||
      aliasSymbolName.includes(normalizedHint)
    );
  }
}
