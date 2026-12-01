import { pathToFileURL } from 'node:url';
import { StdioProxy as SourceProxy } from '../proxy.js';

const options = JSON.parse(process.argv[2]);
const Proxy = options.module ? (await import(pathToFileURL(options.module))).StdioProxy : SourceProxy;
const proxy = new Proxy({
  command: process.execPath,
  args: [options.backend, ...(options.extraArgs || [])],
  cwd: options.cwd,
  env: process.env,
  nativeArgs: options.nativeArgs,
  onExit: code => { process.exitCode = code; process.stdin.destroy(); },
});
proxy.connect(process.stdin, process.stdout);
