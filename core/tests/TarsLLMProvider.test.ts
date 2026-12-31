import "dotenv/config";

import * as http from "http";
import * as https from "https";
import { EventEmitter } from "events";

import { TarsLLMProvider } from "../src/llm/TarsLLMProvider";

class FakeRequest extends EventEmitter {
  public written: string[] = [];
  public destroyed = false;
  public timeoutMs?: number;
  public timeoutCallback?: () => void;

  constructor(
    public readonly options: Record<string, unknown>,
    private readonly onResponse: (res: FakeResponse) => void,
    private readonly responseFactory: () => FakeResponse,
  ) {
    super();
  }

  write(chunk: string): void {
    this.written.push(chunk);
  }

  end(): void {
    const res = this.responseFactory();
    this.onResponse(res);
  }

  setTimeout(ms: number, cb: () => void): void {
    this.timeoutMs = ms;
    this.timeoutCallback = cb;
  }

  destroy(err?: Error): void {
    this.destroyed = true;
    if (err) this.emit("error", err);
  }
}

class FakeResponse extends EventEmitter {
  public statusCode: number;
  private listeners: Record<string, Array<(...args: unknown[]) => void>> = {};

  constructor(
    statusCode: number,
    private readonly body: string,
    private readonly isJson = true,
  ) {
    super();
    this.statusCode = statusCode;
  }

  setEncoding(): void {
    // noop
  }

  override on(event: string, listener: (...args: unknown[]) => void): this {
    this.listeners[event] = this.listeners[event] ?? [];
    this.listeners[event].push(listener);
    return this;
  }

  emit(event: string, ...args: unknown[]): boolean {
    const list = this.listeners[event] ?? [];
    for (const l of list) l(...args);
    return true;
  }
}

describe("TarsLLMProvider (unit, mocked transport)", () => {
  let capturedRequest: FakeRequest | undefined;
  let responseToSend: { statusCode: number; body: string } | undefined;
  let requestSpy: jest.SpyInstance;

  beforeEach(() => {
    capturedRequest = undefined;
    responseToSend = undefined;

    const fakeRequest = (
      options: Record<string, unknown>,
      onResponse: (res: FakeResponse) => void,
    ) => {
      const req = new FakeRequest(options, onResponse, () => {
        const { statusCode, body } = responseToSend ?? {
          statusCode: 200,
          body: JSON.stringify({
            choices: [{ message: { content: "ok" } }],
          }),
        };
        const res = new FakeResponse(statusCode, body);
        // emit data + end asynchronously
        process.nextTick(() => {
          res.emit("data", body);
          res.emit("end");
        });
        return res;
      });
      capturedRequest = req;
      return req as unknown as http.ClientRequest;
    };

    requestSpy = jest
      .spyOn(https, "request")
      .mockImplementation(fakeRequest as unknown as typeof https.request);
    jest
      .spyOn(http, "request")
      .mockImplementation(fakeRequest as unknown as typeof http.request);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("should send correct request payload and headers", async () => {
    responseToSend = {
      statusCode: 200,
      body: JSON.stringify({
        choices: [{ message: { content: "test ok" } }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        model: "tars-real-model",
      }),
    };

    const provider = new TarsLLMProvider({
      apiKey: "tars-key",
      baseUrl: "https://tars.chat/api/v1/",
      model: "tars-model",
      maxTokens: 50,
      temperature: 0.2,
      extraHeaders: { "X-Custom": "yes" },
    });

    const res = await provider.chat([{ role: "user", content: "hello" }]);

    expect(res.content).toBe("test ok");
    expect(res.model).toBe("tars-real-model");
    expect(res.usage).toEqual({
      prompt_tokens: 5,
      completion_tokens: 3,
      total_tokens: 8,
    });
    expect(typeof res.latencyMs).toBe("number");

    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(capturedRequest?.options).toMatchObject({
      hostname: "tars.chat",
      port: 443,
      path: "/api/v1/chat/completions",
      method: "POST",
    });

    const headers = capturedRequest?.options.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["Authorization"]).toBe("Bearer tars-key");
    expect(headers["X-Custom"]).toBe("yes");

    const body = JSON.parse(capturedRequest?.written.join("") ?? "{}");
    expect(body).toEqual({
      model: "tars-model",
      messages: [{ role: "user", content: "hello" }],
      max_tokens: 50,
      temperature: 0.2,
    });
  });

  it("should normalize baseUrl by stripping trailing slashes", async () => {
    responseToSend = {
      statusCode: 200,
      body: JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
    };

    const provider = new TarsLLMProvider({
      apiKey: "k",
      baseUrl: "https://tars.chat/api/v1///",
      model: "m",
    });

    await provider.chat([{ role: "user", content: "hi" }]);

    expect(capturedRequest?.options.path).toBe("/api/v1/chat/completions");
  });

  it("should allow per-request overrides of model, maxTokens, and temperature", async () => {
    responseToSend = {
      statusCode: 200,
      body: JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
    };

    const provider = new TarsLLMProvider({
      apiKey: "k",
      baseUrl: "https://tars.chat/api/v1",
      model: "default-model",
      maxTokens: 100,
      temperature: 0,
    });

    await provider.chat([{ role: "user", content: "hi" }], {
      model: "override-model",
      maxTokens: 500,
      temperature: 0.9,
    });

    const body = JSON.parse(capturedRequest?.written.join("") ?? "{}");
    expect(body.model).toBe("override-model");
    expect(body.max_tokens).toBe(500);
    expect(body.temperature).toBe(0.9);
  });

  it("should use response model when provided, otherwise fall back to effective model", async () => {
    responseToSend = {
      statusCode: 200,
      body: JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
    };

    const provider = new TarsLLMProvider({
      apiKey: "k",
      baseUrl: "https://tars.chat/api/v1",
      model: "requested-model",
    });

    const res = await provider.chat([{ role: "user", content: "hi" }]);
    expect(res.model).toBe("requested-model");
  });

  it("should reject on non-2xx HTTP status", async () => {
    responseToSend = {
      statusCode: 401,
      body: JSON.stringify({ error: { message: "invalid api key" } }),
    };

    const provider = new TarsLLMProvider({
      apiKey: "bad",
      baseUrl: "https://tars.chat/api/v1",
      model: "m",
    });

    await expect(
      provider.chat([{ role: "user", content: "hi" }]),
    ).rejects.toThrow(/TarsLLMProvider HTTP 401/);
  });

  it("should reject on API-level error even with 200 status", async () => {
    responseToSend = {
      statusCode: 200,
      body: JSON.stringify({ error: { message: "quota exceeded" } }),
    };

    const provider = new TarsLLMProvider({
      apiKey: "k",
      baseUrl: "https://tars.chat/api/v1",
      model: "m",
    });

    await expect(
      provider.chat([{ role: "user", content: "hi" }]),
    ).rejects.toThrow(/TarsLLMProvider API error/);
  });

  it("should reject with clear message on non-JSON response", async () => {
    responseToSend = {
      statusCode: 200,
      body: "<html>gateway error</html>",
    };

    const provider = new TarsLLMProvider({
      apiKey: "k",
      baseUrl: "https://tars.chat/api/v1",
      model: "m",
    });

    await expect(
      provider.chat([{ role: "user", content: "hi" }]),
    ).rejects.toThrow(/non-JSON response/);
  });

  it("should return empty content when choices are missing", async () => {
    responseToSend = {
      statusCode: 200,
      body: JSON.stringify({}),
    };

    const provider = new TarsLLMProvider({
      apiKey: "k",
      baseUrl: "https://tars.chat/api/v1",
      model: "m",
    });

    const res = await provider.chat([{ role: "user", content: "hi" }]);
    expect(res.content).toBe("");
    expect(res.usage).toBeUndefined();
  });

  it("should configure timeout on the request", async () => {
    responseToSend = {
      statusCode: 200,
      body: JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
    };

    const provider = new TarsLLMProvider({
      apiKey: "k",
      baseUrl: "https://tars.chat/api/v1",
      model: "m",
      timeoutMs: 1234,
    });

    await provider.chat([{ role: "user", content: "hi" }]);
    expect(capturedRequest?.timeoutMs).toBe(1234);
  });

  it("should reject with timeout error when request times out", async () => {
    // request هرگز response نمی‌ده؛ setTimeout رو دستی trigger می‌کنیم
    const fakeRequest = (
      options: Record<string, unknown>,
      _onResponse: (res: FakeResponse) => void,
    ) => {
      const req = new FakeRequest(
        options,
        () => {},
        () => new FakeResponse(200, "{}"),
      );
      capturedRequest = req;
      // بلافاصله timeout رو trigger کن
      process.nextTick(() => {
        req.timeoutCallback?.();
      });
      return req as unknown as http.ClientRequest;
    };

    jest
      .spyOn(https, "request")
      .mockImplementation(fakeRequest as unknown as typeof https.request);

    const provider = new TarsLLMProvider({
      apiKey: "k",
      baseUrl: "https://tars.chat/api/v1",
      model: "m",
      timeoutMs: 50,
    });

    await expect(
      provider.chat([{ role: "user", content: "hi" }]),
    ).rejects.toThrow(/timed out after 50ms/);
  });

  it("should use http transport for http:// baseUrl", async () => {
    responseToSend = {
      statusCode: 200,
      body: JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
    };

    const provider = new TarsLLMProvider({
      apiKey: "k",
      baseUrl: "http://localhost:8080/api/v1",
      model: "m",
    });

    await provider.chat([{ role: "user", content: "hi" }]);

    expect(capturedRequest?.options).toMatchObject({
      hostname: "localhost",
      port: 8080,
      path: "/api/v1/chat/completions",
    });
  });
});

// Live integration test: فقط وقتی env واقعی ست شده باشه اجرا می‌شه
const liveApiKey = process.env.TARS_API_KEY;
const liveBaseUrl = process.env.TARS_BASE_URL;
const liveModel = process.env.TARS_MODEL ?? process.env.TARS_DEFAULT_MODEL;
const shouldRunLive = Boolean(liveApiKey && liveBaseUrl && liveModel);

(shouldRunLive ? describe : describe.skip)(
  "TarsLLMProvider (live integration)",
  () => {
    it("should call tars.chat API and return a response", async () => {
      const provider = new TarsLLMProvider({
        apiKey: liveApiKey!,
        baseUrl: liveBaseUrl!,
        model: liveModel!,
        maxTokens: 50,
        temperature: 0.0,
      });

      const response = await provider.chat([
        { role: "user", content: "فقط بگو: test ok" },
      ]);

      expect(response.content).toBeTruthy();
      expect(response.content.toLowerCase()).toContain("test ok");
    }, 60_000);
  },
);
