import { LLMMessage, LLMProvider, LLMResponse } from "../src/llm/LLMProvider";

import { BCRecord } from "../src/components/RecordValidator";
import { ErrorInterpreter } from "../src/components/ErrorInterpreter";
import { MockLLMProvider } from "../src/llm/MockLLMProvider";
import { TscError } from "../src/components/TypeValidator";

class ScriptedLLMProvider implements LLMProvider {
  public callCount = 0;
  public lastPrompt = "";

  constructor(private readonly responses: string[]) {}

  async chat(messages: LLMMessage[]): Promise<LLMResponse> {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    this.lastPrompt = lastUser?.content ?? "";

    const content =
      this.responses[this.callCount] ??
      this.responses[this.responses.length - 1] ??
      "";
    this.callCount++;

    return {
      content,
      usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 },
    };
  }
}

describe("ErrorInterpreter", () => {
  const sampleErrors: TscError[] = [
    {
      error_code: "TS2551",
      file_path: "src/api.ts",
      line: 6,
      character: 15,
      message_text: "Property 'user_name' does not exist on type UserDTO",
    },
  ];

  const sampleBcRecords: BCRecord[] = [
    {
      id: "BC-1",
      type: "PROPERTY_RENAMED",
      breaking: true,
      old: "user_name",
      new: "username",
      schema: "User",
      endpoint: null,
      source_path: "/components/schemas/User",
    },
  ];

  it("should group tsc errors by root cause using LLM", async () => {
    const mockLLM = new MockLLMProvider();
    const interpreter = new ErrorInterpreter(mockLLM);

    const feedback = await interpreter.interpret(sampleErrors, sampleBcRecords);

    expect(feedback.summary).toBeTruthy();
    expect(feedback.groups.length).toBeGreaterThan(0);
    expect(feedback.groups[0].bc_id).toBe("BC-1");
    expect(feedback.groups[0].error_codes).toContain("TS2551");
    expect(mockLLM.callCount).toBe(1);
  });

  it("should return empty groups without calling LLM when there are no errors", async () => {
    const mockLLM = new MockLLMProvider();
    const interpreter = new ErrorInterpreter(mockLLM);

    const feedback = await interpreter.interpret([], sampleBcRecords);

    expect(feedback).toEqual({
      summary: "No errors to interpret.",
      groups: [],
      model: undefined,
    });
    expect(mockLLM.callCount).toBe(0);
  });

  it("should extract JSON object from markdown code fences and normalize groups", async () => {
    const llm = new ScriptedLLMProvider([
      `Analysis:\n\`\`\`json\n{
        "summary": "Renamed property mismatch",
        "groups": [
          {
            "bc_id": "BC-1",
            "error_codes": ["TS2551", 123],
            "files": ["src/api.ts", null],
            "suggested_fix": "Use username instead of user_name"
          },
          {
            "bc_id": 999,
            "error_codes": "invalid",
            "files": "invalid",
            "suggested_fix": 456
          }
        ]
      }\n\`\`\``,
    ]);
    const interpreter = new ErrorInterpreter(llm);

    const feedback = await interpreter.interpret(sampleErrors, sampleBcRecords);

    expect(feedback.summary).toBe("Renamed property mismatch");
    expect(feedback.groups).toEqual([
      {
        bc_id: "BC-1",
        error_codes: ["TS2551"],
        files: ["src/api.ts"],
        suggested_fix: "Use username instead of user_name",
      },
      {
        bc_id: null,
        error_codes: [],
        files: [],
        suggested_fix: "",
      },
    ]);
    expect(feedback.usage?.total_tokens).toBe(30);
  });

  it("should truncate errors in prompt according to maxErrorsInPrompt", async () => {
    const llm = new ScriptedLLMProvider([
      JSON.stringify({
        summary: "Truncated batch",
        groups: [],
      }),
    ]);
    const interpreter = new ErrorInterpreter(llm, { maxErrorsInPrompt: 1 });

    const manyErrors: TscError[] = [
      ...sampleErrors,
      {
        error_code: "TS2339",
        file_path: "src/other.ts",
        line: 12,
        character: 4,
        message_text: "Property 'foo' does not exist",
      },
    ];

    await interpreter.interpret(manyErrors, sampleBcRecords);

    expect(llm.lastPrompt).toContain("1 more errors omitted");
  });

  it("should retry once on invalid JSON and succeed on second attempt", async () => {
    const llm = new ScriptedLLMProvider([
      "not valid json",
      JSON.stringify({
        summary: "Recovered after retry",
        groups: [
          {
            bc_id: "BC-1",
            error_codes: ["TS2551"],
            files: ["src/api.ts"],
            suggested_fix: "Replace user_name with username",
          },
        ],
      }),
    ]);
    const interpreter = new ErrorInterpreter(llm, { maxRetries: 1 });

    const feedback = await interpreter.interpret(sampleErrors, sampleBcRecords);

    expect(feedback.summary).toBe("Recovered after retry");
    expect(llm.callCount).toBe(2);
  });

  it("should throw after exhausting maxRetries on invalid JSON", async () => {
    const llm = new ScriptedLLMProvider(["bad 1", "bad 2"]);
    const interpreter = new ErrorInterpreter(llm, { maxRetries: 1 });

    await expect(
      interpreter.interpret(sampleErrors, sampleBcRecords),
    ).rejects.toThrow(/Invalid LLM response/);
    expect(llm.callCount).toBe(2);
  });

  it("should aggregate token usage across retries", async () => {
    const llm = new ScriptedLLMProvider([
      "not valid json",
      JSON.stringify({ summary: "ok", groups: [] }),
    ]);
    const interpreter = new ErrorInterpreter(llm, { maxRetries: 1 });

    const feedback = await interpreter.interpret(sampleErrors, sampleBcRecords);

    expect(feedback.usage).toEqual({
      prompt_tokens: 24,
      completion_tokens: 36,
      total_tokens: 60,
    });
  });

  it("should normalize file paths (strip leading ./ and backslashes)", async () => {
    const llm = new ScriptedLLMProvider([
      JSON.stringify({
        summary: "Path normalization",
        groups: [
          {
            bc_id: "BC-1",
            error_codes: ["TS2551"],
            files: ["./src\\api.ts", "/src/api.ts", "src/api.ts"],
            suggested_fix: "fix",
          },
        ],
      }),
    ]);
    const interpreter = new ErrorInterpreter(llm);

    const feedback = await interpreter.interpret(sampleErrors, sampleBcRecords);

    expect(feedback.groups[0].files).toEqual(["src/api.ts"]);
  });

  it("should default files and error_codes to empty arrays when missing", async () => {
    const llm = new ScriptedLLMProvider([
      JSON.stringify({
        summary: "Minimal group",
        groups: [{ bc_id: "BC-1" }],
      }),
    ]);
    const interpreter = new ErrorInterpreter(llm);

    const feedback = await interpreter.interpret(sampleErrors, sampleBcRecords);

    expect(feedback.groups).toEqual([
      {
        bc_id: "BC-1",
        error_codes: [],
        files: [],
        suggested_fix: "",
      },
    ]);
  });
});
