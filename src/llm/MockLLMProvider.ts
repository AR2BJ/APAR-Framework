import { LLMProvider, LLMMessage, LLMResponse } from './LLMProvider';

export class MockLLMProvider implements LLMProvider {
  public callCount = 0;

  async chat(messages: LLMMessage[]): Promise<LLMResponse> {
    this.callCount++;
    const lastMessage = messages[messages.length - 1]?.content || '';

    // Mock برای ErrorInterpreter
    if (lastMessage.includes('Group these errors by their root cause') || 
        lastMessage.includes('TypeScript Errors:')) {
      return {
        content: JSON.stringify({
          summary: 'All errors stem from the renamed property user_name → username.',
          groups: [
            {
              bc_id: 'BC-1',
              error_codes: ['TS2551'],
              files: ['src/api.ts'],
              suggested_fix: 'Replace all user_name with username',
            },
          ],
        }),
        usage: { prompt_tokens: 300, completion_tokens: 120, total_tokens: 420 },
      };
    }

    // Mock برای ChangeClassifier
    if (lastMessage.includes('classify them into breaking change records') || 
        lastMessage.includes('Raw changes:')) {
      return {
        content: JSON.stringify([
          {
            id: 'BC-1',
            type: 'PROPERTY_RENAMED',
            schema: 'User',
            old: 'user_name',
            new: 'username',
            endpoint: '/users/{id}',
            source_path: '/components/schemas/User',
          },
        ]),
        usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
      };
    }

    // Mock برای PatchAgent
    if (lastMessage.includes('user_name') && lastMessage.includes('username')) {
      return {
        content: JSON.stringify({
          patch: `--- a/src/api.ts
+++ b/src/api.ts
@@ -3,7 +3,7 @@
 type UserDTO = components['schemas']['User'];
 
 export function getDisplayName(user: UserDTO): string {
-  return user.user_name;
+  return user.username;
 }
 
 export function processUser(user: UserDTO) {`,
          explanation: 'Mock patch: replaced user_name with username',
        }),
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      };
    }

    return {
      content: JSON.stringify({ error: 'Unknown mock request' }),
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    };
  }
}
