import lockfile from 'proper-lockfile';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { cliResult } from './native-cli.js';

// One browser login at a time per data directory, including across adapter processes.
// Only completion time and exit code are retained, never CLI output or credentials.
export async function sharedLogin({ directory, profile = '', since, signal, run }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  directory = await realpath(directory);
  const stateDirectory = join(directory, '.mcp-login');
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const stateFile = join(stateDirectory, createHash('sha256').update(profile).digest('hex') + '.json');
  const compromised = new AbortController();
  const combined = AbortSignal.any([signal, compromised.signal]);
  let release;
  while (!release) {
    combined.throwIfAborted();
    try {
      release = await lockfile.lock(stateDirectory, { realpath: true, retries: 0,
        onCompromised: error => compromised.abort(error) });
    } catch (error) {
      if (error.code !== 'ELOCKED') throw error;
      await pause(100, undefined, { signal: combined });
    }
  }
  try {
    combined.throwIfAborted();
    let previous;
    try { previous = JSON.parse(await readFile(stateFile, 'utf8')); } catch {}
    if (Number.isFinite(previous?.completedAt) && previous.completedAt >= since
        && (Number.isInteger(previous.exit_code) || previous.exit_code === null)) {
      return cliResult({ stdout: '', stderr: '', exit_code: previous.exit_code, signal: null, shared: true });
    }
    let result;
    try { result = await run(combined); }
    catch (error) {
      if (!combined.aborted) await writeFile(stateFile, JSON.stringify({ completedAt: Date.now(), exit_code: null }), { mode: 0o600 });
      throw error;
    }
    combined.throwIfAborted();
    await writeFile(stateFile, JSON.stringify({ completedAt: Date.now(), exit_code: result.structuredContent.exit_code }), { mode: 0o600 });
    return result;
  } finally {
    await release().catch(error => { if (!compromised.signal.aborted) throw error; });
  }
}
