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
      apiKey: "ir-aUmSaPADmX7zYUAtywJhZLTKSqRQjgQ4ROssWI9WmnPgPURy",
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
      Authorization:
        "Bearer ir-aUmSaPADmX7zYUAtywJhZLTKSqRQjgQ4ROssWI9WmnPgPURy",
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
      apiKey: "ir-aUmSaPADmX7zYUAtywJhZLTKSqRQjgQ4ROssWI9WmnPgPURy",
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
      apiKey: "ir-aUmSaPADmX7zYUAtywJhZLTKSqRQjgQ4ROssWI9WmnPgPURy",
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
      apiKey: "ir-aUmSaPADmX7zYUAtywJhZLTKSqRQjgQ4ROssWI9WmnPgPURy",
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
      apiKey: "ir-aUmSaPADmX7zYUAtywJhZLTKSqRQjgQ4ROssWI9WmnPgPURy",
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
      apiKey: "ir-aUmSaPADmX7zYUAtywJhZLTKSqRQjgQ4ROssWI9WmnPgPURy",
    });

    await expect(
      provider.chat([{ role: "user", content: "ping" }]),
    ).rejects.toThrow("ECONNRESET");
  });
});
