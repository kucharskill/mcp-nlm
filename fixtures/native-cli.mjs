import { writeFileSync, appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (process.env.LOGIN_LOG && args[0] === 'login' && !args.includes('--check')) {
  appendFileSync(process.env.LOGIN_LOG, JSON.stringify({pid:process.pid})+'\n');
  await new Promise(resolve => setTimeout(resolve, Number(process.env.LOGIN_WAIT_MS || 400)));
  if (process.env.LOGIN_FAIL) process.exit(1);
  writeFileSync(process.env.AUTH_STATE_FILE, 'valid');
  console.log('synthetic-cookie-never-persist');
  process.exit(0);
}

if (args.includes('--wait')) {
  writeFileSync(process.env.NATIVE_PID_FILE, String(process.pid));
  setInterval(() => {}, 1000);
} else if (args.includes('--large')) {
  process.stdout.write('x'.repeat(2 * 1024 * 1024));
  process.stderr.write('e'.repeat(2 * 1024 * 1024));
} else {
  console.log(JSON.stringify({ args, cwd: process.cwd(), data: process.env.NOTEBOOKLM_MCP_CLI_PATH }));
  console.error('fixture-stderr');
  if (args.includes('--fail')) process.exitCode = 7;
}
