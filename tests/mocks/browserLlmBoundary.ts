import type { Page, Route } from '@playwright/test';
import { completionReply, discoveryReply, extractionStage, requestPrompt, type ExtractionStage } from './llmProtocol';

export async function installLLMBoundary(page: Page, resolve: (stage: ExtractionStage, prompt: string) => string, contextLength?: number) {
  const prompts: string[] = [];
  async function handle(route: Route) {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    try {
      const listing = discoveryReply(request.method(), pathname, contextLength);
      if (listing !== undefined) {
        await route.fulfill({ json: listing });
        return;
      }
      const prompt = requestPrompt(request.postDataJSON());
      prompts.push(prompt);
      const content = resolve(extractionStage(prompt), prompt);
      if (content === 'TIMEOUT') {
        await route.abort('timedout');
        return;
      }
      await route.fulfill({ json: completionReply(request.method(), pathname, content) });
    } catch (error) {
      // An app recovery path must not conceal a broken test request contract.
      await route.fulfill({ status: 422, json: { error: 'Unexpected deterministic test request' } });
      throw new Error(`LLM boundary rejected ${request.method()} ${pathname}`, { cause: error });
    }
  }
  await page.route('http://localhost:11434/**', handle);
  await page.route('http://localhost:1234/**', handle);
  return { getCapturedPrompts: () => [...prompts], getCapturedPrompt: (index = 0) => prompts[index] ?? null };
}
