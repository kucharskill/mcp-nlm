import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);

export function uvxInvocation(command, args, { platform = process.platform, arch = process.arch, node = process.versions.node,
  resolveManifest = () => require.resolve('uv-runtime/package.json') } = {}) {
  const [major, minor] = node.split('.').map(Number);
  if (command !== 'uvx' || platform !== 'win32' || arch !== 'x64' || major < 22 || (major === 22 && minor < 18)) {
    return { command, args };
  }
  const manifestPath = resolveManifest();
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const bin = manifest.bin?.['uv-runtime'];
  if (typeof bin !== 'string' || !bin) throw new Error('uv-runtime does not expose its CLI');
  return { command: process.execPath, args: [resolve(dirname(manifestPath), bin), '--preferred-runtime', 'latest', 'uvx', ...args] };
}
