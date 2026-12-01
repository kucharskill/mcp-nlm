import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

export const nativeTools = [
  {
    name: 'nlm_login',
    description: 'Sign in to NotebookLM using the upstream managed browser profile and the same data directory as this MCP server. A browser window may open and require user interaction. Set check=true to check existing login instead. After successful login, call refresh_auth to reload credentials in an already running MCP backend.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      profile: { type: 'string', minLength: 1, description: 'Optional saved profile name.' },
      check: { type: 'boolean', description: 'Check the saved login without starting interactive login.' },
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'nlm_native_cli',
    description: 'Run the upstream nlm CLI with argv tokens and return stdout, stderr and exit code. Omit args for help. Commands have the same permissions and effects as nlm. Uses this MCP server\'s data directory and environment. No shell is used.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      args: { type: 'array', items: { type: 'string' }, description: 'Arguments after nlm, one token per element.' },
      cwd: { type: 'string', minLength: 1, description: 'Optional working directory for this invocation.' },
    } },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
];

export function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => child.kill());
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

export function cliResult(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, ...(payload.exit_code !== 0 ? { isError: true } : {}) };
}

export function nativeArguments(name, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected an arguments object');
  const allowed = name === 'nlm_login' ? ['profile', 'check'] : ['args', 'cwd'];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('Unknown argument');
  let argv;
  if (name === 'nlm_login') {
    if (input.profile !== undefined && (typeof input.profile !== 'string' || !input.profile.length)) throw new Error('profile must be a nonempty string');
    if (input.check !== undefined && typeof input.check !== 'boolean') throw new Error('check must be a boolean');
    argv = ['login', '--storage', 'file', ...(input.profile === undefined ? [] : ['--profile', input.profile]), ...(input.check ? ['--check'] : [])];
  } else {
    argv = input.args ?? [];
    if (!Array.isArray(argv) || argv.some(arg => typeof arg !== 'string')) throw new Error('args must be an array of strings');
    if (input.cwd !== undefined && (typeof input.cwd !== 'string' || !input.cwd.length)) throw new Error('cwd must be a nonempty string');
    if (!argv.length) argv = ['--help'];
  }
  return argv;
}

export async function runNative({ command, args, cwd, env, name, input = {}, signal }) {
  const argv = nativeArguments(name, input);
  signal.throwIfAborted();
  const child = spawn(command, [...args, ...argv], {
    cwd: resolve(cwd, input.cwd ?? '.'), env, shell: false, windowsHide: true,
    detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stop = () => killTree(child);
  signal.addEventListener('abort', stop, { once: true });
  const output = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr']) child[stream].setEncoding('utf8').on('data', chunk => {
    const available = 1024 * 1024 - output[stream].length;
    if (chunk.length > available) output[`${stream}_truncated`] = true;
    if (available) output[stream] += chunk.slice(0, available);
  });
  try {
    const status = await new Promise((resolveExit, reject) => {
      child.once('error', reject);
      child.once('close', (exit_code, signal) => resolveExit({ exit_code, signal }));
    });
    signal.throwIfAborted();
    const payload = { ...output, ...status };
    if (name === 'nlm_login' && !input.check && status.exit_code === 0) payload.next_step = 'Call refresh_auth to reload credentials if the MCP backend was already running.';
    return cliResult(payload);
  } finally { signal.removeEventListener('abort', stop); }
}
