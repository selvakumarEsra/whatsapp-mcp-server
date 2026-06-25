import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// REQ-WA-STARTUP-001 — end-to-end on the built artifact. Each bad-config
// scenario must exit non-zero via the controlled path: exactly one
// `whatsapp-mcp failed to start:` line on stderr (A1–A3), nothing on stdout
// (the stdio-purity invariant, A4), and no raw unhandled-exception stack as
// the primary output. The failure occurs before logger construction (A5).

// The compiled sibling of this test (dist/startup.test.js) lives beside
// dist/index.js — the built entrypoint we spawn.
const indexJs = join(dirname(fileURLToPath(import.meta.url)), 'index.js');

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runStartup(configValue: string | undefined): Promise<RunResult> {
  const env = { ...process.env };
  if (configValue === undefined) delete env.WHATSAPP_CONFIG;
  else env.WHATSAPP_CONFIG = configValue;

  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn(process.execPath, [indexJs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString()));
    child.stderr.on('data', (c) => (stderr += c.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function assertControlledFailure(result: RunResult): void {
  assert.notEqual(result.code, 0, 'process must exit non-zero');
  assert.equal(result.stdout, '', 'stdout must be empty (reserved for MCP stdio transport)');

  // The controlled failure is exactly one line; Node's own runtime warnings
  // (e.g. the node:sqlite ExperimentalWarning) are not part of our output.
  const failLines = result.stderr
    .split('\n')
    .filter((l) => l.startsWith('whatsapp-mcp failed to start: '));
  assert.equal(failLines.length, 1, `expected exactly one failure line, got: ${JSON.stringify(result.stderr)}`);

  // No raw stack frame ("    at ...") leaked as the primary output.
  assert.doesNotMatch(result.stderr, /^\s+at\s+/m, 'stderr must not contain a raw stack trace');
}

test('startup fails cleanly when WHATSAPP_CONFIG is unset (A1, A4, A5)', async () => {
  assertControlledFailure(await runStartup(undefined));
});

test('startup fails cleanly when the config file is missing (A2, A4)', async () => {
  const missing = join(tmpdir(), `wa-startup-missing-${process.pid}.json`);
  assertControlledFailure(await runStartup(missing));
});

test('startup fails cleanly when the config file is not valid JSON (A3, A4)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-startup-'));
  const file = join(dir, 'config.json');
  writeFileSync(file, '{ not valid json ');
  try {
    assertControlledFailure(await runStartup(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
