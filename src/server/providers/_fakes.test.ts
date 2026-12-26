import { describe, expect, it } from 'vitest';
import { fakeService } from './fakes-testkit.js';

describe('providers fakes', () => {
  it('the fake service answers its list with the key only', async () => {
    const f = await fakeService('anthropic');
    try {
      const ok = await fetch(`${f.base}/v1/models`, { headers: { 'x-api-key': f.key } });
      expect(ok.status).toBe(200);
      const no = await fetch(`${f.base}/v1/models`);
      expect(no.status).toBe(401);
    } finally {
      await f.close();
    }
  });
});
