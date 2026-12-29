/**
 * T-417: Unit tests for batch key storage (`keys.ts`), opaque local bridge tokens (`bridge-token.ts`),
 * and CLI helpers (`printProviderKey` / `printBridgeToken`).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Provider } from '../../shared/api.js';
import { deriveBridgeToken, isValidBridgeToken, loadOrCreateBridgeSecret, printBridgeToken } from './bridge-token.js';
import { printProviderKey } from './cli.js';
import { deleteKeysByPrefix, deleteKeysMany, fileKeyStore, getKeysMany, KEY_SLOT_RE, setKeysMany } from './keys.js';
import { writeProviders } from './store.js';

describe('KeyStore batch operations & slot validation (T-417)', () => {
  it('validates provider and provider:key slot names', () => {
    expect(KEY_SLOT_RE.test('f7a238d9')).toBe(true);
    expect(KEY_SLOT_RE.test('f7a238d9:k1a2b3c4')).toBe(true);
    expect(KEY_SLOT_RE.test('f7a238d9:default')).toBe(true);
    expect(KEY_SLOT_RE.test('bad/slot')).toBe(false);
    expect(KEY_SLOT_RE.test('bad:slot:extra')).toBe(false);
    expect(KEY_SLOT_RE.test('BADCASE')).toBe(false);
  });

  it('supports setMany, getMany, deleteMany, and deleteByPrefix without affecting sibling providers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-keys-'));
    try {
      const ks = fileKeyStore(path.join(dir, 'keys.json'));
      await setKeysMany(ks, [
        ['prov0001', 'sk-legacy-0001'],
        ['prov0001:k1', 'sk-pool-0001-k1'],
        ['prov0001:k2', 'sk-pool-0001-k2'],
        ['prov0002', 'sk-other-0002'],
        ['prov0002:k1', 'sk-other-0002-k1'],
      ]);
      const got = await getKeysMany(ks, ['prov0001', 'prov0001:k1', 'prov0001:k2', 'prov0001:missing']);
      expect(got.get('prov0001')).toBe('sk-legacy-0001');
      expect(got.get('prov0001:k1')).toBe('sk-pool-0001-k1');
      expect(got.get('prov0001:k2')).toBe('sk-pool-0001-k2');
      expect(got.has('prov0001:missing')).toBe(false);

      await deleteKeysMany(ks, ['prov0001:k2']);
      expect(await ks.get('prov0001:k2')).toBeNull();
      expect(await ks.get('prov0001:k1')).toBe('sk-pool-0001-k1');

      await deleteKeysByPrefix(ks, 'prov0001');
      expect(await ks.get('prov0001')).toBeNull();
      expect(await ks.get('prov0001:k1')).toBeNull();
      // Sibling provider untouched
      expect(await ks.get('prov0002')).toBe('sk-other-0002');
      expect(await ks.get('prov0002:k1')).toBe('sk-other-0002-k1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Opaque bridge tokens & CLI key helpers (T-417)', () => {
  it('persists bridge-secret, derives deterministic per-provider tokens, and rejects forged tokens', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-btok-'));
    try {
      const env = { ...process.env, QED_HOME: home };
      const s1 = loadOrCreateBridgeSecret(home, env);
      const s2 = loadOrCreateBridgeSecret(home, env);
      expect(s1).toBe(s2);
      expect(s1).toMatch(/^[0-9a-f]{64}$/);

      const t1 = deriveBridgeToken(s1, 'prov0001');
      const t2 = deriveBridgeToken(s1, 'prov0002');
      expect(t1).toMatch(/^qed-br-[0-9a-f]{48}$/);
      expect(t1).not.toBe(t2);
      expect(isValidBridgeToken(t1, 'prov0001', home, env)).toBe(true);
      expect(isValidBridgeToken(t1, 'prov0002', home, env)).toBe(false);
      expect(isValidBridgeToken('qed-br-' + '0'.repeat(48), 'prov0001', home, env)).toBe(false);
      expect(isValidBridgeToken('', 'prov0001', home, env)).toBe(false);

      let out = '';
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stdout.write;
      try {
        printBridgeToken('prov0001', env);
      } finally {
        process.stdout.write = origWrite;
      }
      expect(out.trim()).toBe(t1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('printProviderKey picks the first enabled pool key and skips disabled keys', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-cli-key-'));
    try {
      const settingsFile = path.join(home, 'settings.json');
      const ks = fileKeyStore(path.join(home, 'keys.json'));
      await ks.set('prov0001:k1', 'sk-disabled-key-0001');
      await ks.set('prov0001:k2', 'sk-enabled-key-0002');
      const p: Provider = {
        id: 'prov0001',
        name: 'Pool',
        base_url: 'https://api.example',
        service: null,
        format: 'anthropic',
        key_hint: 'sk-…0002',
        keys: [
          { id: 'k1', label: 'Off', hint: 'sk-…0001', enabled: false, added_at: '2026-12-30T00:00:00Z' },
          { id: 'k2', label: 'On', hint: 'sk-…0002', enabled: true, added_at: '2026-12-30T00:00:00Z' },
        ],
        currency: 'USD',
        proxy: false,
        sticky: false,
        strict: false,
        body: {},
        headers: {},
        models: [],
        missing: [],
        notes: [],
        checked_at: null,
      };
      writeProviders(settingsFile, [p]);
      let out = '';
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stdout.write;
      try {
        await printProviderKey('prov0001', { ...process.env, QED_HOME: home }, ks);
      } finally {
        process.stdout.write = origWrite;
      }
      expect(out.trim()).toBe('sk-enabled-key-0002');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
