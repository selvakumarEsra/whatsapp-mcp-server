import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, AppConfig } from './config.js';

// REQ-WA-STARTUP-001 — loadConfig must surface availability/parse failures as
// clean single-message Errors (A5) and return the parsed AppConfig otherwise
// (A6). Each case isolates WHATSAPP_CONFIG and restores it afterwards.

function withEnv(value: string | undefined, fn: () => void): void {
  const prev = process.env.WHATSAPP_CONFIG;
  if (value === undefined) delete process.env.WHATSAPP_CONFIG;
  else process.env.WHATSAPP_CONFIG = value;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env.WHATSAPP_CONFIG;
    else process.env.WHATSAPP_CONFIG = prev;
  }
}

test('loadConfig throws "not set" when WHATSAPP_CONFIG is unset', () => {
  withEnv(undefined, () => {
    assert.throws(() => loadConfig(), /WHATSAPP_CONFIG env var is not set/);
  });
});

test('loadConfig throws "cannot read" for a missing file', () => {
  const missing = join(tmpdir(), `wa-config-missing-${process.pid}.json`);
  withEnv(missing, () => {
    assert.throws(() => loadConfig(), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /cannot read config file/);
      assert.match(err.message, /ENOENT|no such file/i);
      return true;
    });
  });
});

test('loadConfig throws "invalid JSON" for malformed contents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-config-'));
  const file = join(dir, 'config.json');
  writeFileSync(file, '{ not valid json ');
  try {
    withEnv(file, () => {
      assert.throws(() => loadConfig(), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /invalid JSON in config file/);
        return true;
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig returns the parsed AppConfig for a valid file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-config-'));
  const file = join(dir, 'config.json');
  const expected: AppConfig = {
    conversations: { 'a@s.whatsapp.net': { type: 'dm', label: 'Alice' } },
    authDir: '/tmp/auth',
    media: { enabled: false, baseDir: '/tmp/media' },
    logging: { level: 'info', file: '/tmp/wa.log' },
  };
  writeFileSync(file, JSON.stringify(expected));
  try {
    withEnv(file, () => {
      assert.deepEqual(loadConfig(), expected);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
