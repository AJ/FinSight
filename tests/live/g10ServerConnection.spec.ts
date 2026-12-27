import { describe, expect, it } from 'vitest';
import { prepareServerConnection, probeServerConnection } from '@/lib/llm/serverConnection';

const serverUrl = process.env.LIVE_LLM_URL;

describe.skipIf(!serverUrl)('G-10 shared server connection against a live local provider', () => {
  it('checks the entered URL and returns a usable model catalog', async () => {
    const prepared = prepareServerConnection('lmstudio', serverUrl!);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const status = await probeServerConnection(prepared.server);
    expect(status.connected).toBe(true);
    expect(status.models.length).toBeGreaterThan(0);
    expect(status.models.every(model => model.id.length > 0)).toBe(true);
  });
});
