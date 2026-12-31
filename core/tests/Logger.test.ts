import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { Logger, type LogEvent } from "../src/kernel/Logger";

describe("Logger", () => {
  let tempRoot: string;
  let eventsFile: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "logger-test-"));
    eventsFile = path.join(tempRoot, "nested", "events.jsonl");
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("should expose runId and scenarioId from options", () => {
    const logger = new Logger({
      runId: "run-1",
      scenarioId: "scenario-1",
      eventsFilePath: eventsFile,
      echoToConsole: false,
    });

    expect(logger.runId).toBe("run-1");
    expect(logger.scenarioId).toBe("scenario-1");
    expect(logger.eventsFilePath).toBe(eventsFile);
  });

  it("should echo info to console.log and append event to file", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    const logger = new Logger({
      runId: "run-1",
      scenarioId: "scenario-1",
      eventsFilePath: eventsFile,
    });

    const event = logger.info("patch", "generated patch", 2, { tokens: 25 });

    expect(event).toMatchObject({
      level: "info",
      runId: "run-1",
      scenarioId: "scenario-1",
      stage: "patch",
      iteration: 2,
      message: "generated patch",
      data: { tokens: 25 },
    });
    expect(typeof event.ts).toBe("string");
    expect(() => new Date(event.ts).toISOString()).not.toThrow();

    // console.log با prefix درست صدا زده شد
    expect(logSpy).toHaveBeenCalledTimes(1);
    const consoleLine = logSpy.mock.calls[0][0];
    expect(consoleLine).toContain("[run=run-1]");
    expect(consoleLine).toContain("[scenario-1]");
    expect(consoleLine).toContain("[patch]");
    expect(consoleLine).toContain("[iter=2]");
    expect(consoleLine).toContain("generated patch");

    // فایل events با JSON line نوشته شد
    expect(fs.existsSync(eventsFile)).toBe(true);
    const lines = fs
      .readFileSync(eventsFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LogEvent);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "info",
      stage: "patch",
      iteration: 2,
      message: "generated patch",
      data: { tokens: 25 },
    });
  });

  it("should echo warn/error to console.warn/console.error respectively", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const logger = new Logger({
      runId: "r",
      scenarioId: "s",
      echoToConsole: true,
    });

    logger.warn("stage", "warn-msg");
    logger.error("stage", "err-msg");

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).not.toHaveBeenCalled();

    expect(warnSpy.mock.calls[0][0]).toContain("warn-msg");
    expect(errorSpy.mock.calls[0][0]).toContain("err-msg");
  });

  it("should respect minLevel for console echo", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const logger = new Logger({
      runId: "r",
      scenarioId: "s",
      minLevel: "warn",
      echoToConsole: true,
    });

    logger.debug("stage", "dbg");
    logger.info("stage", "inf");
    logger.warn("stage", "wrn");
    logger.error("stage", "err");

    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("should not echo to console when echoToConsole is false", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const logger = new Logger({
      runId: "r",
      scenarioId: "s",
      echoToConsole: false,
    });

    logger.debug("stage", "dbg");
    logger.info("stage", "inf");
    logger.warn("stage", "wrn");
    logger.error("stage", "err");

    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("should not include iteration part in console prefix when iteration is undefined", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    const logger = new Logger({
      runId: "r",
      scenarioId: "s",
      echoToConsole: true,
    });

    logger.info("stage", "msg");

    expect(logSpy.mock.calls[0][0]).not.toContain("[iter=");
  });

  it("should append multiple events as separate JSONL lines", () => {
    const logger = new Logger({
      runId: "r",
      scenarioId: "s",
      eventsFilePath: eventsFile,
      echoToConsole: false,
    });

    logger.info("a", "first", 1);
    logger.warn("b", "second", 2);
    logger.error("c", "third", 3);

    const lines = fs
      .readFileSync(eventsFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LogEvent);

    expect(lines).toHaveLength(3);
    expect(lines.map((l) => l.level)).toEqual(["info", "warn", "error"]);
    expect(lines.map((l) => l.message)).toEqual(["first", "second", "third"]);
  });

  it("should not throw when eventsFilePath is not writable", () => {
    // مسیر داخل یک فایل که به‌عنوان دایرکتوری استفاده می‌شود
    const notADir = path.join(tempRoot, "file.txt");
    fs.writeFileSync(notADir, "x", "utf8");
    const badPath = path.join(notADir, "events.jsonl");

    const logger = new Logger({
      runId: "r",
      scenarioId: "s",
      eventsFilePath: badPath,
      echoToConsole: false,
    });

    expect(() => logger.info("stage", "msg")).not.toThrow();
  });

  it("should work without eventsFilePath (only console)", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    const logger = new Logger({
      runId: "r",
      scenarioId: "s",
    });

    expect(() => logger.info("stage", "msg")).not.toThrow();
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("should support direct log() calls with arbitrary level", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    const logger = new Logger({
      runId: "r",
      scenarioId: "s",
      echoToConsole: true,
    });

    const ev = logger.log("debug", "stage", "raw-debug", 0, { k: "v" });

    expect(ev.level).toBe("debug");
    expect(ev.data).toEqual({ k: "v" });
    // debug زیر minLevel پیش‌فرض info است => console.log صدا زده نمی‌شود
    expect(logSpy).not.toHaveBeenCalled();
  });
});
