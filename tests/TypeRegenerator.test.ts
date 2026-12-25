import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { TypeRegenerator } from "../src/components/TypeRegenerator";
import { execSync } from "child_process";

describe("TypeRegenerator", () => {
  const testRepoPath = path.resolve(__dirname, "../data/scenarios/test");
  const specPath = "sample-openapi-new.yaml";
  const outputPath = "generated-types-test.ts";

  afterAll(() => {
    const fullOutputPath = path.resolve(testRepoPath, outputPath);
    if (fs.existsSync(fullOutputPath)) {
      fs.unlinkSync(fullOutputPath);
    }
  });

  it("should generate TypeScript types from OpenAPI spec (integration)", () => {
    const regenerator = new TypeRegenerator(testRepoPath, specPath, outputPath);

    expect(() => regenerator.generateTypes()).not.toThrow();

    const fullOutputPath = path.resolve(testRepoPath, outputPath);
    expect(fs.existsSync(fullOutputPath)).toBe(true);

    const content = fs.readFileSync(fullOutputPath, "utf-8");
    expect(content).toContain("export interface paths");
    expect(content).toContain("username");
  });

  describe("unit behavior with mocked execSync", () => {
    let tempDir: string;
    let tempSpec: string;

    beforeEach(() => {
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

    it("should create nested output directories and pass options to execSync", () => {
      const execSpy = jest
        .spyOn({ execSync }, "execSync")
        .mockImplementation((() => Buffer.from("ok", "utf8")) as any);

      // استفاده از jest.mock در سطح فایل یا بررسی مستقیم روی child_process
      jest.resetModules();
      jest.doMock("child_process", () => ({
        execSync: jest.fn(() => Buffer.from("Generated OK", "utf8")),
      }));

      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const {
        TypeRegenerator: MockedRegenerator,
      } = require("../src/components/TypeRegenerator");
      const nestedOut = "src/generated/api/types.ts";
      const regenerator = new MockedRegenerator(
        tempDir,
        "openapi.yaml",
        nestedOut,
        {
          timeoutMs: 15_000,
          maxBufferBytes: 2 * 1024 * 1024,
        },
      );

      regenerator.generateTypes();

      expect(fs.existsSync(path.join(tempDir, "src/generated/api"))).toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const cp = require("child_process");
      expect(cp.execSync).toHaveBeenCalledWith(
        expect.stringContaining("openapi-typescript"),
        expect.objectContaining({
          cwd: path.resolve(tempDir),
          timeout: 15_000,
          maxBuffer: 2 * 1024 * 1024,
        }),
      );

      execSpy.mockRestore();
      jest.dontMock("child_process");
    });

    it("should rethrow when openapi-typescript command fails", () => {
      jest.resetModules();
      jest.doMock("child_process", () => ({
        execSync: jest.fn(() => {
          const err: any = new Error("command failed");
          err.stderr = Buffer.from("invalid spec", "utf8");
          throw err;
        }),
      }));

      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const {
        TypeRegenerator: MockedRegenerator,
      } = require("../src/components/TypeRegenerator");
      const regenerator = new MockedRegenerator(
        tempDir,
        "openapi.yaml",
        "types.ts",
      );

      expect(() => regenerator.generateTypes()).toThrow(/command failed/);
      jest.dontMock("child_process");
    });

    it("should return hasErrors=false when tsc baseline succeeds", () => {
      jest.resetModules();
      jest.doMock("child_process", () => ({
        execSync: jest.fn(() => Buffer.from("", "utf8")),
      }));

      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const {
        TypeRegenerator: MockedRegenerator,
      } = require("../src/components/TypeRegenerator");
      const regenerator = new MockedRegenerator(
        tempDir,
        "openapi.yaml",
        "types.ts",
      );

      expect(regenerator.getTscBaseline()).toEqual({
        hasErrors: false,
        output: "",
      });
      jest.dontMock("child_process");
    });

    it("should return hasErrors=true and combined output when tsc baseline fails", () => {
      jest.resetModules();
      jest.doMock("child_process", () => ({
        execSync: jest.fn(() => {
          const err: any = new Error("tsc failed");
          err.stdout = Buffer.from("src/a.ts(1,1): error TS2322: boom", "utf8");
          err.stderr = Buffer.from("", "utf8");
          throw err;
        }),
      }));

      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const {
        TypeRegenerator: MockedRegenerator,
      } = require("../src/components/TypeRegenerator");
      const regenerator = new MockedRegenerator(
        tempDir,
        "openapi.yaml",
        "types.ts",
      );

      const baseline = regenerator.getTscBaseline();
      expect(baseline.hasErrors).toBe(true);
      expect(baseline.output).toContain("TS2322");
      jest.dontMock("child_process");
    });
  });
});
