import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { TypeRegenerator } from "../src/components/TypeRegenerator";

jest.mock("child_process", () => ({
  execFileSync: jest.fn(),
  execSync: jest.fn(),
}));

const mockedExecFileSync = childProcess.execFileSync as jest.MockedFunction<
  typeof childProcess.execFileSync
>;

describe("TypeRegenerator", () => {
  const testRepoPath = path.resolve(__dirname, "../data/scenarios/test");
  const specPath = "sample-openapi-new.yaml";
  const outputPath = "generated-types-test.ts";

  const hasIntegrationFixture = fs.existsSync(
    path.join(testRepoPath, specPath),
  );

  afterAll(() => {
    const fullOutputPath = path.resolve(testRepoPath, outputPath);
    if (fs.existsSync(fullOutputPath)) {
      fs.unlinkSync(fullOutputPath);
    }
  });

  (hasIntegrationFixture ? it : it.skip)(
    "should generate TypeScript types from OpenAPI spec (integration)",
    () => {
      const regenerator = new TypeRegenerator(
        testRepoPath,
        specPath,
        outputPath,
      );

      expect(() => regenerator.generateTypes()).not.toThrow();

      const fullOutputPath = path.resolve(testRepoPath, outputPath);
      expect(fs.existsSync(fullOutputPath)).toBe(true);

      const content = fs.readFileSync(fullOutputPath, "utf-8");
      expect(content).toContain("export interface paths");
      expect(content).toContain("username");
    },
    60_000,
  );

  describe("unit behavior with mocked execFileSync", () => {
    let tempDir: string;
    let tempSpec: string;

    beforeEach(() => {
      jest.resetAllMocks();
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "type-regen-test-"));
      tempSpec = path.join(tempDir, "openapi.yaml");
      fs.writeFileSync(tempSpec, "openapi: 3.0.0\n", "utf8");
    });

    afterEach(() => {
      jest.restoreAllMocks();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it("should throw when OpenAPI spec file does not exist", () => {
      const regenerator = new TypeRegenerator(
        tempDir,
        "missing.yaml",
        "src/types.ts",
      );

      expect(() => regenerator.generateTypes()).toThrow(/Spec file not found/);
    });

    it("should create nested output directories and pass options to execFileSync", () => {
      mockedExecFileSync.mockReturnValue(Buffer.from("Generated OK", "utf8"));

      const nestedOut = "src/generated/api/types.ts";
      const regenerator = new TypeRegenerator(
        tempDir,
        "openapi.yaml",
        nestedOut,
        {
          timeoutMs: 15_000,
          maxBufferBytes: 2 * 1024 * 1024,
        },
      );

      regenerator.generateTypes();

      // پوشه‌های تودرتو ساخته شدن
      expect(fs.existsSync(path.join(tempDir, "src/generated/api"))).toBe(true);

      // execFileSync با آرگومان‌های درست صدا زده شد
      expect(mockedExecFileSync).toHaveBeenCalledTimes(1);
      const [bin, args, opts] = mockedExecFileSync.mock.calls[0] as [
        string,
        string[],
        Record<string, unknown>,
      ];
      // bin یا مسیر node_modules/.bin/openapi-typescript است یا "npx"
      expect(bin === "npx" || bin.endsWith("openapi-typescript")).toBe(true);
      // آرگومان‌ها شامل spec مطلق و -o و output مطلق هستند
      expect(args).toEqual(
        expect.arrayContaining([
          path.resolve(tempDir, "openapi.yaml"),
          "-o",
          path.resolve(tempDir, nestedOut),
        ]),
      );
      expect(opts).toMatchObject({
        cwd: path.resolve(tempDir),
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
      });
    });

    it("should rethrow with details when openapi-typescript command fails", () => {
      mockedExecFileSync.mockImplementation(() => {
        const err: any = new Error("command failed");
        err.stderr = Buffer.from("invalid spec", "utf8");
        throw err;
      });

      const regenerator = new TypeRegenerator(
        tempDir,
        "openapi.yaml",
        "types.ts",
      );

      expect(() => regenerator.generateTypes()).toThrow(
        /TypeRegenerator failed for/,
      );
      expect(() => regenerator.generateTypes()).toThrow(/invalid spec/);
    });

    it("should return hasErrors=false when tsc baseline succeeds", () => {
      mockedExecFileSync.mockReturnValue(Buffer.from("", "utf8"));

      const regenerator = new TypeRegenerator(
        tempDir,
        "openapi.yaml",
        "types.ts",
      );

      expect(regenerator.getTscBaseline()).toEqual({
        hasErrors: false,
        output: "",
        exitCode: 0,
        timedOut: false,
      });
    });

    it("should return hasErrors=true and combined output when tsc baseline fails", () => {
      mockedExecFileSync.mockImplementation(() => {
        const err: any = new Error("tsc failed");
        err.stdout = Buffer.from("src/a.ts(1,1): error TS2322: boom", "utf8");
        err.stderr = Buffer.from("", "utf8");
        err.status = 2;
        throw err;
      });

      const regenerator = new TypeRegenerator(
        tempDir,
        "openapi.yaml",
        "types.ts",
      );

      const baseline = regenerator.getTscBaseline();
      expect(baseline.hasErrors).toBe(true);
      expect(baseline.output).toContain("TS2322");
      expect(baseline.exitCode).toBe(2);
      expect(baseline.timedOut).toBe(false);
    });

    it("should detect timeout in tsc baseline", () => {
      mockedExecFileSync.mockImplementation(() => {
        const err: any = new Error("tsc timed out");
        err.code = "ETIMEDOUT";
        throw err;
      });

      const regenerator = new TypeRegenerator(
        tempDir,
        "openapi.yaml",
        "types.ts",
        { timeoutMs: 500 },
      );

      const baseline = regenerator.getTscBaseline();
      expect(baseline.hasErrors).toBe(true);
      expect(baseline.timedOut).toBe(true);
      expect(baseline.output).toContain("timed out after 500ms");
    });

    it("should pass custom tscArgs to execFileSync", () => {
      mockedExecFileSync.mockReturnValue(Buffer.from("", "utf8"));

      const regenerator = new TypeRegenerator(
        tempDir,
        "openapi.yaml",
        "types.ts",
        { tscArgs: ["--noEmit", "--strict"] },
      );
      regenerator.getTscBaseline();

      const [, args] = mockedExecFileSync.mock.calls[0] as [string, string[]];
      expect(args).toEqual(expect.arrayContaining(["--noEmit", "--strict"]));
      expect(args).not.toContain("--pretty");
    });

    it("should include NODE_PATH and PATH pointing to project node_modules", () => {
      mockedExecFileSync.mockReturnValue(Buffer.from("", "utf8"));

      const regenerator = new TypeRegenerator(
        tempDir,
        "openapi.yaml",
        "types.ts",
      );
      regenerator.generateTypes();

      const [, , opts] = mockedExecFileSync.mock.calls[0] as [
        string,
        string[],
        Record<string, unknown>,
      ];
      const env = opts.env as NodeJS.ProcessEnv;
      expect(env.NODE_PATH).toContain("node_modules");
      expect(env.PATH).toContain(path.join("node_modules", ".bin"));
    });
  });
});
