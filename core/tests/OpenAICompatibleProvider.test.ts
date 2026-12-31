import "dotenv/config";

import { OpenAICompatibleProvider } from "../src/llm/OpenAICompatibleProvider";

describe("OpenAICompatibleProvider", () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
    delete process.env.IRANROUTER_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.FREE_LLM_MODEL;
    delete process.env.IRANROUTER_HTTP_REFERER;
    delete process.env.IRANROUTER_APP_TITLE;
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("should throw when no API key is configured", async () => {
    const provider = new OpenAICompatibleProvider();

    await expect(
      provider.chat([{ role: "user", content: "hello" }]),
    ).rejects.toThrow("Missing API key for OpenAICompatibleProvider");
  });

  it("should normalize baseUrl, send IranRouter headers, and normalize partial usage", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: '{"patch":"ok"}' } }],
          usage: { prompt_tokens: 12 },
        }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      apiKey: "test-api-key",
      baseUrl: "https://iranrouter.net/api/v1///",
      model: "google/gemma-4-26b-a4b-it:free",
      referer: "https://example.local",
      title: "APAR-Test",
    });

    const res = await provider.chat([
      { role: "system", content: "You are a patcher." },
      { role: "user", content: "Fix TS2551" },
    ]);

    expect(res.content).toBe('{"patch":"ok"}');
    expect(res.usage).toEqual({
      prompt_tokens: 12,
      completion_tokens: 0,
      total_tokens: 12,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://iranrouter.net/api/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "Content-Type": "application/json",
      Authorization: "Bearer test-api-key",
      "HTTP-Referer": "https://example.local",
      "X-Title": "APAR-Test",
    });

    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("google/gemma-4-26b-a4b-it:free");
    expect(body.temperature).toBe(0);
    expect(body.messages).toHaveLength(2);
  });

  it("should return undefined usage when API omits usage", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: null } }],
        }),
    }) as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      apiKey: "test-api-key",
    });

    const res = await provider.chat([{ role: "user", content: "ping" }]);
    expect(res.content).toBe("");
    expect(res.usage).toBeUndefined();
  });

  it("should throw formatted error on non-OK HTTP responses", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => "rate limit exceeded",
    }) as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      apiKey: "test-api-key",
    });

    await expect(
      provider.chat([{ role: "user", content: "ping" }]),
    ).rejects.toThrow("OpenAICompatibleProvider HTTP 429: rate limit exceeded");
  });

  it("should throw clear error on invalid JSON response", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => "<html>gateway error</html>",
    }) as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      apiKey: "test-api-key",
    });

    await expect(
      provider.chat([{ role: "user", content: "ping" }]),
    ).rejects.toThrow("OpenAICompatibleProvider invalid JSON response");
  });

  it("should map AbortError to a timeout error message", async () => {
    jest.useFakeTimers();

    global.fetch = jest.fn((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const abortErr = new Error("The operation was aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
        });
      });
    }) as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      apiKey: "test-api-key",
      timeoutMs: 50,
    });

    const promise = provider.chat([{ role: "user", content: "slow" }]);
    const assertion = expect(promise).rejects.toThrow(
      "OpenAICompatibleProvider request timed out after 50ms",
    );

    await jest.advanceTimersByTimeAsync(60);
    await assertion;
  });

  it("should rethrow unexpected network errors", async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(new Error("ECONNRESET")) as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      apiKey: "test-api-key",
    });

    await expect(
      provider.chat([{ role: "user", content: "ping" }]),
    ).rejects.toThrow("ECONNRESET");
  });

  it("should read config from environment variables and default baseUrl", async () => {
    process.env.OPENAI_API_KEY = "env-key";
    process.env.OPENAI_BASE_URL = "https://example.com/v1/";
    process.env.FREE_LLM_MODEL = "env-model";
    process.env.IRANROUTER_HTTP_REFERER = "https://env-referer.local";
    process.env.IRANROUTER_APP_TITLE = "EnvTitle";

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider();
    await provider.chat([{ role: "user", content: "ping" }]);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://example.com/v1/chat/completions");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer env-key",
      "HTTP-Referer": "https://env-referer.local",
      "X-Title": "EnvTitle",
    });
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("env-model");
  });

  it("should prefer IRANROUTER_API_KEY over OPENAI_API_KEY", async () => {
    process.env.IRANROUTER_API_KEY = "iran-key";
    process.env.OPENAI_API_KEY = "openai-key";

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider();
    await provider.chat([{ role: "user", content: "ping" }]);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({
      Authorization: "Bearer iran-key",
    });
  });

  it("should allow per-request model, maxTokens and temperature overrides", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      apiKey: "test-api-key",
      model: "default-model",
      maxTokens: 256,
      temperature: 0,
    });

    await provider.chat([{ role: "user", content: "ping" }], {
      model: "override-model",
      maxTokens: 512,
      temperature: 0.7,
    });

    const body = JSON.parse(
      String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body),
    );
    expect(body.model).toBe("override-model");
    expect(body.max_tokens).toBe(512);
    expect(body.temperature).toBe(0.7);
  });

  it("should use parsed response model when present", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          model: "server-model",
          choices: [{ message: { content: "ok" } }],
        }),
    }) as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      apiKey: "test-api-key",
      model: "requested-model",
    });

    const res = await provider.chat([{ role: "user", content: "ping" }]);
    expect(res.model).toBe("server-model");
  });

  it("should compute total_tokens from prompt + completion when omitted", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 7, completion_tokens: 5 },
        }),
    }) as unknown as typeof fetch;

    const provider = new OpenAICompatibleProvider({
      apiKey: "test-api-key",
    });

    const res = await provider.chat([{ role: "user", content: "ping" }]);
    expect(res.usage).toEqual({
      prompt_tokens: 7,
      completion_tokens: 5,
      total_tokens: 12,
    });
  });
});
