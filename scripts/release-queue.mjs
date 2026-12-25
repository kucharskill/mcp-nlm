import { pinUvRuntime } from './pin-uv.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function increment(version, bump = 'patch') {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.ok(['patch', 'minor', 'major'].includes(bump));
  const [major, minor, patch] = version.split('.').map(Number);
  return bump === 'major' ? `${major + 1}.0.0` : bump === 'minor' ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}

// Durable reservations are created before checks/publishing; retries reuse them.
export async function drainQueue({ sources, baseVersion, bump = 'patch', load, reserve, complete }) {
  let previous = baseVersion;
  let firstUnassigned = true;
  for (const source of sources) {
    let assignment = await load(source);
    if (!assignment) {
      assignment = await reserve(source, increment(previous, firstUnassigned ? bump : 'patch'));
      firstUnassigned = false;
    }
    assert.equal(assignment.source, source);
    await complete(assignment);
    previous = assignment.version;
  }
}

export function command(command, args, cwd = process.cwd(), options = {}) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed: ${result.stderr || result.error || result.status}`);
  return (result.stdout || '').trim();
}
const git = (...args) => command('git', args);

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Release queue runs only in GitHub Actions');
  const repo = process.env.GITHUB_REPOSITORY;
  assert.equal(repo, 'kucharskill/mcp-nlm');
  const token = process.env.GH_TOKEN;
  assert.ok(token, 'GitHub token is required');
  const api = async (path, method = 'GET', body, missing = false) => {
    const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (missing && response.status === 404) return null;
    assert.ok(response.ok, `GitHub ${method} ${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  };
  git('fetch', 'origin', 'main', '--tags');
  const baseline = 'bfdab2c3e3f038be6d010bbf9b70c77d30ed763d';
  const head = git('rev-parse', 'origin/main');
  git('merge-base', '--is-ancestor', baseline, head);
  const sources = git('rev-list', '--reverse', '--topo-order', `${baseline}..${head}`).split('\n').filter(Boolean);
  const root = process.cwd();
  const work = resolve('.tmp/release-work');
  await mkdir(resolve('.tmp'), { recursive: true });
  const reservation = source => `npm-source-${source}`;
  const load = async source => {
    const reference = `refs/tags/${reservation(source)}`;
    const found = spawnSync('git', ['rev-parse', '--verify', reference], { encoding: 'utf8' });
    if (found.status !== 0) return null;
    const commit = found.stdout.trim();
    assert.equal(git('rev-parse', `${commit}^`), source, 'Reservation parent mismatch');
    const version = JSON.parse(git('show', `${commit}:package.json`)).version;
    return { source, version, commit };
  };
  const reserve = async (source, version) => {
    git('worktree', 'add', '--detach', work, source);
    try {
      pinUvRuntime(work);
      const packageFile = join(work, 'package.json');
      const lockFile = join(work, 'package-lock.json');
      const metadata = JSON.parse(await readFile(packageFile, 'utf8'));
      const lock = JSON.parse(await readFile(lockFile, 'utf8'));
      metadata.version = lock.version = lock.packages[''].version = version;
      await writeFile(packageFile, JSON.stringify(metadata, null, 2) + '\n');
      await writeFile(lockFile, JSON.stringify(lock, null, 2) + '\n');
      command('git', ['add', 'package.json', 'package-lock.json'], work);
      const date = git('show', '-s', '--format=%cI', source);
      command('git', ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'commit', '-m', `Release ${version}\n\nSource-Commit: ${source}`], work,
        { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
      const commit = command('git', ['rev-parse', 'HEAD'], work);
      git('tag', reservation(source), commit);
      git('push', 'origin', `refs/tags/${reservation(source)}`);
      return { source, version, commit };
    } finally { git('worktree', 'remove', '--force', work); }
  };
  const complete = async ({ source, version, commit }) => {
    console.log(`Processing ${source} as ${version} (${commit})`);
    const existingRelease = await api(`releases/tags/v${version}`, 'GET', undefined, true);
    if (existingRelease) {
      assert.equal(git('rev-parse', `refs/tags/v${version}`), commit, 'Completed tag mismatch');
      assert.ok(existingRelease.body.includes(`Source commit: ${source}`), 'Completed source mismatch');
      const response = await fetch(`https://registry.npmjs.org/mcp-nlm/${version}`);
      assert.ok(response.ok, 'Completed npm release is unavailable');
      const metadata = await response.json();
      assert.ok(existingRelease.body.includes(`Archive integrity: ${metadata.dist?.integrity}`), 'Completed archive mismatch');
      console.log(`Already completed ${version}`);
      return;
    }
    git('worktree', 'add', '--detach', work, commit);
    try {
      const npm = process.env.npm_execpath;
      assert.ok(npm, 'Run with npm run release:queue');
      command(process.execPath, [npm, 'ci', '--ignore-scripts'], work, { stdio: 'inherit' });
      command(process.execPath, [npm, 'run', 'release:prepare'], work, { stdio: 'inherit' });
      command(process.execPath, ['scripts/packed-smoke.mjs'], work, { stdio: 'inherit' });
      command(process.execPath, [npm, 'run', 'release:publish'], work, { stdio: 'inherit' });
      const manifest = JSON.parse(await readFile(join(work, '.tmp/releases/package-manifest.json'), 'utf8'));
      let published;
      for (let attempt = 0; attempt < 60; attempt++) {
        const response = await fetch(`https://registry.npmjs.org/mcp-nlm/${version}`);
        if (response.ok) {
          published = await response.json();
          if (published.dist?.integrity) break;
        } else assert.equal(response.status, 404, 'Registry availability check failed');
        await new Promise(resolveWait => setTimeout(resolveWait, 10000));
      }
      assert.equal(published?.dist?.integrity, manifest.integrity, 'Published archive mismatch or unavailable');
      const tag = `v${version}`;
      const existing = spawnSync('git', ['rev-parse', '--verify', `refs/tags/${tag}`], { encoding: 'utf8' });
      if (existing.status === 0) assert.equal(existing.stdout.trim(), commit, 'Version tag points at another commit');
      else { git('tag', tag, commit); git('push', 'origin', `refs/tags/${tag}`); }
      const release = await api(`releases/tags/${tag}`, 'GET', undefined, true);
      if (release) assert.equal(release.tag_name, tag);
      else await api('releases', 'POST', { tag_name: tag, name: tag, body: `Source commit: ${source}\nArchive integrity: ${manifest.integrity}\n\n${git('show', '-s', '--format=%s', source)}`, draft: false, prerelease: false });
      console.log(`Completed ${version}: ${source}`);
    } finally { git('worktree', 'remove', '--force', work); }
  };
  await drainQueue({ sources, baseVersion: '0.1.7', bump: process.env.RELEASE_BUMP || 'patch', load, reserve, complete });
  process.chdir(root);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
