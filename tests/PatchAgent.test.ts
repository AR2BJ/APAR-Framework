import { LLMMessage, LLMProvider, LLMResponse } from "../src/llm/LLMProvider";
import { PatchAgent, PatchFeedbackInput } from "../src/components/PatchAgent";

import { BCRecord } from "../src/components/RecordValidator";
import { CodeLocation } from "../src/components/SymbolTracker";
import { MockLLMProvider } from "../src/llm/MockLLMProvider";

class ScriptedLLMProvider implements LLMProvider {
  public callCount = 0;
  public lastPrompt = "";
  public lastMessages: LLMMessage[] = [];

  constructor(private readonly responses: string[]) {}

  async chat(messages: LLMMessage[]): Promise<LLMResponse> {
    this.lastMessages = messages;
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    this.lastPrompt = lastUser?.content ?? "";

    const content =
      this.responses[this.callCount] ??
      this.responses[this.responses.length - 1] ??
      "";
    this.callCount++;

    return {
      content,
      usage: { prompt_tokens: 20, completion_tokens: 30, total_tokens: 50 },
    };
  }
}

describe("PatchAgent", () => {
  const sampleBcRecords: BCRecord[] = [
    {
      id: "BC-1",
      type: "PROPERTY_RENAMED",
      old: "user_name",
      new: "username",
      schema: "User",
      endpoint: "/users/{id}",
      source_path: "/components/schemas/User",
    },
  ];

  const sampleLocations = new Map<string, CodeLocation[]>([
    [
      "BC-1",
      [
        {
          file: "src/api.ts",
          line: 6,
          column: 15,
          text: "user_name",
          context: "return user.user_name;",
        },
      ],
    ],
  ]);

  it("should generate patch using mock LLM", async () => {
    const mockLLM = new MockLLMProvider();
    const agent = new PatchAgent(mockLLM);

    const result = await agent.generatePatch(sampleBcRecords, sampleLocations);

    expect(result.patch).toContain("user.username");
    expect(result.explanation).toBeTruthy();
    expect(mockLLM.callCount).toBe(1);
  });

  it("should extract JSON object from markdown code fences and include system message", async () => {
    const llm = new ScriptedLLMProvider([
      `\`\`\`json\n{
        "patch": "--- a/src/api.ts\\n+++ b/src/api.ts\\n@@ -1,1 +1,1 @@\\n-return user.user_name;\\n+return user.username;",
        "explanation": "Renamed user_name to username"
      }\n\`\`\``,
    ]);
    const agent = new PatchAgent(llm);

    const result = await agent.generatePatch(sampleBcRecords, sampleLocations);

    expect(result.patch).toContain("user.username");
    expect(result.explanation).toBe("Renamed user_name to username");
    expect(result.usage?.total_tokens).toBe(50);
    expect(llm.lastMessages.some((m) => m.role === "system")).toBe(true);
  });

  it("should include guard violations, interpreted feedback, and raw errors in prompt", async () => {
    const llm = new ScriptedLLMProvider([
      JSON.stringify({
        patch:
          "--- a/src/api.ts\n+++ b/src/api.ts\n-user.user_name\n+user.username",
        explanation: "Fixed after feedback",
      }),
    ]);
    const agent = new PatchAgent(llm);

    const feedback: PatchFeedbackInput = {
      guardViolations: ["Forbidden as any detected"],
      interpreted: {
        summary: "Property mismatch on UserDTO",
        groups: [
          {
            bc_id: "BC-1",
            error_codes: ["TS2551"],
            files: ["src/api.ts"],
            suggested_fix: "Use username instead",
          },
        ],
      },
      rawErrorSummary:
        "src/api.ts:6 [TS2551] Property user_name does not exist",
    };

    await agent.generatePatch(sampleBcRecords, sampleLocations, feedback);

    expect(llm.lastPrompt).toContain("Forbidden as any detected");
    expect(llm.lastPrompt).toContain("Property mismatch on UserDTO");
    expect(llm.lastPrompt).toContain("Use username instead");
    expect(llm.lastPrompt).toContain("Raw compiler feedback:");
  });

  it("should respect maxLocationsPerRecord when building context", async () => {
    const llm = new ScriptedLLMProvider([
      JSON.stringify({
        patch: "--- a/src/api.ts\n+++ b/src/api.ts\n-a\n+b",
        explanation: "Bounded context",
      }),
    ]);
    const agent = new PatchAgent(llm, { maxLocationsPerRecord: 1 });

    const manyLocations = new Map<string, CodeLocation[]>([
      [
        "BC-1",
        [
          {
            file: "src/first.ts",
            line: 1,
            column: 1,
            text: "user_name",
            context: "const x = a.user_name;",
          },
          {
            file: "src/second.ts",
            line: 2,
            column: 1,
            text: "user_name",
            context: "const y = b.user_name;",
          },
        ],
      ],
    ]);

    await agent.generatePatch(sampleBcRecords, manyLocations);

    expect(llm.lastPrompt).toContain("src/first.ts:1");
    expect(llm.lastPrompt).not.toContain("src/second.ts:2");
  });

  it("should handle empty affectedLocations without throwing", async () => {
    const llm = new ScriptedLLMProvider([
      JSON.stringify({
        patch: "--- a/src/api.ts\n+++ b/src/api.ts\n-a\n+b",
        explanation: "No locations provided",
      }),
    ]);
    const agent = new PatchAgent(llm);

    const result = await agent.generatePatch(sampleBcRecords, new Map());

    expect(result.patch).toContain("+b");
    expect(result.explanation).toBe("No locations provided");
  });

  it("should retry on invalid or empty patch and accumulate usage", async () => {
    const llm = new ScriptedLLMProvider([
      JSON.stringify({ patch: "", explanation: "empty" }),
      JSON.stringify({
        patch:
          "--- a/src/api.ts\n+++ b/src/api.ts\n-user.user_name\n+user.username",
        explanation: "Recovered",
      }),
    ]);
    const agent = new PatchAgent(llm, { maxRetries: 1 });

    const result = await agent.generatePatch(sampleBcRecords, sampleLocations);

    expect(result.patch).toContain("user.username");
    expect(result.usage?.total_tokens).toBe(100);
    expect(llm.callCount).toBe(2);
  });

  it("should throw after exhausting maxRetries on invalid JSON", async () => {
    const llm = new ScriptedLLMProvider(["not-json", "still-not-json"]);
    const agent = new PatchAgent(llm, { maxRetries: 1 });

    await expect(
      agent.generatePatch(sampleBcRecords, sampleLocations),
    ).rejects.toThrow(/Invalid LLM response/);
    expect(llm.callCount).toBe(2);
  });
});
