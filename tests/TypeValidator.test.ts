import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { TypeValidator } from "../src/components/TypeValidator";

describe("TypeValidator", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "type-validator-test-"));
  });

  afterEach(() => {
    jest.restoreAllMocks();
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

    const execSpy = jest
      .spyOn(childProcess, "execSync")
      .mockImplementation(() => {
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

    expect(execSpy).toHaveBeenCalledWith(
      "npx tsc --noEmit --pretty false",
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
});
