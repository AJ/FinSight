/** Transport contracts for deterministic network-boundary tests, not live-model acceptance. */
export type ExtractionStage = 'typeDetection' | 'summary' | 'transactions' | 'rewards' | 'categorization';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function requestPrompt(body: unknown): string {
  if (!record(body)) throw new Error('LLM test request must be an object.');
  if (typeof body.prompt === 'string') return body.prompt;
  if (Array.isArray(body.messages) && body.messages.length > 0) {
    return body.messages.map(message => {
      if (!record(message) || typeof message.content !== 'string') {
        throw new Error('LLM test messages require textual content.');
      }
      return message.content;
    }).join('\n');
  }
  throw new Error('LLM test request has no prompt/messages.');
}

export function extractionStage(prompt: string): ExtractionStage {
  // Match task instructions, never generic words/length or the statement's data.
  // All extraction templates put their task before INPUT/document content.
  prompt = prompt.split(/\nINPUT\n|DOCUMENT:\s*\n/)[0];
  if (prompt.includes('Analyze this document and determine whether it is a BANK statement or a CREDIT CARD statement.')) return 'typeDetection';
  if (prompt.includes('Your task is to extract ONLY summary-level fields from the following Credit Card statement') ||
      prompt.includes('Your task is to extract ONLY the ACCOUNT SUMMARY fields from this bank statement')) return 'summary';
  if (prompt.includes('Your task is to extract ALL individual transactions from this credit card statement') ||
      prompt.includes('Your task is to extract ALL individual transactions from this bank statement')) return 'transactions';
  if (prompt.includes('Your task is to extract reward points and cashback data from this credit card statement.')) return 'rewards';
  if (prompt.includes('You are a financial transaction categorization assistant.')) return 'categorization';
  throw new Error('Unexpected LLM test task: declare a stage-specific response instead of using a success fallback.');
}

export function discoveryReply(method: string, pathname: string, contextLength = 8192): unknown | undefined {
  if (method === 'GET' && pathname === '/api/v1/models') return { models: [{ key: 'test-model', loaded_instances: [{ config: { context_length: contextLength } }] }] };
  if (method === 'GET' && pathname === '/v1/models') return { object: 'list', data: [{ id: 'test-model', object: 'model' }] };
  if (method === 'GET' && pathname === '/api/tags') return { models: [{ name: 'test-model', model: 'test-model' }] };
  return undefined;
}

export function completionReply(method: string, pathname: string, content: string): unknown {
  if (method !== 'POST') throw new Error(`Unexpected LLM test method: ${method} ${pathname}`);
  if (pathname === '/v1/chat/completions') return { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] };
  if (pathname === '/api/generate') return { response: content, done: true, prompt_eval_count: 10, eval_count: 10 };
  throw new Error(`Unexpected LLM test endpoint: ${method} ${pathname}`);
}
