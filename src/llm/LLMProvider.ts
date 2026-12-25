export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMResponse {
  content: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface LLMProvider {
  /**
   * ارسال پیام به مدل و دریافت پاسخ
   */
  chat(messages: LLMMessage[]): Promise<LLMResponse>;
}
