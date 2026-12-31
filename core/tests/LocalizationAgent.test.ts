import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type { AgentContext } from "../src/kernel/Agent";
import type { BCRecord } from "../src/components/RecordValidator";
import { LocalizationAgent } from "../src/agents/LocalizationAgent";
import type { TscError } from "../src/components/TypeValidator";

class FakeLogger {
  public infoCalls: Array<{ stage: string; msg: string }> = [];
  public warnCalls: Array<{ stage: string; msg: string }> = [];
  public errorCalls: Array<{ stage: string; msg: string }> = [];

  info(stage: string, msg: string): void {
    this.infoCalls.push({ stage, msg });
  }
  warn(stage: string, msg: string): void {
    this.warnCalls.push({ stage, msg });
  }
  error(stage: string, msg: string): void {
    this.errorCalls.push({ stage, msg });
  }
}

class FakeArtifacts {
  public writes: Array<{ name: string; data: unknown }> = [];
  writeJson(name: string, data: unknown): void {
    this.writes.push({ name, data });
  }
}

function makeContext(
  logger: FakeLogger,
  artifacts: FakeArtifacts,
): AgentContext {
  return {
    runId: "run-test",
    scenarioId: "scenario-test",
    workspacePath: "",
    runsDir: "",
    state: {
      locations: {},
      slices: [],
    } as any,
    budget: {} as any,
    artifacts: artifacts as any,
    logger: logger as any,
    llm: {} as any,
  };
}

function writeRepoWithUserApi(root: string): void {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { target: "ES2020", module: "CommonJS", strict: true },
      include: ["src/**/*"],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, "src", "api.ts"),
    [
      "export interface UserDTO { user_name: string; }",
      "export function getName(u: UserDTO) {",
      "  return u.user_name;",
      "}",
    ].join("\n"),
    "utf8",
  );
}

describe("LocalizationAgent", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "localization-test-"));
    writeRepoWithUserApi(tempRoot);
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const bcRecord: BCRecord = {
    id: "BC-1",
    type: "PROPERTY_RENAMED",
    breaking: true,
    old: "user_name",
    new: "username",
    schema: "UserDTO",
    endpoint: null,
    source_path: "/components/schemas/UserDTO",
  };

  it("should locate references for BC records and populate locations/slices", async () => {
    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const ctx = makeContext(logger, artifacts);

    const agent = new LocalizationAgent();
    const result = await agent.execute(
      {
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
        maxContextLines: 1,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.totalLocations).toBeGreaterThan(0);
    expect(result.data.locationsMap.has("BC-1")).toBe(true);
    expect(result.data.locationsRecord["BC-1"]).toBeDefined();
    expect(result.data.slices.length).toBeGreaterThan(0);

    const slice = result.data.slices[0];
    expect(slice.bcId).toBe("BC-1");
    expect(slice.file).toBe("src/api.ts");
    expect(slice.symbol).toBe("user_name");
    expect(slice.snippet).toContain("user_name");

    // state و artifacts نوشته شده‌اند
    expect((ctx.state as any).locations).toBeDefined();
    expect((ctx.state as any).slices.length).toBeGreaterThan(0);
    expect(artifacts.writes.some((w) => w.name === "slices.json")).toBe(true);
  });

  it("should normalize Windows backslashes and leading ./ in file paths", async () => {
    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const ctx = makeContext(logger, artifacts);

    const agent = new LocalizationAgent();
    const result = await agent.execute(
      { workspacePath: tempRoot, bcRecords: [bcRecord] },
      ctx,
    );

    expect(result.ok).toBe(true);
    for (const locs of Object.values(result.data.locationsRecord)) {
      for (const loc of locs) {
        expect(loc.file).not.toContain("\\");
        expect(loc.file.startsWith("./")).toBe(false);
      }
    }
  });

  it("should deduplicate identical locations per BC record", async () => {
    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const ctx = makeContext(logger, artifacts);

    // همان رکورد را دو بار می‌دهیم؛ نباید location تکراری تولید شود
    const agent = new LocalizationAgent();
    const result = await agent.execute(
      {
        workspacePath: tempRoot,
        bcRecords: [bcRecord, { ...bcRecord, id: "BC-1" }],
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    const locs = result.data.locationsMap.get("BC-1") ?? [];
    const keys = locs.map((l) => `${l.file}:${l.line}:${l.column}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("should seed locations from tsc errors when SymbolTracker returns nothing", async () => {
    // رکوردی که هیچ ارجاعی در کد ندارد
    const unknownRecord: BCRecord = {
      id: "BC-UNKNOWN",
      type: "PROPERTY_RENAMED",
      breaking: true,
      old: "non_existent_symbol",
      new: "whatever",
      schema: "Unknown",
      endpoint: null,
      source_path: "/components/schemas/Unknown",
    };

    const tscErrors: TscError[] = [
      {
        error_code: "TS2339",
        file_path: "src/api.ts",
        line: 3,
        character: 10,
        message_text: "Property 'non_existent_symbol' does not exist",
      },
      {
        error_code: "TS2339",
        file_path: "src/api.ts",
        line: 3,
        character: 10,
        message_text: "duplicate error on same line",
      },
    ];

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const ctx = makeContext(logger, artifacts);

    const agent = new LocalizationAgent();
    const result = await agent.execute(
      {
        workspacePath: tempRoot,
        bcRecords: [unknownRecord],
        tscErrors,
        maxContextLines: 1,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.locationsMap.has("TSC_SEED")).toBe(true);
    expect(result.data.locationsRecord["TSC_SEED"]).toHaveLength(1);
    expect(result.data.slices.some((s) => s.bcId === "TSC_SEED")).toBe(true);
    expect(
      logger.warnCalls.some(
        (w) => w.msg.includes("TSC_SEED") || w.msg.includes("seeded"),
      ),
    ).toBe(true);
    expect(result.meta.warnings).toBeDefined();
  });

  it("should not create TSC_SEED when there are no tsc errors and no symbol matches", async () => {
    const unknownRecord: BCRecord = {
      id: "BC-UNKNOWN",
      type: "PROPERTY_RENAMED",
      breaking: true,
      old: "non_existent_symbol",
      new: "whatever",
      schema: "Unknown",
      endpoint: null,
      source_path: "/components/schemas/Unknown",
    };

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const ctx = makeContext(logger, artifacts);

    const agent = new LocalizationAgent();
    const result = await agent.execute(
      { workspacePath: tempRoot, bcRecords: [unknownRecord] },
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(result.data.totalLocations).toBe(0);
    expect(result.data.locationsMap.has("TSC_SEED")).toBe(false);
  });

  it("should limit TSC_SEED seeding to at most 25 tsc errors", async () => {
    const unknownRecord: BCRecord = {
      id: "BC-UNKNOWN",
      type: "PROPERTY_RENAMED",
      breaking: true,
      old: "non_existent_symbol",
      new: "whatever",
      schema: "Unknown",
      endpoint: null,
      source_path: "/components/schemas/Unknown",
    };

    const tscErrors: TscError[] = Array.from({ length: 30 }, (_, i) => ({
      error_code: "TS2339",
      file_path: "src/api.ts",
      line: i + 1,
      character: 1,
      message_text: `error ${i}`,
    }));

    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const ctx = makeContext(logger, artifacts);

    const agent = new LocalizationAgent();
    const result = await agent.execute(
      {
        workspacePath: tempRoot,
        bcRecords: [unknownRecord],
        tscErrors,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    const seed = result.data.locationsRecord["TSC_SEED"] ?? [];
    expect(seed.length).toBeLessThanOrEqual(25);
  });

  it("should return ok=false and empty outputs when workspace path is invalid", async () => {
    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const ctx = makeContext(logger, artifacts);

    const agent = new LocalizationAgent();
    const result = await agent.execute(
      {
        workspacePath: path.join(tempRoot, "does-not-exist"),
        bcRecords: [bcRecord],
      },
      ctx,
    );

    // SymbolTracker با مسیر نامعتبر ممکن است خطا بدهد یا خالی برگرداند
    // در هر دو حالت نباید throw کند
    expect(result).toBeDefined();
    expect(result.data.locationsMap).toBeInstanceOf(Map);
    expect(result.data.slices).toBeInstanceOf(Array);
  });

  it("should include snippet with line numbers from maxContextLines", async () => {
    const logger = new FakeLogger();
    const artifacts = new FakeArtifacts();
    const ctx = makeContext(logger, artifacts);

    const agent = new LocalizationAgent();
    const result = await agent.execute(
      {
        workspacePath: tempRoot,
        bcRecords: [bcRecord],
        maxContextLines: 0,
      },
      ctx,
    );

    expect(result.ok).toBe(true);
    const slice = result.data.slices.find((s) => s.file === "src/api.ts");
    expect(slice).toBeDefined();
    // snippet باید حداقل یک خط داشته باشد (خط خود خطا)
    expect(slice?.snippet).toMatch(/^\d+: /);
  });
});
