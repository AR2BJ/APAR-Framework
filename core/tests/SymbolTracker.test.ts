import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { BCRecord } from "../src/components/RecordValidator";
import { SymbolTracker } from "../src/components/SymbolTracker";

describe("SymbolTracker", () => {
  const repoPath = path.resolve(
    __dirname,
    "../data/repos/test/client-repo",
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
        `  const user_name = 'local-var';`, // خط 3: نباید match شود
        `  const a = user.user_name;`, // خط 4: باید match شود (UserDTO)
        `  const b = order.user_name;`, // خط 5: با schemaName='UserDTO' نباید match شود
        `  const { user_name: destructured } = user;`, // خط 6: BindingElement
        `  return { user_name, a, b, destructured };`, // خط 7: shorthand property
        `}`,
      ].join("\n"),
      "utf8",
    );
  });

  afterEach(() => {
    fs.rmSync(tempRepo, { recursive: true, force: true });
  });

  it("should find property references in the real fixture repo", () => {
    if (!fs.existsSync(repoPath)) {
      // fixture در آرشیو فعلی موجود نیست؛ این تست را skip می‌کنیم
      return;
    }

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
    // خط ۶ (destructuring) باید برگردانده شود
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
        breaking: true,
        old: "user_name",
        new: "username",
        schema: "UserDTO",
        endpoint: null,
        source_path: "/components/schemas/UserDTO",
      },
      {
        id: "BC-2",
        type: "PROPERTY_REMOVED",
        breaking: true,
        old: "user_name",
        new: null,
        schema: "OrderDTO",
        endpoint: null,
        source_path: "/components/schemas/OrderDTO",
      },
      {
        id: "BC-3",
        type: "TYPE_CHANGED",
        breaking: true,
        old: "user_name",
        new: "user_name",
        schema: "Unknown",
        endpoint: null,
        source_path: "/components/schemas/UserDTO",
      },
      {
        id: "BC-4",
        type: "PROPERTY_ADDED",
        breaking: false,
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

  it("should respect maxResults option in findReferences", () => {
    const tracker = new SymbolTracker(tempRepo);
    const locations = tracker.findReferences("user_name", { maxResults: 1 });

    expect(locations).toHaveLength(1);
  });

  it("should build slices from locations with correct line ranges", () => {
    const tracker = new SymbolTracker(tempRepo);
    const records: BCRecord[] = [
      {
        id: "BC-1",
        type: "PROPERTY_RENAMED",
        breaking: true,
        old: "user_name",
        new: "username",
        schema: "UserDTO",
        endpoint: null,
        source_path: "/components/schemas/UserDTO",
      },
    ];

    const locations = tracker.locateFromBCRecords(records);
    const slices = tracker.buildSlicesFromLocations(records, locations, 1);

    expect(slices.length).toBeGreaterThan(0);
    expect(slices[0].bcId).toBe("BC-1");
    expect(slices[0].symbol).toBe("user_name");
    expect(slices[0].file).toBe("src/api.ts");
    expect(slices[0].startLine).toBeGreaterThanOrEqual(1);
    expect(slices[0].endLine).toBeGreaterThanOrEqual(slices[0].startLine);
  });

  it("should include shorthand property assignment and destructuring locations", () => {
    const tracker = new SymbolTracker(tempRepo);
    const locations = tracker.findReferences("user_name");

    const lines = locations.map((loc) => loc.line);
    expect(lines).toContain(4); // user.user_name
    expect(lines).toContain(6); // destructuring
    expect(lines).toContain(7); // shorthand property
  });
});
