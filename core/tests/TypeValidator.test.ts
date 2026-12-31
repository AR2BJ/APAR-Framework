import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { TypeValidator } from "../src/components/TypeValidator";
import { execSync } from "child_process";

jest.mock("child_process", () => ({
  execSync: jest.fn(),
}));

const mockedExecSync = execSync as jest.MockedFunction<typeof execSync>;
const actualExecSync =
  jest.requireActual<typeof import("child_process")>("child_process").execSync;

describe("TypeValidator", () => {
  let tempRoot: string;

  beforeEach(() => {
    jest.resetAllMocks();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "type-validator-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("should detect TypeScript errors in a repo with TS2322", () => {
    const repoPath = path.join(tempRoot, "client-repo-with-error");
    fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repoPath, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            strict: true,
          },
          include: ["src/**/*"],
        },
        null,
        2,
      ),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoPath, "src/api.ts"),
      'const x: number = "hello";\nconsole.log(x);\n',
      "utf8",
    );

    mockedExecSync.mockImplementation(() => {
      const err: any = new Error("tsc failed");
      err.stdout = Buffer.from(
        "src/api.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
        "utf8",
      );
      err.stderr = Buffer.from("", "utf8");
      throw err;
    });

    const validator = new TypeValidator(repoPath);
    const result = validator.validate();

    expect(result.success).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].error_code).toBe("TS2322");
    expect(result.errors[0].file_path).toContain("src/api.ts");
    expect(result.errors[0].context_code).toContain(
      'const x: number = "hello";',
    );
  });

  it("should return success=true and empty errors for valid TypeScript code", () => {
    const repoPath = path.join(tempRoot, "client-repo-valid");
    fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repoPath, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            strict: true,
          },
          include: ["src/**/*"],
        },
        null,
        2,
      ),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoPath, "src/api.ts"),
      "export const sum = (a: number, b: number): number => a + b;\n",
      "utf8",
    );

    mockedExecSync.mockReturnValue(Buffer.from("", "utf8"));

    const validator = new TypeValidator(repoPath);
    const result = validator.validate();

    expect(result.success).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("should parse both paren and colon tsc formats and normalize paths", () => {
    const repoPath = path.join(tempRoot, "mocked-repo");
    fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repoPath, "src/a.ts"),
      ["line 1", "line 2", "bad line 3", "line 4", "line 5"].join("\n"),
      "utf8",
    );

    const rawTscOutput = [
      "src\\a.ts(3,7): error TS2322: Type string is not assignable to number.",
      "src\\missing.ts:10:2 - error TS2304: Cannot find name foo.",
    ].join("\n");

    mockedExecSync.mockImplementation(() => {
      const err: any = new Error("tsc failed");
      err.stdout = Buffer.from(rawTscOutput, "utf8");
      err.stderr = Buffer.from("", "utf8");
      throw err;
    });

    const validator = new TypeValidator(repoPath, {
      timeoutMs: 15_000,
      maxBufferBytes: 2 * 1024 * 1024,
    });
    const result = validator.validate();

    expect(mockedExecSync).toHaveBeenCalledWith(
      expect.stringContaining("tsc --noEmit --pretty false"),
      expect.objectContaining({
        cwd: path.resolve(repoPath),
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
      }),
    );

    expect(result.success).toBe(false);
    expect(result.errors).toHaveLength(2);

    expect(result.errors[0]).toMatchObject({
      file_path: "src/a.ts",
      line: 3,
      character: 7,
      error_code: "TS2322",
    });
    expect(result.errors[0].context_code).toContain("bad line 3");

    expect(result.errors[1]).toMatchObject({
      file_path: "src/missing.ts",
      line: 10,
      character: 2,
      error_code: "TS2304",
      context_code: "",
    });
  });

  it("should fall back to error.message when stdout/stderr are empty", () => {
    const repoPath = path.join(tempRoot, "failing-repo");
    fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });

    mockedExecSync.mockImplementation(() => {
      const err: any = new Error("tsc command failed with SIGTERM");
      throw err;
    });

    const validator = new TypeValidator(repoPath);
    const result = validator.validate();

    expect(result.success).toBe(false);
    expect(result.errors).toEqual([]);
    expect(result.rawOutput).toContain("tsc command failed");
  });

  it("should include context_code lines around the error line", () => {
    const repoPath = path.join(tempRoot, "context-repo");
    fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repoPath, "src/api.ts"),
      [
        "line 1",
        "line 2",
        "line 3 bad",
        "line 4",
        "line 5",
        "line 6",
        "line 7",
      ].join("\n"),
      "utf8",
    );

    mockedExecSync.mockImplementation(() => {
      const err: any = new Error("tsc failed");
      err.stdout = Buffer.from(
        "src/api.ts(3,1): error TS2322: bad line",
        "utf8",
      );
      err.stderr = Buffer.from("", "utf8");
      throw err;
    });

    const validator = new TypeValidator(repoPath);
    const result = validator.validate();

    expect(result.errors).toHaveLength(1);
    const ctx = result.errors[0].context_code ?? "";
    // پنجره context: خط 1 تا 5 (۲ خط قبل و ۲ خط بعد از خط ۳)
    expect(ctx).toContain("line 1");
    expect(ctx).toContain("line 3 bad");
    expect(ctx).toContain("line 5");
  });

  it("should return empty context_code when file is missing", () => {
    const repoPath = path.join(tempRoot, "missing-file-repo");
    fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });

    mockedExecSync.mockImplementation(() => {
      const err: any = new Error("tsc failed");
      err.stdout = Buffer.from(
        "src/does-not-exist.ts(1,1): error TS2304: Cannot find name foo",
        "utf8",
      );
      err.stderr = Buffer.from("", "utf8");
      throw err;
    });

    const validator = new TypeValidator(repoPath);
    const result = validator.validate();

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].context_code).toBe("");
  });

  it("should use local tsc binary when present in projectRoot/node_modules/.bin", () => {
    const localTsc = path.join(process.cwd(), "node_modules", ".bin", "tsc");
    if (!fs.existsSync(localTsc)) return;

    mockedExecSync.mockReturnValue(Buffer.from("", "utf8"));
    const repoPath = path.join(tempRoot, "local-tsc-repo");
    fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });

    const validator = new TypeValidator(repoPath);
    validator.validate();

    expect(mockedExecSync).toHaveBeenCalledWith(
      expect.stringContaining("tsc --noEmit --pretty false"),
      expect.anything(),
    );
  });

  it("should verify local tsc binary is executable when present", () => {
    const localTsc = path.join(process.cwd(), "node_modules", ".bin", "tsc");
    if (!fs.existsSync(localTsc)) return;

    expect(() =>
      actualExecSync(`"${localTsc}" --version`, { stdio: "pipe" }),
    ).not.toThrow();
  });
});
