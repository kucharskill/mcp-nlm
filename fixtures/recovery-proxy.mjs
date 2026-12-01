import { StdioProxy } from '../proxy.js';
import { fixture } from './auth-backend.mjs';
import { fileURLToPath } from 'node:url';
const proxy = new StdioProxy({ command: process.execPath, args: ['--input-type=module', '-e', fixture],
  nativeArgs: [fileURLToPath(new URL('./native-cli.mjs', import.meta.url))], env: process.env,
  onExit: code => { process.exitCode = code; process.stdin.destroy(); } });
proxy.connect(process.stdin, process.stdout);
