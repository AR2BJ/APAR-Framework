import { LLMMessage } from "../src/llm/LLMProvider";
import { MockLLMProvider } from "../src/llm/MockLLMProvider";

describe("MockLLMProvider", () => {
  it("should classify breaking changes and return token usage", async () => {
    const provider = new MockLLMProvider();
    const messages: LLMMessage[] = [
      {
        role: "system",
        content: "You are an expert at analyzing OpenAPI breaking changes.",
      },
      {
        role: "user",
        content:
          'Raw changes:\n1. [deleted] /components/schemas/User\n{"old": "user_name", "new": "username"}',
      },
    ];

    const res = await provider.chat(messages);
    const parsed = JSON.parse(res.content);

    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0]).toMatchObject({
      id: "BC-1",
      type: "PROPERTY_RENAMED",
      old: "user_name",
      new: "username",
    });
    expect(res.usage?.total_tokens).toBe(300);
    expect(provider.callCount).toBe(1);
  });

  it("should interpret TypeScript errors into structured groups", async () => {
    const provider = new MockLLMProvider();
    const res = await provider.chat([
      {
        role: "user",
        content:
          "Group these errors by their root cause\nTypeScript Errors:\nsrc/api.ts:5 TS2551 Property 'user_name' does not exist on type UserDTO. Did you mean 'username'?",
      },
    ]);

    const parsed = JSON.parse(res.content);
    expect(parsed.groups).toHaveLength(1);
    expect(parsed.groups[0].bc_id).toBe("BC-1");
    expect(parsed.groups[0].error_codes).toContain("TS2551");
    expect(parsed.groups[0].files).toContain("src/api.ts");
    expect(parsed.summary).toContain("user_name");
    expect(parsed.summary).toContain("username");
    expect(res.usage?.total_tokens).toBe(420);
  });

  it("should return a unified diff patch even when username is not in the last message", async () => {
    const provider = new MockLLMProvider();
    const res = await provider.chat([
      { role: "system", content: "Generate a patch for BC-1" },
      { role: "user", content: "Fix error TS2551 on user_name" },
    ]);

    const parsed = JSON.parse(res.content);
    expect(parsed.patch).toContain("--- a/src/api.ts");
    expect(parsed.patch).toContain("-  return user.user_name;");
    expect(parsed.patch).toContain("+  return user.username;");
    expect(res.usage?.total_tokens).toBe(150);
  });

  it("should support custom defaultPatch and increment callCount across calls", async () => {
    const customPatch = "--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b";
    const provider = new MockLLMProvider({ defaultPatch: customPatch });

    const r1 = await provider.chat([
      { role: "user", content: "BC-1 user_name" },
    ]);
    const r2 = await provider.chat([
      { role: "user", content: "something else" },
    ]);

    expect(JSON.parse(r1.content).patch).toBe(customPatch);
    expect(JSON.parse(r2.content).patch).toBe("");
    expect(provider.callCount).toBe(2);
  });

  it("should build a generic patch when prompt contains file and rename info", async () => {
    const provider = new MockLLMProvider();
    const res = await provider.chat([
      {
        role: "user",
        content:
          'Generate a patch for BC-1. File src/api.ts. {"old": "user_name", "new": "username"}',
      },
    ]);

    const parsed = JSON.parse(res.content);
    expect(parsed.patch).toContain("--- a/src/api.ts");
    expect(parsed.patch).toContain("+++ b/src/api.ts");
    expect(parsed.patch).toContain("-  user_name");
    expect(parsed.patch).toContain("+  username");
  });

  it("should fall back to defaultPatch when no file or rename is found", async () => {
    const provider = new MockLLMProvider();
    const res = await provider.chat([
      { role: "user", content: "Generate a patch, no context here" },
    ]);

    const parsed = JSON.parse(res.content);
    expect(parsed.patch).toContain("--- a/src/api.ts");
    expect(parsed.patch).toContain("-  return user.user_name;");
    expect(parsed.patch).toContain("+  return user.username;");
  });

  it("should return structured fallback for unknown requests", async () => {
    const provider = new MockLLMProvider();
    const res = await provider.chat([
      { role: "user", content: "hello, do something unrelated" },
    ]);

    const parsed = JSON.parse(res.content);
    expect(parsed).toEqual({
      patch: "",
      explanation: "Unknown mock request",
    });
    expect(res.usage?.total_tokens).toBe(60);
  });

  it("should ignore generated-types, test and spec files when extracting files", async () => {
    const provider = new MockLLMProvider();
    const res = await provider.chat([
      {
        role: "user",
        content:
          'Generate a patch. Files: src/generated-types.ts, src/api.test.ts, src/api.spec.ts, src/api.ts. {"old": "user_name", "new": "username"}',
      },
    ]);

    const parsed = JSON.parse(res.content);
    expect(parsed.patch).toContain("--- a/src/api.ts");
    expect(parsed.patch).not.toContain("generated-types");
    expect(parsed.patch).not.toContain("api.test");
    expect(parsed.patch).not.toContain("api.spec");
  });

  it("should use provided model option and report latency", async () => {
    const provider = new MockLLMProvider();
    const res = await provider.chat(
      [{ role: "user", content: "Generate a patch" }],
      { model: "custom-model" },
    );

    expect(res.model).toBe("custom-model");
    expect(typeof res.latencyMs).toBe("number");
    expect(res.latencyMs).toBeGreaterThanOrEqual(0);
  });
});
