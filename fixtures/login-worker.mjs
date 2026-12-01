import { sharedLogin } from '../login.js';
import { cliResult } from '../native-cli.js';
import { appendFile } from 'node:fs/promises';
const config = JSON.parse(process.argv[2]);
process.send?.({ ready: true });
process.once('message', async () => {
  try {
    const result = await sharedLogin({ directory: config.directory, profile: config.profile || 'work', since: config.since,
      signal: new AbortController().signal,
      run: async () => {
        await appendFile(config.log, JSON.stringify({ pid: process.pid }) + '\n');
        process.send?.({ started: true });
        if (config.hold) await new Promise(() => { setInterval(() => {}, 1000); });
        await new Promise(resolve => setTimeout(resolve, config.delay || 300));
        return cliResult({ stdout: 'synthetic-cookie-never-persist', stderr: '', exit_code: config.fail ? 1 : 0, signal: null });
      } });
    process.send?.({ result });
  } catch (error) { process.send?.({ error: error.message }); process.exitCode = 1; }
  process.disconnect?.();
});
