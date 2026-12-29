import * as fs from "fs";
import * as path from "path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEvent {
  ts: string;
  level: LogLevel;
  runId: string;
  scenarioId: string;
  stage: string;
  iteration?: number;
  message: string;
  data?: Record<string, unknown>;
}

export interface LoggerOptions {
  runId: string;
  scenarioId: string;
  eventsFilePath?: string;
  minLevel?: LogLevel;
  echoToConsole?: boolean;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export class Logger {
  public readonly runId: string;
  public readonly scenarioId: string;
  public readonly eventsFilePath?: string;
  private readonly minRank: number;
  private readonly echoToConsole: boolean;

  constructor(options: LoggerOptions) {
    this.runId = options.runId;
    this.scenarioId = options.scenarioId;
    this.eventsFilePath = options.eventsFilePath;
    this.minRank = LEVEL_RANK[options.minLevel ?? "info"];
    this.echoToConsole = options.echoToConsole ?? true;
  }

  public debug(
    stage: string,
    message: string,
    iteration?: number,
    data?: Record<string, unknown>,
  ): void {
    this.log("debug", stage, message, iteration, data);
  }

  public info(
    stage: string,
    message: string,
    iteration?: number,
    data?: Record<string, unknown>,
  ): void {
    this.log("info", stage, message, iteration, data);
  }

  public warn(
    stage: string,
    message: string,
    iteration?: number,
    data?: Record<string, unknown>,
  ): void {
    this.log("warn", stage, message, iteration, data);
  }

  public error(
    stage: string,
    message: string,
    iteration?: number,
    data?: Record<string, unknown>,
  ): void {
    this.log("error", stage, message, iteration, data);
  }

  public log(
    level: LogLevel,
    stage: string,
    message: string,
    iteration?: number,
    data?: Record<string, unknown>,
  ): LogEvent {
    const event: LogEvent = {
      ts: new Date().toISOString(),
      level,
      runId: this.runId,
      scenarioId: this.scenarioId,
      stage,
      iteration,
      message,
      data,
    };

    if (LEVEL_RANK[level] >= this.minRank && this.echoToConsole) {
      const iterPart = iteration !== undefined ? `[iter=${iteration}]` : "";
      const prefix = `[run=${this.runId}][${this.scenarioId}][${stage}]${iterPart}`;
      if (level === "error") {
        console.error(`${prefix} ${message}`);
      } else if (level === "warn") {
        console.warn(`${prefix} ${message}`);
      } else {
        console.log(`${prefix} ${message}`);
      }
    }

    if (this.eventsFilePath) {
      try {
        fs.mkdirSync(path.dirname(this.eventsFilePath), { recursive: true });
        fs.appendFileSync(
          this.eventsFilePath,
          `${JSON.stringify(event)}\n`,
          "utf8",
        );
      } catch {
        // خطای ثبت لاگ نباید اجرای پایپلاین را متوقف کند
      }
    }

    return event;
  }
}
