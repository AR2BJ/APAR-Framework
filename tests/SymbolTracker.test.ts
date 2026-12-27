import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { BCRecord } from "../src/components/RecordValidator";
import { SymbolTracker } from "../src/components/SymbolTracker";

describe("SymbolTracker", () => {
  const repoPath = path.resolve(
    __dirname,
    "../data/scenarios/test/client-repo",
  );

  let tempRepo: string;

  beforeEach(() => {
    tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "symbol-tracker-test-"));
    fs.writeFileSync(
      path.join(tempRepo, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2020",
          module: "CommonJS",
          strict: true,
        },
        include: ["src/**/*", "generated-types.d.ts"],
      }),
      "utf8",
    );
    fs.mkdirSync(path.join(tempRepo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tempRepo, "generated-types.d.ts"),
      `export interface UserDTO { user_name: string; }\nexport interface OrderDTO { user_name: string; }`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(tempRepo, "src/api.ts"),
      [
        `import { UserDTO, OrderDTO } from '../generated-types';`,
        `export function getUserName(user: UserDTO, order: OrderDTO) {`,
        `  const user_name = 'local-var';`, // نباید match شود
        `  const a = user.user_name;`, // باید match شود (UserDTO)
        `  const b = order.user_name;`, // با schemaName='UserDTO' نباید match شود
        `  const { user_name: destructured } = user;`, // BindingElement
        `  return { user_name, a, b, destructured };`, // shorthand property
        `}`,
      ].join("\n"),
      "utf8",
    );
  });

  afterEach(() => {
    fs.rmSync(tempRepo, { recursive: true, force: true });
  });

  it("should find property references in the real fixture repo", () => {
    const tracker = new SymbolTracker(repoPath);
    const locations = tracker.findReferences("user_name");

    expect(locations.length).toBeGreaterThan(0);
    expect(locations.every((loc) => loc.text === "user_name")).toBe(true);
    expect(locations.every((loc) => !path.isAbsolute(loc.file))).toBe(true);
    expect(locations.every((loc) => !loc.file.includes("\\"))).toBe(true);
  });

  it("should ignore local variable declarations and generated-types files", () => {
    const tracker = new SymbolTracker(tempRepo);
    const locations = tracker.findReferences("user_name");

    expect(
      locations.every((loc) => !loc.file.includes("generated-types")),
    ).toBe(true);
    // خط ۳ اعلان متغیر محلی است و نباید برگردانده شود
    expect(locations.some((loc) => loc.line === 3)).toBe(false);
    // خط ۴ (user.user_name) باید برگردانده شود
    expect(locations.some((loc) => loc.line === 4)).toBe(true);
    expect(locations.some((loc) => loc.line === 6)).toBe(true);
  });

  it("should filter PropertyAccessExpression by schemaName hint", () => {
    const tracker = new SymbolTracker(tempRepo);
    const locations = tracker.findReferences("user_name", {
      schemaName: "UserDTO",
      contextLines: 1,
    });

    expect(locations.some((loc) => loc.line === 4)).toBe(true);
    expect(locations.some((loc) => loc.line === 5)).toBe(false);
  });

  it("should locate code for RENAMED, REMOVED, and TYPE_CHANGED but ignore ADDED", () => {
    const tracker = new SymbolTracker(tempRepo);
    const records: BCRecord[] = [
      {
        id: "BC-1",
        type: "PROPERTY_RENAMED",
        old: "user_name",
        new: "username",
        schema: "UserDTO",
        endpoint: null,
        source_path: "/components/schemas/UserDTO",
      },
      {
        id: "BC-2",
        type: "PROPERTY_REMOVED",
        old: "user_name",
        new: null,
        schema: "OrderDTO",
        endpoint: null,
        source_path: "/components/schemas/OrderDTO",
      },
      {
        id: "BC-3",
        type: "TYPE_CHANGED",
        old: "user_name",
        new: "user_name",
        schema: "Unknown",
        endpoint: null,
        source_path: "/components/schemas/UserDTO",
      },
      {
        id: "BC-4",
        type: "PROPERTY_ADDED",
        old: null,
        new: "user_name",
        schema: "UserDTO",
        endpoint: null,
        source_path: "/components/schemas/UserDTO",
      },
    ];

    const result = tracker.locateFromBCRecords(records);

    expect(result.has("BC-1")).toBe(true);
    expect(result.has("BC-2")).toBe(true);
    expect(result.has("BC-3")).toBe(true);
    expect(result.has("BC-4")).toBe(false);
  });
});
