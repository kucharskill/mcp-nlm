import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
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
