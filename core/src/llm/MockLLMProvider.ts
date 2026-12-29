import type {
  LLMMessage,
  LLMProvider,
  LLMRequestOptions,
  LLMResponse,
} from "./LLMProvider.js";

export interface MockLLMProviderOptions {
  /** امکان تزریق پاسخ دلخواه برای تست‌های خاص یا سناریوهای E2E */
  defaultPatch?: string;
}

interface ExtractedRename {
  file: string;
  oldSymbol: string;
  newSymbol: string;
}

export class MockLLMProvider implements LLMProvider {
  public callCount = 0;
  private readonly defaultPatch: string;

  constructor(options: MockLLMProviderOptions = {}) {
    this.defaultPatch =
      options.defaultPatch ??
      [
        "--- a/src/api.ts",
        "+++ b/src/api.ts",
        "@@ -3,7 +3,7 @@",
        " type UserDTO = components['schemas']['User'];",
        " ",
        " export function getDisplayName(user: UserDTO): string {",
        "-  return user.user_name;",
        "+  return user.username;",
        " }",
        " ",
        " export function processUser(user: UserDTO) {",
      ].join("\n");
  }

  private extractFiles(text: string): string[] {
    const matches = new Set<string>();
    const fileRegex =
      /\b((?:src|lib|app|packages)\/[\w./-]+\.(?:ts|tsx|js|jsx))\b/g;
    for (const m of text.matchAll(fileRegex)) {
      const file = m[1].replace(/\\/g, "/");
      if (
        !file.includes("generated-types") &&
        !file.includes(".test.") &&
        !file.includes(".spec.")
      ) {
        matches.add(file);
      }
    }
    return Array.from(matches);
  }

  private extractRenames(
    text: string,
  ): Array<{ oldSymbol: string; newSymbol: string }> {
    const pairs: Array<{ oldSymbol: string; newSymbol: string }> = [];
    const seen = new Set<string>();

    const addPair = (oldSymbol?: string, newSymbol?: string) => {
      if (!oldSymbol || !newSymbol || oldSymbol === newSymbol) return;
      const key = `${oldSymbol}=>${newSymbol}`;
      if (seen.has(key)) return;
      seen.add(key);
      pairs.push({ oldSymbol, newSymbol });
    };

    // 1. الگوهای رایج در پرامپت BC Records / JSON
    for (const m of text.matchAll(
      /"old"\s*:\s*"([^"]+)"[\s\S]{0,120}?"new"\s*:\s*"([^"]+)"/g,
    )) {
      addPair(m[1], m[2]);
    }
    for (const m of text.matchAll(
      /\bold[:=]\s*`?([A-Za-z0-9_]+)`?[\s,;|]+new[:=]\s*`?([A-Za-z0-9_]+)`?/gi,
    )) {
      addPair(m[1], m[2]);
    }

    // 2. الگوهای رایج در پیام‌های خطای TypeScript (مثل TS2551)
    for (const m of text.matchAll(
      /Property '([^']+)' does not exist[\s\S]{0,140}?Did you mean '([^']+)'\?/g,
    )) {
      addPair(m[1], m[2]);
    }

    return pairs;
  }

  private buildGenericPatch(combinedText: string): string {
    const files = this.extractFiles(combinedText);
    const renames = this.extractRenames(combinedText);

    if (files.length === 0 || renames.length === 0) {
      return this.defaultPatch;
    }

    const extracted: ExtractedRename[] = [];
    for (const file of files) {
      for (const r of renames) {
        extracted.push({
          file,
          oldSymbol: r.oldSymbol,
          newSymbol: r.newSymbol,
        });
      }
    }

    // ساخت unified diff استاندارد (بدون وابستگی به شماره خط دقیق، چون PatchApplier بر اساس search/replace عمل می‌کند)
    return extracted
      .map(({ file, oldSymbol, newSymbol }) =>
        [
          `--- a/${file}`,
          `+++ b/${file}`,
          "@@ -1,1 +1,1 @@",
          `-  ${oldSymbol}`,
          `+  ${newSymbol}`,
        ].join("\n"),
      )
      .join("\n");
  }

  private extractFirstSymbol(text: string): string {
    const propMatch = text.match(/Property '([^']+)' does not exist/);
    if (propMatch?.[1]) return propMatch[1];
    const oldMatch = text.match(/"old"\s*:\s*"([^"]+)"/);
    if (oldMatch?.[1]) return oldMatch[1];
    return "user_name";
  }

  private extractErrorCode(text: string): string {
    const codeMatch = text.match(/\b(TS\d{4})\b/);
    return codeMatch?.[1] ?? "TS2551";
  }

  async chat(
    messages: LLMMessage[],
    options?: LLMRequestOptions,
  ): Promise<LLMResponse> {
    this.callCount++;
    const startMs = Date.now();
    const model = options?.model ?? "mock";

    const lastMessage = messages[messages.length - 1]?.content ?? "";
    const combinedRaw = messages.map((m) => m.content).join("\n");
    const combinedLower = combinedRaw.toLowerCase();
    const lastLower = lastMessage.toLowerCase();

    // 1. Mock عمومی برای ErrorInterpreter
    if (
      lastMessage.includes("Group these errors by their root cause") ||
      lastMessage.includes("TypeScript Errors:") ||
      lastLower.includes("errorinterpreter")
    ) {
      const files = this.extractFiles(combinedRaw);
      const renames = this.extractRenames(combinedRaw);
      const errorCode = this.extractErrorCode(combinedRaw);
      const summary =
        renames.length > 0
          ? `Detected schema mismatch: ${renames.map((r) => `${r.oldSymbol} → ${r.newSymbol}`).join(", ")}.`
          : "TypeScript errors detected after OpenAPI spec regeneration.";

      return {
        content: JSON.stringify({
          summary,
          groups: [
            {
              bc_id: "BC-1",
              error_codes: [errorCode],
              files: files.length > 0 ? files : ["src/api.ts"],
              suggested_fix:
                renames.length > 0
                  ? `Update references from ${renames[0].oldSymbol} to ${renames[0].newSymbol}`
                  : "Align client references with regenerated OpenAPI types",
            },
          ],
        }),
        model,
        latencyMs: Date.now() - startMs,
        usage: {
          prompt_tokens: 300,
          completion_tokens: 120,
          total_tokens: 420,
        },
      };
    }

    // 2. Mock عمومی برای ChangeClassifier
    if (
      lastMessage.includes("classify them into breaking change records") ||
      lastMessage.includes("Raw changes:") ||
      combinedLower.includes("openapi breaking changes")
    ) {
      const renames = this.extractRenames(combinedRaw);
      const firstRename = renames[0];
      const schemaMatch =
        combinedRaw.match(/"schema"\s*:\s*"([^"]+)"/) ??
        combinedRaw.match(/\/components\/schemas\/([A-Za-z0-9_]+)/);

      return {
        content: JSON.stringify([
          {
            id: "BC-1",
            type: firstRename ? "PROPERTY_RENAMED" : "TYPE_CHANGED",
            schema: schemaMatch?.[1] ?? "Unknown",
            old: firstRename?.oldSymbol ?? this.extractFirstSymbol(combinedRaw),
            new: firstRename?.newSymbol ?? null,
            endpoint: null,
            source_path: schemaMatch?.[1]
              ? `/components/schemas/${schemaMatch[1]}`
              : "/components/schemas",
          },
        ]),
        model,
        latencyMs: Date.now() - startMs,
        usage: {
          prompt_tokens: 200,
          completion_tokens: 100,
          total_tokens: 300,
        },
      };
    }

    // 3. Mock عمومی برای PatchAgent
    if (
      lastLower.includes("generate a patch") ||
      lastLower.includes("bc-") ||
      combinedLower.includes("ts2") ||
      combinedLower.includes("patch")
    ) {
      const patch = this.buildGenericPatch(combinedRaw);
      return {
        content: JSON.stringify({
          patch,
          explanation: "Generic mock patch synthesized from prompt context",
        }),
        model,
        latencyMs: Date.now() - startMs,
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
        },
      };
    }

    // 4. Fallback ساخت‌یافته برای درخواست‌های ناشناخته
    return {
      content: JSON.stringify({
        patch: "",
        explanation: "Unknown mock request",
      }),
      model,
      latencyMs: Date.now() - startMs,
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    };
  }
}
