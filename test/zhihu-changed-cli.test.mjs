import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadArticles, renderArticle, validateConfig } from '../src/core.mjs';
import { emptyRegistry } from '../src/registry.mjs';
import { confirmedFingerprint } from '../src/zhihu-confirmed.mjs';

test('the CLI skips a freshly checked-out confirmed article without requiring a Zhihu session', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zhihu-confirmed-test-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const source = path.join(tmp, 'source');
  await fs.cp(new URL('./fixtures/site/', import.meta.url), source, { recursive: true });
  const git = args => execFileSync('git', ['-C', source, ...args], { stdio: 'ignore' });
  git(['init']);
  git(['add', '.']);
  git(['-c', 'user.email=test@example.invalid', '-c', 'user.name=Fixture', 'commit', '--no-gpg-sign', '-m', 'fixture']);
  const config = validateConfig(JSON.parse(await fs.readFile(path.join(source, 'article-sync.json'), 'utf8')));
  const articles = await loadArticles(source, config);
  const slug = 'series-03';
  const prepared = renderArticle(articles.get(slug), config, articles);
  const registry = path.join(tmp, 'registry.json');
  await fs.writeFile(registry, JSON.stringify({
    ...emptyRegistry(config), confirmedSync: { [slug]: confirmedFingerprint(prepared, []) },
  }));
  const env = { ...process.env, GITHUB_TOKEN: '', ZHIHU_STORAGE_STATE: '',
    ZHIHU_STORAGE_STATE_FILE: '', GITHUB_STEP_SUMMARY: '' };
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const run = (out, ...options) => spawnSync(process.execPath, [
    cli, '--source-root', source, '--output', path.join(tmp, out), '--article', slug, '--registry', registry, ...options,
  ], { env, encoding: 'utf8' });
  const result = run('auto', '--mode', 'apply', '--changed-only');
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(await fs.readFile(path.join(tmp, 'auto', 'report.json'), 'utf8'));
  assert.equal(report.articles[0].status, 'skipped_unchanged');
  const manual = run('manual', '--mode', 'verify');
  assert.equal(manual.status, 1);
  assert.match(manual.stderr, /AUTH_REQUIRED/);
});
