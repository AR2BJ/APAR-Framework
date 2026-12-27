import "dotenv/config";

import * as dotenv from "dotenv";

import { TarsLLMProvider } from "../src/llm/TarsLLMProvider";

dotenv.config();

describe("TarsLLMProvider", () => {
  const apiKey = process.env.TARS_API_KEY;
  const baseUrl = process.env.TARS_BASE_URL;
  const model = process.env.TARS_DEFAULT_MODEL;

  it("should call tars.chat API and return a response", async () => {
    if (!apiKey || !baseUrl || !model) {
      console.warn(
        "⚠️ TARS_API_KEY, TARS_BASE_URL, or TARS_DEFAULT_MODEL not set. Skipping live test.",
      );
      return;
    }

    const provider = new TarsLLMProvider({
      apiKey,
      baseUrl,
      model,
      maxTokens: 50,
      temperature: 0.0,
    });

    const response = await provider.chat([
      { role: "user", content: "فقط بگو: test ok" },
    ]);

    console.log("📝 Response:", response.content);
    console.log("📝 Usage:", response.usage);

    expect(response.content).toBeTruthy();
    expect(response.content.toLowerCase()).toContain("test ok");
  }, 60000);
});
