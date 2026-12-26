import { describe, expect, it } from 'vitest';
import { fakeOpenRouter } from './fakes-testkit.js';

describe('voice fakes', () => {
  it('the fake OpenRouter answers the key check', async () => {
    const or = await fakeOpenRouter();
    try {
      const res = await fetch(`${or.base}/api/v1/key`, { headers: { authorization: `Bearer ${or.key}` } });
      expect(res.status).toBe(200);
    } finally {
      await or.close();
    }
  });
});
