import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import { createOpenAIAdapter } from '@/lib/llm/openaiAdapter';
import { ollamaAdapter } from '@/lib/llm/ollamaAdapter';
import { discoveryReply } from '../../mocks/llmProtocol';

async function discoveryServer(fail: boolean, nativeUnavailable = false) {
  const calls: string[] = [];
  const server = createServer((request, response) => {
    const pathname = request.url ?? '/';
    calls.push(pathname);
    const body = discoveryReply(request.method ?? '', pathname);
    const unavailable = fail || (nativeUnavailable && pathname === '/api/v1/models');
    response.writeHead(unavailable ? 503 : body === undefined ? 404 : 200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(unavailable || body === undefined ? { error: 'Unavailable test endpoint' } : body));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('No test server address'); }
  return { url: `http://127.0.0.1:${address.port}`, calls,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

describe('real adapter discovery against declared transport responses', () => {
  for (const [name, adapter] of [['LM Studio', createOpenAIAdapter({ providerName: 'LM Studio' })], ['Ollama', ollamaAdapter]] as const) {
    for (const fail of [false, true]) {
      it(`${name} reports ${fail ? 'disconnected' : 'connected with the declared model'}`, async () => {
        const server = await discoveryServer(fail);
        try {
          const status = await adapter.checkStatus(server.url, AbortSignal.timeout(5000));
          expect(status.connected).toBe(!fail);
          expect(status.models.map(model => model.id)).toEqual(fail ? [] : ['test-model']);
          expect(status.selectedModel).toBe(fail ? null : 'test-model');
          if (!fail && name === 'LM Studio') {
            expect(status.models[0].contextLength).toBe(8192);
            expect(server.calls).toContain('/api/v1/models');
          }
        } finally { await server.close(); }
      });
    }
  }
  it('uses the actual OpenAI-compatible fallback when native discovery is unavailable', async () => {
    const server = await discoveryServer(false, true);
    try {
      const adapter = createOpenAIAdapter({ providerName: 'LM Studio' });
      const models = await adapter.listModels(server.url, AbortSignal.timeout(5000));
      expect(models.map(model => model.id)).toEqual(['test-model']);
      expect(models[0].contextLength).toBeUndefined();
      expect(server.calls).toEqual(['/api/v1/models', '/v1/models']);
    } finally { await server.close(); }
  });
});
