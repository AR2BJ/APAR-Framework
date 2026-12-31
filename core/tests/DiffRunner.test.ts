import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { DiffRunner } from "../src/components/DiffRunner";
import { execFileSync } from "child_process";

jest.mock("child_process", () => ({
  execFileSync: jest.fn(),
}));

const mockedExecFileSync = execFileSync as jest.MockedFunction<
  typeof execFileSync
>;

describe("DiffRunner", () => {
  const testDir = path.resolve(__dirname, "../data/scenarios/test");
  const oldSpec = path.join(testDir, "sample-openapi-old.yaml");
  const newSpec = path.join(testDir, "sample-openapi-new.yaml");

  let tempDir: string;
  let tempOld: string;
  let tempNew: string;

  beforeEach(() => {
    jest.resetAllMocks();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "diff-runner-test-"));
    tempOld = path.join(tempDir, "old.yaml");
    tempNew = path.join(tempDir, "new.yaml");
    fs.writeFileSync(tempOld, "openapi: 3.0.0\n", "utf8");
    fs.writeFileSync(tempNew, "openapi: 3.0.0\n", "utf8");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("should detect breaking changes between two specs", () => {
    const mockJson = {
      paths: {
        "/users/{id}": {
          responses: {
            "200": {
              content: {
                properties: {
                  added: ["username"],
                  deleted: ["user_name"],
                },
              },
            },
          },
        },
      },
    };
    mockedExecFileSync.mockReturnValue(
      Buffer.from(JSON.stringify(mockJson), "utf8"),
    );

    const diffRunner = new DiffRunner(oldSpec, newSpec);
    const result = diffRunner.run();

    expect(result).toBeDefined();
    expect(Array.isArray(result.changes)).toBe(true);
    expect(result.changes.length).toBe(2);

    const descriptions = result.changes.map((c) => c.description).join(" ");
    expect(descriptions).toContain("username");
    expect(descriptions).toContain("user_name");
  });

  it("should throw when old or new spec file does not exist", () => {
    const missingSpec = path.join(tempDir, "missing.yaml");

    expect(() => new DiffRunner(missingSpec, tempNew).run()).toThrow(
      /Old spec not found/,
    );
    expect(() => new DiffRunner(tempOld, missingSpec).run()).toThrow(
      /New spec not found/,
    );
  });

  it("should return empty result when oasdiff output is empty", () => {
    mockedExecFileSync.mockReturnValue(Buffer.from("   \n  ", "utf8"));

    const diffRunner = new DiffRunner(tempOld, tempNew);
    const result = diffRunner.run();

    expect(result).toEqual({ rawJson: {}, changes: [] });
  });

  it("should traverse nested added and deleted items including objects", () => {
    const mockJson = {
      components: {
        schemas: {
          User: {
            added: ["username", { name: "role" }],
            deleted: ["user_name"],
          },
        },
      },
    };
    mockedExecFileSync.mockReturnValue(
      Buffer.from(JSON.stringify(mockJson), "utf8"),
    );

    const diffRunner = new DiffRunner(tempOld, tempNew);
    const result = diffRunner.run();

    expect(result.changes).toEqual([
      {
        type: "added",
        path: "/components/schemas/User",
        newValue: "username",
        description: "'username' added at /components/schemas/User",
      },
      {
        type: "added",
        path: "/components/schemas/User",
        newValue: { name: "role" },
        description: '\'{"name":"role"}\' added at /components/schemas/User',
      },
      {
        type: "deleted",
        path: "/components/schemas/User",
        oldValue: "user_name",
        description: "'user_name' removed at /components/schemas/User",
      },
    ]);
  });

  it("should detect modified ({ from, to }) changes", () => {
    const mockJson = {
      components: {
        schemas: {
          User: {
            properties: {
              age: {
                from: "string",
                to: "number",
              },
            },
          },
        },
      },
    };
    mockedExecFileSync.mockReturnValue(
      Buffer.from(JSON.stringify(mockJson), "utf8"),
    );

    const diffRunner = new DiffRunner(tempOld, tempNew);
    const result = diffRunner.run();

    expect(result.changes).toEqual([
      {
        type: "modified",
        path: "/components/schemas/User/properties/age",
        oldValue: "string",
        newValue: "number",
        description:
          "changed from 'string' to 'number' at /components/schemas/User/properties/age",
      },
    ]);
  });

  it("should throw a clear error when oasdiff returns invalid JSON", () => {
    mockedExecFileSync.mockReturnValue(Buffer.from("not-json-output", "utf8"));

    const diffRunner = new DiffRunner(tempOld, tempNew);

    expect(() => diffRunner.run()).toThrow(
      /failed to parse oasdiff JSON output/,
    );
  });

  it("should throw when oasdiff fails without stdout", () => {
    const err = Object.assign(new Error("command failed"), {
      stderr: Buffer.from("binary not found", "utf8"),
    });
    mockedExecFileSync.mockImplementation(() => {
      throw err;
    });

    const diffRunner = new DiffRunner(tempOld, tempNew);

    expect(() => diffRunner.run()).toThrow(/oasdiff failed: binary not found/);
  });

  it("should still parse stdout if execFileSync throws with non-empty stdout", () => {
    const err = Object.assign(new Error("exit code 1"), {
      stdout: Buffer.from(JSON.stringify({ added: ["x"] }), "utf8"),
    });
    mockedExecFileSync.mockImplementation(() => {
      throw err;
    });

    const diffRunner = new DiffRunner(tempOld, tempNew);
    const result = diffRunner.run();

    expect(result.changes).toHaveLength(1);
    expect(result.changes[0].newValue).toBe("x");
  });

  it("should pass timeout, maxBuffer and bin options to execFileSync", () => {
    mockedExecFileSync.mockReturnValue(Buffer.from("", "utf8"));

    const diffRunner = new DiffRunner(tempOld, tempNew, {
      timeoutMs: 1234,
      maxBufferBytes: 5678,
      oasdiffBin: "/usr/local/bin/oasdiff",
    });
    diffRunner.run();

    expect(mockedExecFileSync).toHaveBeenCalledWith(
      "/usr/local/bin/oasdiff",
      expect.arrayContaining(["diff", "--format=json"]),
      expect.objectContaining({
        timeout: 1234,
        maxBuffer: 5678,
        stdio: "pipe",
      }),
    );
  });
});
