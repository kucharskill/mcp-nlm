import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { uvxInvocation } from '../uvx.js';

const windows = { platform: 'win32', arch: 'x64', node: '22.18.0' };
test('unsupported platforms and older Node preserve the explicit uvx requirement', () => {
  for (const options of [{ ...windows, platform: 'linux' }, { ...windows, arch: 'arm64' }, { ...windows, node: '22.17.0' }]) {
    assert.deepEqual(uvxInvocation('uvx', ['--version'], options), { command: 'uvx', args: ['--version'] });
  }
  assert.deepEqual(uvxInvocation(process.execPath, ['fixture'], windows), { command: process.execPath, args: ['fixture'] });
});
test('supported Windows never falls back when runtime is missing', () => {
  assert.throws(() => uvxInvocation('uvx', [], { ...windows, resolveManifest() { throw new Error('missing runtime'); } }), /missing runtime/);
});
test('server, native CLI and login preserve every uvx argument through the public runtime bin', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, () => {
  const manifest = createRequire(import.meta.url).resolve('uv-runtime/package.json');
  for (const args of [ ['--from', 'notebooklm-mcp-cli@latest', 'notebooklm-mcp'],
    ['--from', 'notebooklm-mcp-cli@latest', 'nlm', '--help'],
    ['--from', 'notebooklm-mcp-cli@latest', 'nlm', 'login', '--storage', 'file', '--profile', 'work'] ]) {
    assert.deepEqual(uvxInvocation('uvx', args, windows), { command: process.execPath,
      args: [resolve(dirname(manifest), 'cli.js'), '--preferred-runtime', 'latest', 'uvx', ...args] });
  }
});
