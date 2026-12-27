import "dotenv/config";

import * as fs from "fs";
import * as path from "path";

import { LLMProvider } from "../src/llm/LLMProvider";
import { MockLLMProvider } from "../src/llm/MockLLMProvider";
import { OpenAICompatibleProvider } from "../src/llm/OpenAICompatibleProvider";
import { Orchestrator } from "../src/orchestrator/Orchestrator";
import { TarsLLMProvider } from "../src/llm/TarsLLMProvider";

type ProviderKind = "mock" | "openai" | "tars";

function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const [key, inlineVal] = token.slice(2).split("=");
      if (inlineVal !== undefined) {
        args[key] = inlineVal;
      } else if (argv[i + 1] && !argv[i + 1].startsWith("--")) {
        args[key] = argv[++i];
      } else {
        args[key] = "true";
      }
    }
  }
  return args;
}

function createProvider(kind: ProviderKind): LLMProvider {
  switch (kind) {
    case "mock":
      return new MockLLMProvider();
    case "openai":
      return new OpenAICompatibleProvider();
    case "tars": {
      const apiKey = process.env.TARS_API_KEY ?? "";
      const baseUrl = process.env.TARS_BASE_URL ?? "";
      const model = process.env.TARS_MODEL ?? "";
      if (!apiKey || !baseUrl || !model) {
        throw new Error(
          "Missing TARS_API_KEY, TARS_BASE_URL, or TARS_MODEL for --provider tars",
        );
      }
      return new TarsLLMProvider({ apiKey, baseUrl, model });
    }
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const providerKind = (args.provider ??
    process.env.APAR_PROVIDER ??
    "mock") as ProviderKind;

  if (!["mock", "openai", "tars"].includes(providerKind)) {
    throw new Error(`Unsupported provider: ${providerKind}`);
  }

  const rootDir = path.resolve(__dirname, "..");
  const scenarioDir = path.resolve(
    rootDir,
    args.scenario ?? "data/scenarios/test",
  );
  const repoPath = path.resolve(
    rootDir,
    args.repo ?? path.join(scenarioDir, "client-repo"),
  );
  const oldSpecPath = path.resolve(
    rootDir,
    args.oldSpec ?? path.join(scenarioDir, "sample-openapi-old.yaml"),
  );
  const newSpecPath = path.resolve(
    rootDir,
    args.newSpec ?? path.join(scenarioDir, "sample-openapi-new.yaml"),
  );
  const generatedTypesPath = args.types ?? "src/generated-types.ts";

  const provider = createProvider(providerKind);

  const orchestrator = new Orchestrator({
    repoPath,
    oldSpecPath,
    newSpecPath,
    generatedTypesPath,
    maxIterations: Number(args.maxIterations ?? 2),
    maxTokens: Number(args.maxTokens ?? 100_000),
    maxTimeMs: Number(args.maxTimeMs ?? 60_000),
    llmProvider: provider,
    enableChangeClassifier: args.classifier !== "false",
    enableErrorInterpreter: args.interpreter !== "false",
    enableTestRunner: args.tests === "true",
    executionIsolation: "temp-copy",
    rollbackFailedIterations: true,
  });

  const startedAt = new Date().toISOString();
  const result = await orchestrator.run();

  const outDir = path.resolve(rootDir, args.outDir ?? "runs");
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `e2e-${providerKind}-${Date.now()}.json`);

  const serializableResult = {
    ...result,
    affectedLocations: Object.fromEntries(result.affectedLocations.entries()),
    meta: {
      provider: providerKind,
      startedAt,
      finishedAt: new Date().toISOString(),
    },
  };

  fs.writeFileSync(
    outFile,
    JSON.stringify(serializableResult, null, 2),
    "utf8",
  );
  console.log(`[E2E] Saved run log to: ${outFile}`);
  console.log(
    `[E2E] success=${result.success} iterations=${result.totalIterations} tokens=${result.totalTokensUsed} isolation=${result.isolationModeUsed}`,
  );
}

main().catch((err) => {
  console.error("[E2E] Failed:", err);
  process.exitCode = 1;
});
