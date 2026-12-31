import type {
  LLMMessage,
  LLMProvider,
  LLMRequestOptions,
  LLMResponse,
  LLMRole,
  LLMUsage,
} from "../src/llm/LLMProvider";

describe("LLMProvider contract", () => {
  describe("LLMRole", () => {
    it("should accept all three valid roles", () => {
      const roles: LLMRole[] = ["system", "user", "assistant"];
      expect(roles).toHaveLength(3);
    });

    it("should reject invalid roles at compile time", () => {
      // @ts-expect-error - "tool" is not a valid LLMRole
      const role: LLMRole = "tool";
      expect(role).toBe("tool");
    });
  });

  describe("LLMMessage", () => {
    it("should accept a valid message", () => {
      const msg: LLMMessage = { role: "user", content: "hello" };
      expect(msg).toEqual({ role: "user", content: "hello" });
    });

    it("should reject missing content at compile time", () => {
      // @ts-expect-error - content is required
      const msg: LLMMessage = { role: "user" };
      expect(msg).toBeDefined();
    });
  });

  describe("LLMUsage", () => {
    it("should accept a valid usage object", () => {
      const usage: LLMUsage = {
        prompt_tokens: 10,
        completion_tokens: 20,
        total_tokens: 30,
      };
      expect(usage.total_tokens).toBe(
        usage.prompt_tokens + usage.completion_tokens,
      );
    });

    it("should reject missing token fields at compile time", () => {
      // @ts-expect-error - all three token fields are required
      const usage: LLMUsage = { prompt_tokens: 10 };
      expect(usage).toBeDefined();
    });
  });

  describe("LLMRequestOptions", () => {
    it("should accept all optional fields", () => {
      const opts: LLMRequestOptions = {
        model: "gpt-4",
        temperature: 0.7,
        maxTokens: 1000,
        agentName: "PatchAgent",
        iteration: 2,
      };
      expect(opts.model).toBe("gpt-4");
      expect(opts.iteration).toBe(2);
    });

    it("should accept an empty options object", () => {
      const opts: LLMRequestOptions = {};
      expect(opts).toEqual({});
    });

    it("should reject unknown fields at compile time", () => {
      // @ts-expect-error - unknownField is not part of LLMRequestOptions
      const opts: LLMRequestOptions = { unknownField: true };
      expect(opts).toBeDefined();
    });
  });

  describe("LLMResponse", () => {
    it("should accept a minimal response", () => {
      const res: LLMResponse = { content: "ok" };
      expect(res.content).toBe("ok");
    });

    it("should accept a full response", () => {
      const res: LLMResponse = {
        content: "ok",
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        model: "gpt-4",
        latencyMs: 100,
      };
      expect(res.content).toBe("ok");
      expect(res.usage?.total_tokens).toBe(2);
      expect(res.model).toBe("gpt-4");
      expect(res.latencyMs).toBe(100);
    });
  });

  describe("LLMProvider", () => {
    it("should be implementable with a minimal chat method", async () => {
      const provider: LLMProvider = {
        async chat(messages) {
          return { content: `echo:${messages.length}` };
        },
      };

      const res = await provider.chat([
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ]);
      expect(res.content).toBe("echo:2");
    });

    it("should pass options through to the implementation", async () => {
      const seen: Array<LLMRequestOptions | undefined> = [];
      const provider: LLMProvider = {
        async chat(_messages, options) {
          seen.push(options);
          return { content: "ok", model: options?.model };
        },
      };

      const res = await provider.chat([{ role: "user", content: "hi" }], {
        model: "test-model",
        iteration: 3,
      });

      expect(seen).toHaveLength(1);
      expect(seen[0]?.model).toBe("test-model");
      expect(seen[0]?.iteration).toBe(3);
      expect(res.model).toBe("test-model");
    });

    it("should support async return type", async () => {
      const provider: LLMProvider = {
        chat(_messages) {
          return Promise.resolve({ content: "async-ok" });
        },
      };

      const res = await provider.chat([{ role: "user", content: "hi" }]);
      expect(res.content).toBe("async-ok");
    });
  });
});
