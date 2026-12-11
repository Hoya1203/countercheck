import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const SRC = new URL('../src/', import.meta.url).pathname;

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('the engine is browser-safe: no node: imports and no ambient network calls', async () => {
  const files = (await walk(SRC)).filter((f) => !f.includes('/adapters/'));
  assert.ok(files.length >= 6);
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    assert.ok(!/from\s+['"]node:/.test(text), `${file} imports a node builtin; the demo page could not load it`);
    assert.ok(!/\bfetch\(/.test(text), `${file} makes a network call; verification must be driven by the caller's adapters`);
    assert.ok(!/process\.env/.test(text), `${file} reads process.env; that is deployment config, not engine logic`);
  }
});

test('network access lives only in the adapter seam', async () => {
  const adapters = (await walk(SRC)).filter((f) => f.includes('/adapters/'));
  assert.ok(adapters.length >= 1, 'there should be an HTTP adapter');
  for (const file of adapters) {
    const text = await readFile(file, 'utf8');
    assert.ok(/\bfetch\(/.test(text), `${file} is expected to be the place the network is touched`);
  }
});
