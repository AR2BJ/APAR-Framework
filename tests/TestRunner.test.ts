import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { TestRunner } from "../src/components/TestRunner";

describe("TestRunner", () => {
  let tempRepo: string;

  beforeEach(() => {
    tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "test-runner-test-"));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempRepo, { recursive: true, force: true });
  });

  it("should skip when package.json does not exist", () => {
    const execSpy = jest.spyOn(childProcess, "execSync");
    const runner = new TestRunner(tempRepo);

    const result = runner.run();

    expect(result).toEqual({
      success: true,
      exitCode: 0,
      output: "",
      durationMs: 0,
      command: "",
      skipped: true,
      skipReason: "No valid test script found in package.json.",
    });
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("should skip when package.json has default npm init test script", () => {
    fs.writeFileSync(
      path.join(tempRepo, "package.json"),
      JSON.stringify({
        name: "demo",
        scripts: {
          test: 'echo "Error: no test specified" && exit 1',
        },
      }),
      "utf8",
    );

    const execSpy = jest.spyOn(childProcess, "execSync");
    const runner = new TestRunner(tempRepo);
    const result = runner.run();

    expect(result.skipped).toBe(true);
    expect(result.success).toBe(true);
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("should skip when package.json is invalid JSON or test script is empty", () => {
    fs.writeFileSync(
      path.join(tempRepo, "package.json"),
      "{ invalid json",
      "utf8",
    );
    expect(new TestRunner(tempRepo).run().skipped).toBe(true);

    fs.writeFileSync(
      path.join(tempRepo, "package.json"),
      JSON.stringify({ scripts: { test: "   " } }),
      "utf8",
    );
    expect(new TestRunner(tempRepo).run().skipped).toBe(true);
  });

  it("should run npm test with CI=true and options when a valid test script exists", () => {
    fs.writeFileSync(
      path.join(tempRepo, "package.json"),
      JSON.stringify({
        name: "demo",
        scripts: { test: "jest" },
      }),
      "utf8",
    );

    const execSpy = jest
      .spyOn(childProcess, "execSync")
      .mockReturnValue(Buffer.from("PASS src/api.test.ts\n", "utf8"));

    const runner = new TestRunner(tempRepo, {
      timeoutMs: 30_000,
      maxBufferBytes: 4 * 1024 * 1024,
    });
    const result = runner.run();

    expect(execSpy).toHaveBeenCalledWith(
      "npm test",
      expect.objectContaining({
        cwd: path.resolve(tempRepo),
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        env: expect.objectContaining({ CI: "true" }),
      }),
    );
    expect(result.success).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.command).toBe("npm test");
    expect(result.output).toContain("PASS src/api.test.ts");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("should run custom command even when package.json is missing", () => {
    const execSpy = jest
      .spyOn(childProcess, "execSync")
      .mockReturnValue(Buffer.from("ok", "utf8"));

    const runner = new TestRunner(tempRepo, { command: "  npx vitest run  " });
    const result = runner.run();

    expect(execSpy).toHaveBeenCalledWith(
      "npx vitest run",
      expect.objectContaining({ cwd: path.resolve(tempRepo) }),
    );
    expect(result.success).toBe(true);
    expect(result.command).toBe("npx vitest run");
  });

  it("should return failure details with exitCode and combined stdout/stderr", () => {
    const execSpy = jest
      .spyOn(childProcess, "execSync")
      .mockImplementation(() => {
        const err: any = new Error("tests failed");
        err.status = 2;
        err.stdout = Buffer.from("FAIL src/api.test.ts", "utf8");
        err.stderr = Buffer.from(
          "AssertionError: expected true to be false",
          "utf8",
        );
        throw err;
      });

    const runner = new TestRunner(tempRepo, { command: "npm test" });
    const result = runner.run();

    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("FAIL src/api.test.ts");
    expect(result.output).toContain("AssertionError");
  });

  it("should fallback exitCode to 1 when thrown error has no numeric status", () => {
    jest.spyOn(childProcess, "execSync").mockImplementation(() => {
      throw new Error("timeout exceeded");
    });

    const runner = new TestRunner(tempRepo, { command: "npm test" });
    const result = runner.run();

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
  });
});
