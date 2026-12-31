import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { ArtifactStore } from "../src/kernel/Artifacts";

describe("ArtifactStore", () => {
  let tempRoot: string;
  let store: ArtifactStore;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-store-test-"));
    store = new ArtifactStore(path.join(tempRoot, "runs", "run-1"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("should create baseDir recursively on construction", () => {
    expect(fs.existsSync(store.baseDir)).toBe(true);
    expect(store.baseDir).toBe(path.resolve(tempRoot, "runs", "run-1"));
  });

  it("should create iteration directory and return its absolute path", () => {
    const dir = store.iterationDir(1);

    expect(fs.existsSync(dir)).toBe(true);
    expect(path.basename(dir)).toBe("iter-1");
    expect(path.isAbsolute(dir)).toBe(true);

    // فراخوانی دوباره نباید خطا بده
    expect(() => store.iterationDir(1)).not.toThrow();

    // iteration های متفاوت پوشه‌های متفاوت می‌سازند
    const dir2 = store.iterationDir(2);
    expect(dir2).not.toBe(dir);
    expect(fs.existsSync(dir2)).toBe(true);
  });

  it("should write JSON file with pretty formatting and trailing newline", () => {
    const data = { a: 1, b: ["x", "y"] };
    const fullPath = store.writeJson("nested/out.json", data);

    expect(fs.existsSync(fullPath)).toBe(true);
    expect(fullPath).toBe(path.join(store.baseDir, "nested", "out.json"));

    const raw = fs.readFileSync(fullPath, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw)).toEqual(data);
    // pretty formatting: باید خط جدید و indent داشته باشد
    expect(raw).toContain('\n  "a": 1');
  });

  it("should write text file exactly as provided", () => {
    const content = "line 1\nline 2\n";
    const fullPath = store.writeText("logs/out.txt", content);

    expect(fs.existsSync(fullPath)).toBe(true);
    expect(fs.readFileSync(fullPath, "utf8")).toBe(content);
  });

  it("should append JSONL records with ISO timestamp", () => {
    const p1 = store.appendJsonl("events.jsonl", { event: "start" });
    const p2 = store.appendJsonl("events.jsonl", { event: "end" });

    expect(p1).toBe(p2);

    const lines = fs
      .readFileSync(p1, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    expect(lines).toHaveLength(2);
    expect(lines[0].event).toBe("start");
    expect(lines[1].event).toBe("end");
    expect(typeof lines[0].ts).toBe("string");
    // ISO 8601 timestamp
    expect(() => new Date(lines[0].ts).toISOString()).not.toThrow();
    expect(lines[0].ts).toBe(new Date(lines[0].ts).toISOString());
  });

  it("should overwrite record fields by passed record in appendJsonl", () => {
    const p = store.appendJsonl("events.jsonl", {
      ts: "custom-ts",
      event: "x",
    });
    const parsed = JSON.parse(fs.readFileSync(p, "utf8").trim());
    expect(parsed.ts).toBe("custom-ts");
    expect(parsed.event).toBe("x");
  });

  it("should write string iteration artifacts as text and object artifacts as JSON", () => {
    const textPath = store.writeIterationArtifact(1, "tsc.txt", "error line");
    expect(fs.readFileSync(textPath, "utf8")).toBe("error line");

    const jsonPath = store.writeIterationArtifact(1, "guard.json", {
      isValid: true,
    });
    expect(JSON.parse(fs.readFileSync(jsonPath, "utf8"))).toEqual({
      isValid: true,
    });

    expect(path.basename(path.dirname(textPath))).toBe("iter-1");
    expect(path.basename(path.dirname(jsonPath))).toBe("iter-1");
  });

  it("should report exists() correctly", () => {
    expect(store.exists("nothing.txt")).toBe(false);

    store.writeText("present.txt", "hi");
    expect(store.exists("present.txt")).toBe(true);

    // مسیر با اسلش ابتدایی هم باید درست resolve شود
    expect(store.exists("/present.txt")).toBe(true);
  });

  it("should reject paths that escape baseDir via ..", () => {
    expect(() => store.writeText("../escape.txt", "bad")).toThrow(
      /escapes baseDir/,
    );
    expect(() => store.writeJson("../escape.json", {})).toThrow(
      /escapes baseDir/,
    );
    expect(() => store.appendJsonl("../escape.jsonl", {})).toThrow(
      /escapes baseDir/,
    );
  });

  it("should reject absolute paths outside baseDir", () => {
    const outside = path.join(tempRoot, "outside.txt");
    expect(() => store.writeText(outside, "bad")).toThrow(/escapes baseDir/);
  });

  it("should accept nested relative paths with backslashes normalized", () => {
    const fullPath = store.writeText("nested\\dir\\file.txt", "ok");
    expect(fullPath).toBe(
      path.join(store.baseDir, "nested", "dir", "file.txt"),
    );
    expect(fs.readFileSync(fullPath, "utf8")).toBe("ok");
  });

  it("should allow writing directly into baseDir when relativePath is empty-ish after normalization", () => {
    // "/" normalizes to "" => resolved === baseDir، که مجاز است
    const fullPath = store.writeText("/root-file.txt", "ok");
    expect(fullPath).toBe(path.join(store.baseDir, "root-file.txt"));
  });
});
