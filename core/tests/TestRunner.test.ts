import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { TestRunner } from "../src/components/TestRunner";
import { execSync } from "child_process";

jest.mock("child_process", () => ({
  execSync: jest.fn(),
}));

const mockedExecSync = execSync as jest.MockedFunction<typeof execSync>;

describe("TestRunner", () => {
  let tempRepo: string;

  beforeEach(() => {
    jest.resetAllMocks();
    tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "test-runner-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempRepo, { recursive: true, force: true });
  });

  it("should skip when package.json does not exist", () => {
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
    expect(mockedExecSync).not.toHaveBeenCalled();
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

    const runner = new TestRunner(tempRepo);
    const result = runner.run();

    expect(result.skipped).toBe(true);
    expect(result.success).toBe(true);
    expect(mockedExecSync).not.toHaveBeenCalled();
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

    mockedExecSync.mockReturnValue(
      Buffer.from("PASS src/api.test.ts\n", "utf8"),
    );

    const runner = new TestRunner(tempRepo, {
      timeoutMs: 30_000,
      maxBufferBytes: 4 * 1024 * 1024,
    });
    const result = runner.run();

    expect(mockedExecSync).toHaveBeenCalledWith(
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
    expect(result.skipped).toBeUndefined();
  });

  it("should run custom command even when package.json is missing", () => {
    mockedExecSync.mockReturnValue(Buffer.from("ok", "utf8"));

    const runner = new TestRunner(tempRepo, { command: "  npx vitest run  " });
    const result = runner.run();

    expect(mockedExecSync).toHaveBeenCalledWith(
      "npx vitest run",
      expect.objectContaining({ cwd: path.resolve(tempRepo) }),
    );
    expect(result.success).toBe(true);
    expect(result.command).toBe("npx vitest run");
  });

  it("should return failure details with exitCode and combined stdout/stderr", () => {
    mockedExecSync.mockImplementation(() => {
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

    expect(mockedExecSync).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("FAIL src/api.test.ts");
    expect(result.output).toContain("AssertionError");
  });

  it("should fallback exitCode to 1 when thrown error has no numeric status", () => {
    mockedExecSync.mockImplementation(() => {
      throw new Error("timeout exceeded");
    });

    const runner = new TestRunner(tempRepo, { command: "npm test" });
    const result = runner.run();

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
  });

  it("should return failure when repo path does not exist", () => {
    const missingRepo = path.join(tempRepo, "does-not-exist");
    const runner = new TestRunner(missingRepo, { command: "npm test" });
    const result = runner.run();

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("Repository path does not exist");
    expect(mockedExecSync).not.toHaveBeenCalled();
  });

  it("should detect timeout from error code ETIMEDOUT or signal SIGTERM", () => {
    mockedExecSync.mockImplementation(() => {
      const err: any = new Error("timed out");
      err.code = "ETIMEDOUT";
      throw err;
    });

    const runner = new TestRunner(tempRepo, {
      command: "npm test",
      timeoutMs: 1000,
    });
    const result = runner.run();

    expect(result.success).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.output).toContain("timed out after 1000ms");
  });

  it("should truncate output when maxOutputChars is exceeded", () => {
    const longOutput = "x".repeat(200);
    mockedExecSync.mockReturnValue(Buffer.from(longOutput, "utf8"));

    const runner = new TestRunner(tempRepo, {
      command: "npm test",
      maxOutputChars: 50,
    });
    const result = runner.run();

    expect(result.success).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.output).toContain("truncated");
    expect(result.output.length).toBeLessThan(longOutput.length);
  });

  it("should include error message in output when stdout and stderr are empty", () => {
    mockedExecSync.mockImplementation(() => {
      const err: any = new Error("command not found");
      err.status = 127;
      throw err;
    });

    const runner = new TestRunner(tempRepo, { command: "npm test" });
    const result = runner.run();

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(127);
    expect(result.output).toContain("command not found");
  });

  it("should prepend local node_modules/.bin to PATH when it exists", () => {
    const binDir = path.join(tempRepo, "node_modules", ".bin");
    fs.mkdirSync(binDir, { recursive: true });
    mockedExecSync.mockReturnValue(Buffer.from("ok", "utf8"));

    const runner = new TestRunner(tempRepo, { command: "npm test" });
    runner.run();

    const callArgs = mockedExecSync.mock.calls[0] as [string, any];
    const env = callArgs[1].env as NodeJS.ProcessEnv;
    expect(env.PATH).toContain(binDir);
    expect(env.CI).toBe("true");
  });

  it("should prefer custom command over package.json test script", () => {
    fs.writeFileSync(
      path.join(tempRepo, "package.json"),
      JSON.stringify({ scripts: { test: "jest" } }),
      "utf8",
    );
    mockedExecSync.mockReturnValue(Buffer.from("ok", "utf8"));

    const runner = new TestRunner(tempRepo, { command: "custom-runner" });
    const result = runner.run();

    expect(mockedExecSync).toHaveBeenCalledWith(
      "custom-runner",
      expect.objectContaining({ cwd: path.resolve(tempRepo) }),
    );
    expect(result.command).toBe("custom-runner");
  });
});
