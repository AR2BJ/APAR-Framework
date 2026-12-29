import "dotenv/config";

import * as fs from "fs";
import * as path from "path";

import type { LLMProvider } from "../llm/LLMProvider.js";
import { MockLLMProvider } from "../llm/MockLLMProvider.js";
import { OpenAICompatibleProvider } from "../llm/OpenAICompatibleProvider.js";
import { TarsLLMProvider } from "../llm/TarsLLMProvider.js";
import {
  Orchestrator,
  type ModelsByStage,
} from "../orchestrator/Orchestrator.js";

type ProviderKind = "mock" | "openai" | "tars";

interface ScenarioManifest {
  id?: string;
  repoPath?: string;
  oldSpecPath?: string;
  newSpecPath?: string;
  generatedTypesPath?: string;
}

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

function resolveProjectRoot(startDir: string): string {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 6; depth++) {
    const hasDataDir = fs.existsSync(path.join(current, "data"));
    const hasCorePkg = fs.existsSync(
      path.join(current, "core", "package.json"),
    );
    const hasRootPkg = fs.existsSync(path.join(current, "package.json"));
    if (hasDataDir && (hasCorePkg || hasRootPkg)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(startDir, "../../..");
}

function loadManifest(scenarioDir: string): ScenarioManifest {
  for (const name of ["manifest.json", "scenario.json"]) {
    const fullPath = path.join(scenarioDir, name);
    if (fs.existsSync(fullPath)) {
      try {
        return JSON.parse(
          fs.readFileSync(fullPath, "utf8"),
        ) as ScenarioManifest;
      } catch {
        return {};
      }
    }
  }
  return {};
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid numeric value for --${name}: ${raw}`);
  }
  return Math.floor(value);
}

function createProvider(
  kind: ProviderKind,
  modelOverride?: string,
): LLMProvider {
  switch (kind) {
    case "mock":
      return new MockLLMProvider();
    case "openai":
      return new OpenAICompatibleProvider(
        modelOverride ? { model: modelOverride } : undefined,
      );
    case "tars": {
      const apiKey = process.env.TARS_API_KEY ?? "";
      const baseUrl = process.env.TARS_BASE_URL ?? "";
      const model = modelOverride ?? process.env.TARS_MODEL ?? "";
      if (!apiKey || !baseUrl || !model) {
        throw new Error(
          "Missing TARS_API_KEY, TARS_BASE_URL, or TARS_MODEL for --provider tars",
        );
      }
      return new TarsLLMProvider({ apiKey, baseUrl, model });
    }
  }
}

function buildModelsByStage(
  args: Record<string, string>,
): ModelsByStage | undefined {
  const map: ModelsByStage = {};
  if (args["model-spec"]) map["spec-analysis"] = args["model-spec"];
  if (args["model-loc"]) map.localization = args["model-loc"];
  if (args["model-patch"]) map.patch = args["model-patch"];
  if (args["model-verify"]) map.verification = args["model-verify"];
  return Object.keys(map).length > 0 ? map : undefined;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const providerKind = (args.provider ??
    process.env.APAR_PROVIDER ??
    "mock") as ProviderKind;

  if (!["mock", "openai", "tars"].includes(providerKind)) {
    throw new Error(`Unsupported provider: ${providerKind}`);
  }

  const projectRoot = resolveProjectRoot(__dirname);
  const scenarioDir = path.resolve(
    projectRoot,
    args.scenario ?? "data/scenarios/test",
  );
  const manifest = loadManifest(scenarioDir);

  const repoPath = path.resolve(
    projectRoot,
    args.repo ?? manifest.repoPath ?? path.join(scenarioDir, "client-repo"),
  );
  const oldSpecPath = path.resolve(
    projectRoot,
    args.oldSpec ??
      manifest.oldSpecPath ??
      path.join(scenarioDir, "sample-openapi-old.yaml"),
  );
  const newSpecPath = path.resolve(
    projectRoot,
    args.newSpec ??
      manifest.newSpecPath ??
      path.join(scenarioDir, "sample-openapi-new.yaml"),
  );
  const generatedTypesPath =
    args.types ?? manifest.generatedTypesPath ?? "src/generated-types.ts";

  const maxIterations = parsePositiveInt(
    args.maxIterations,
    2,
    "maxIterations",
  );
  const maxTokens = parsePositiveInt(args.maxTokens, 100_000, "maxTokens");
  const maxTimeMs = parsePositiveInt(args.maxTimeMs, 60_000, "maxTimeMs");

  const defaultModel = args.model ?? process.env.APAR_MODEL;
  const modelsByStage = buildModelsByStage(args);
  const provider = createProvider(providerKind, defaultModel);

  const startedAt = new Date().toISOString();
  const runId = args.runId ?? startedAt.replace(/[:.]/g, "-");

  const orchestrator = new Orchestrator({
    repoPath,
    oldSpecPath,
    newSpecPath,
    generatedTypesPath,
    maxIterations,
    maxTokens,
    maxTimeMs,
    llmProvider: provider,
    model: defaultModel,
    modelsByStage,
    runId,
    enableChangeClassifier: args.classifier !== "false",
    enableErrorInterpreter: args.interpreter !== "false",
    enableTestRunner: args.tests === "true",
    executionIsolation: "temp-copy",
    rollbackFailedIterations: true,
  });

  const result = await orchestrator.run();

  const outDir = args.outDir
    ? path.resolve(projectRoot, args.outDir)
    : path.join(projectRoot, "runs", runId);
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `e2e-${providerKind}.json`);

  const serializableResult = {
    ...result,
    affectedLocations: Object.fromEntries(result.affectedLocations.entries()),
    meta: {
      runId,
      projectRoot,
      scenarioDir,
      provider: providerKind,
      model: defaultModel ?? "default",
      modelsByStage: modelsByStage ?? null,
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
