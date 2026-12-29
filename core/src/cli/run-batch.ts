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
import { WorkspaceManager } from "../kernel/WorkspaceManager.js";

type ProviderKind = "mock" | "openai" | "tars";
type ScenarioOutcome =
  | "resolved"
  | "failed"
  | "invalid_scenario"
  | "infra_error";

interface ScenarioManifest {
  id: string;
  repoPath: string;
  baseCommit?: string;
  oldSpecPath: string;
  newSpecPath: string;
  generatedTypesPath?: string;
  maxIterations?: number;
  split?: "dev" | "test";
  synthetic?: boolean;
}

interface SummaryRow {
  runId: string;
  scenarioId: string;
  split?: string;
  synthetic?: boolean;
  strategy: string;
  outcome: ScenarioOutcome;
  iterations: number;
  tokensUsed: number;
  durationMs: number;
  finalDiffPath: string;
  error?: string;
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
    const hasData = fs.existsSync(path.join(current, "data"));
    const hasCore = fs.existsSync(path.join(current, "core", "package.json"));
    const hasPkg = fs.existsSync(path.join(current, "package.json"));
    if (hasData && (hasCore || hasPkg)) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(startDir, "../../..");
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

function appendEvent(
  eventsLogPath: string,
  payload: Record<string, unknown>,
): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...payload });
  fs.appendFileSync(eventsLogPath, `${line}\n`, "utf8");
}

function discoverScenarios(
  projectRoot: string,
  scenariosDir: string,
  idsFilter?: Set<string>,
): ScenarioManifest[] {
  if (!fs.existsSync(scenariosDir)) {
    throw new Error(`Scenarios directory not found: ${scenariosDir}`);
  }

  const entries = fs.readdirSync(scenariosDir, { withFileTypes: true });
  const manifests: ScenarioManifest[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const scenarioId = entry.name;
    if (idsFilter && !idsFilter.has(scenarioId)) continue;

    const dir = path.join(scenariosDir, scenarioId);
    const manifestFile = fs.existsSync(path.join(dir, "manifest.json"))
      ? path.join(dir, "manifest.json")
      : path.join(dir, "scenario.json");

    if (fs.existsSync(manifestFile)) {
      const raw = JSON.parse(
        fs.readFileSync(manifestFile, "utf8"),
      ) as Partial<ScenarioManifest>;
      manifests.push({
        id: raw.id ?? scenarioId,
        repoPath: path.resolve(
          projectRoot,
          raw.repoPath ?? path.join("data/repos", scenarioId),
        ),
        baseCommit: raw.baseCommit,
        oldSpecPath: path.resolve(
          projectRoot,
          raw.oldSpecPath ?? path.join(dir, "openapi-old.yaml"),
        ),
        newSpecPath: path.resolve(
          projectRoot,
          raw.newSpecPath ?? path.join(dir, "openapi-new.yaml"),
        ),
        generatedTypesPath: raw.generatedTypesPath ?? "src/generated-types.ts",
        maxIterations: raw.maxIterations,
        split: raw.split,
        synthetic: raw.synthetic,
      });
    } else {
      manifests.push({
        id: scenarioId,
        repoPath: path.resolve(projectRoot, dir, "client-repo"),
        oldSpecPath: path.resolve(projectRoot, dir, "sample-openapi-old.yaml"),
        newSpecPath: path.resolve(projectRoot, dir, "sample-openapi-new.yaml"),
        generatedTypesPath: "src/generated-types.ts",
      });
    }
  }

  return manifests.sort((a, b) => a.id.localeCompare(b.id));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const providerKind = (args.provider ??
    process.env.APAR_PROVIDER ??
    "mock") as ProviderKind;

  const projectRoot = resolveProjectRoot(__dirname);
  const runId = args.runId ?? new Date().toISOString().replace(/[:.]/g, "-");
  const scenariosDir = path.resolve(
    projectRoot,
    args.scenariosDir ?? "data/scenarios",
  );
  const workspacesRoot = path.join(projectRoot, "workspaces");
  const runsRoot = path.join(projectRoot, "runs");
  const summaryPath = path.join(runsRoot, runId, "summary.jsonl");

  const cleanupPassed = args.cleanupPassed === "true";
  const keepFailed = args.keepFailed !== "false";
  const maxIterationsDefault = Number(args.maxIterations ?? 2);
  const maxTokens = Number(args.maxTokens ?? 100_000);
  const maxTimeMs = Number(args.maxTimeMs ?? 60_000);

  const idsFilter = args.ids
    ? new Set(
        args.ids
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : undefined;

  const scenarios = discoverScenarios(projectRoot, scenariosDir, idsFilter);
  if (scenarios.length === 0) {
    throw new Error(`No scenarios found in ${scenariosDir}`);
  }

  const defaultModel = args.model ?? process.env.APAR_MODEL;
  const modelsByStage = buildModelsByStage(args);

  const workspaceManager = new WorkspaceManager();
  const provider = createProvider(providerKind, defaultModel);

  fs.mkdirSync(path.dirname(summaryPath), { recursive: true });

  console.log(
    `[batch][run=${runId}] Starting ${scenarios.length} scenario(s) with provider=${providerKind}`,
  );

  for (const scenario of scenarios) {
    const startedAt = Date.now();
    let prepared;

    try {
      prepared = workspaceManager.prepare({
        runId,
        scenarioId: scenario.id,
        repoPath: scenario.repoPath,
        baseCommit: scenario.baseCommit,
        workspacesRoot,
        runsRoot,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const row: SummaryRow = {
        runId,
        scenarioId: scenario.id,
        split: scenario.split,
        synthetic: scenario.synthetic,
        strategy: "none",
        outcome: "infra_error",
        iterations: 0,
        tokensUsed: 0,
        durationMs: Date.now() - startedAt,
        finalDiffPath: "",
        error: msg,
      };
      fs.appendFileSync(summaryPath, `${JSON.stringify(row)}\n`, "utf8");
      console.error(`[run=${runId}][${scenario.id}][infra_error] ${row.error}`);
      continue;
    }

    appendEvent(prepared.eventsLogPath, {
      event: "start",
      scenarioId: scenario.id,
      strategy: prepared.strategy,
      workspacePath: prepared.workspacePath,
    });

    let outcome: ScenarioOutcome = "failed";
    let iterations = 0;
    let tokensUsed = 0;
    let errorMsg: string | undefined;
    let orchestratorResult: Record<string, unknown> | undefined;

    try {
      const orchestrator = new Orchestrator({
        repoPath: prepared.workspacePath,
        oldSpecPath: scenario.oldSpecPath,
        newSpecPath: scenario.newSpecPath,
        generatedTypesPath:
          scenario.generatedTypesPath ?? "src/generated-types.ts",
        maxIterations: scenario.maxIterations ?? maxIterationsDefault,
        maxTokens,
        maxTimeMs,
        llmProvider: provider,
        model: defaultModel,
        modelsByStage,
        runId: `${runId}-${scenario.id}`,
        artifactsDir: runsRoot,
        enableChangeClassifier: args.classifier !== "false",
        enableErrorInterpreter: args.interpreter !== "false",
        enableTestRunner: args.tests === "true",
        executionIsolation: "none", // ایزوله‌سازی توسط WorkspaceManager انجام شده است
        rollbackFailedIterations: true,
      });

      const res = await orchestrator.run();
      iterations = res.totalIterations;
      tokensUsed = res.totalTokensUsed;
      outcome = res.success ? "resolved" : "failed";

      appendEvent(prepared.eventsLogPath, {
        event: "finish",
        outcome,
        iterations,
        tokensUsed,
      });

      orchestratorResult = {
        ...res,
        affectedLocations: Object.fromEntries(res.affectedLocations.entries()),
      };
    } catch (err: unknown) {
      errorMsg = err instanceof Error ? err.message : String(err);
      outcome = errorMsg.toLowerCase().includes("not found")
        ? "invalid_scenario"
        : "infra_error";

      appendEvent(prepared.eventsLogPath, {
        event: "error",
        outcome,
        error: errorMsg,
      });
    }

    const diffText = workspaceManager.writeFinalDiff(
      prepared,
      scenario.repoPath,
      scenario.baseCommit,
    );

    const durationMs = Date.now() - startedAt;
    const resultPayload = {
      runId,
      scenarioId: scenario.id,
      split: scenario.split,
      synthetic: scenario.synthetic,
      strategy: prepared.strategy,
      outcome,
      iterations,
      tokensUsed,
      durationMs,
      diffBytes: Buffer.byteLength(diffText, "utf8"),
      error: errorMsg,
      orchestrator: orchestratorResult,
    };

    fs.writeFileSync(
      prepared.resultJsonPath,
      JSON.stringify(resultPayload, null, 2),
      "utf8",
    );

    const summaryRow: SummaryRow = {
      runId,
      scenarioId: scenario.id,
      split: scenario.split,
      synthetic: scenario.synthetic,
      strategy: prepared.strategy,
      outcome,
      iterations,
      tokensUsed,
      durationMs,
      finalDiffPath: path.relative(projectRoot, prepared.finalDiffPath),
      error: errorMsg,
    };
    fs.appendFileSync(summaryPath, `${JSON.stringify(summaryRow)}\n`, "utf8");

    console.log(
      `[run=${runId}][${scenario.id}][${outcome}] strategy=${prepared.strategy} iter=${iterations} tokens=${tokensUsed} ${durationMs}ms`,
    );

    const shouldKeep = outcome === "resolved" ? !cleanupPassed : keepFailed;
    prepared.cleanup({ keep: shouldKeep });
  }

  console.log(`[batch][run=${runId}] Summary written to: ${summaryPath}`);
}

main().catch((err) => {
  console.error("[batch] Fatal error:", err);
  process.exitCode = 1;
});
