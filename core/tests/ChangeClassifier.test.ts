import { LLMMessage, LLMProvider, LLMResponse } from "../src/llm/LLMProvider";

import { ChangeClassifier } from "../src/components/ChangeClassifier";
import { MockLLMProvider } from "../src/llm/MockLLMProvider";
import { RawChange } from "../src/components/DiffRunner";

class ScriptedLLMProvider implements LLMProvider {
  public callCount = 0;

  constructor(private readonly responses: string[]) {}

  async chat(_messages: LLMMessage[]): Promise<LLMResponse> {
    const content =
      this.responses[this.callCount] ??
      this.responses[this.responses.length - 1] ??
      "";
    this.callCount++;
    return {
      content,
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    };
  }
}

describe("ChangeClassifier", () => {
  const sampleRawChanges: RawChange[] = [
    {
      type: "added",
      path: "/components/schemas/User/properties",
      newValue: "username",
      description: "'username' added",
    },
    {
      type: "deleted",
      path: "/components/schemas/User/properties",
      oldValue: "user_name",
      description: "'user_name' removed",
    },
  ];

  it("should classify raw changes into BC Records using MockLLMProvider", async () => {
    const mockLLM = new MockLLMProvider();
    const classifier = new ChangeClassifier(mockLLM);

    const records = await classifier.classify(sampleRawChanges);

    expect(records).toHaveLength(1);
    expect(records[0].type).toBe("PROPERTY_RENAMED");
    expect(records[0].old).toBe("user_name");
    expect(records[0].new).toBe("username");
    expect(mockLLM.callCount).toBe(1);
  });

  it("should aggregate token usage across retries in classifyWithUsage()", async () => {
    const llm = new ScriptedLLMProvider([
      "not json",
      JSON.stringify([
        {
          id: "BC-1",
          type: "PROPERTY_RENAMED",
          schema: "User",
          old: "user_name",
          new: "username",
          endpoint: "/users/{id}",
          source_path: "/components/schemas/User",
        },
      ]),
    ]);
    const classifier = new ChangeClassifier(llm, { maxRetries: 1 });

    const result = await classifier.classifyWithUsage(sampleRawChanges);

    expect(result.records).toHaveLength(1);
    expect(result.usage).toEqual({
      prompt_tokens: 20,
      completion_tokens: 20,
      total_tokens: 40,
    });
  });

  it("should return empty array without calling LLM when rawChanges is empty", async () => {
    const mockLLM = new MockLLMProvider();
    const classifier = new ChangeClassifier(mockLLM);

    const records = await classifier.classify([]);

    expect(records).toEqual([]);
    expect(mockLLM.callCount).toBe(0);
  });

  it("should extract JSON array from markdown code fences and surrounding text", async () => {
    const llm = new ScriptedLLMProvider([
      `Here is the result:\n\`\`\`json\n[
        {
          "id": "BC-1",
          "type": "PROPERTY_RENAMED",
          "schema": "User",
          "old": "user_name",
          "new": "username",
          "endpoint": "/users/{id}",
          "source_path": "/components/schemas/User"
        }
      ]\n\`\`\`\nHope this helps!`,
    ]);
    const classifier = new ChangeClassifier(llm);

    const records = await classifier.classify(sampleRawChanges);

    expect(records).toHaveLength(1);
    expect(records[0].id).toBe("BC-1");
    expect(records[0].type).toBe("PROPERTY_RENAMED");
    expect(llm.callCount).toBe(1);
  });

  it("should normalize missing or invalid fields in LLM output", async () => {
    const llm = new ScriptedLLMProvider([
      JSON.stringify([
        {
          id: "",
          type: "SOME_INVALID_TYPE",
          schema: 123,
          old: "user_name",
          endpoint: "/users/{id}",
        },
      ]),
    ]);
    const classifier = new ChangeClassifier(llm);

    const records = await classifier.classify(sampleRawChanges);

    expect(records).toHaveLength(1);
    expect(records[0]).toEqual({
      id: "BC-1",
      type: "UNKNOWN",
      breaking: false,
      schema: "Unknown",
      old: "user_name",
      new: null,
      endpoint: "/users/{id}",
      source_path: "/users/{id}",
      classifier: "llm",
    });
  });

  it("should retry once on invalid JSON and succeed on second attempt", async () => {
    const llm = new ScriptedLLMProvider([
      "not valid json at all",
      JSON.stringify([
        {
          id: "BC-1",
          type: "PROPERTY_RENAMED",
          schema: "User",
          old: "user_name",
          new: "username",
          endpoint: "/users/{id}",
          source_path: "/components/schemas/User",
        },
      ]),
    ]);
    const classifier = new ChangeClassifier(llm, { maxRetries: 1 });

    const records = await classifier.classify(sampleRawChanges);

    expect(records).toHaveLength(1);
    expect(llm.callCount).toBe(2);
  });

  it("should throw after exhausting maxRetries on invalid JSON", async () => {
    const llm = new ScriptedLLMProvider(["invalid 1", "invalid 2"]);
    const classifier = new ChangeClassifier(llm, { maxRetries: 1 });

    await expect(classifier.classify(sampleRawChanges)).rejects.toThrow(
      /Invalid LLM response/,
    );
    expect(llm.callCount).toBe(2);
  });

  it("should normalize PROPERTY_REMOVED by forcing new to null", async () => {
    const llm = new ScriptedLLMProvider([
      JSON.stringify([
        {
          id: "BC-1",
          type: "PROPERTY_REMOVED",
          schema: "User",
          old: "user_name",
          new: "should_be_removed",
          endpoint: "/users/{id}",
          source_path: "/components/schemas/User",
        },
      ]),
    ]);
    const classifier = new ChangeClassifier(llm);

    const records = await classifier.classify(sampleRawChanges);

    expect(records).toHaveLength(1);
    expect(records[0].type).toBe("PROPERTY_REMOVED");
    expect(records[0].old).toBe("user_name");
    expect(records[0].new).toBeNull();
  });

  it("should normalize PROPERTY_ADDED by forcing old to null", async () => {
    const llm = new ScriptedLLMProvider([
      JSON.stringify([
        {
          id: "BC-1",
          type: "PROPERTY_ADDED",
          schema: "User",
          old: "should_be_removed",
          new: "username",
          endpoint: "/users/{id}",
          source_path: "/components/schemas/User",
        },
      ]),
    ]);
    const classifier = new ChangeClassifier(llm);

    const records = await classifier.classify(sampleRawChanges);

    expect(records).toHaveLength(1);
    expect(records[0].type).toBe("PROPERTY_ADDED");
    expect(records[0].old).toBeNull();
    expect(records[0].new).toBe("username");
  });

  it("should set default breaking flag based on change type", async () => {
    const llm = new ScriptedLLMProvider([
      JSON.stringify([
        {
          id: "BC-1",
          type: "PROPERTY_RENAMED",
          schema: "User",
          old: "user_name",
          new: "username",
          endpoint: "/users/{id}",
          source_path: "/components/schemas/User",
        },
        {
          id: "BC-2",
          type: "PROPERTY_ADDED",
          schema: "User",
          new: "email",
          endpoint: "/users/{id}",
          source_path: "/components/schemas/User",
        },
      ]),
    ]);
    const classifier = new ChangeClassifier(llm);

    const records = await classifier.classify(sampleRawChanges);

    expect(records).toHaveLength(2);
    expect(records[0].breaking).toBe(true);
    expect(records[1].breaking).toBe(false);
  });
});
