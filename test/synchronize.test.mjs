import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyRegistry, effectiveConfig } from '../src/registry.mjs';
import { renderArticle } from '../src/core.mjs';
import { confirmedFingerprint } from '../src/zhihu-confirmed.mjs';
import { synchronize } from '../src/synchronize.mjs';

function fixture(source = [['new', {}]]) {
  const config = { version: 1, blogUrl: 'https://blog.example', authorUrlToken: 'author', columns: { series: { id: 'c_12345', title: '系列' } }, articles: {}, newArticles: { enabled: true, stateBranch: 'dev/zhihu-sync-state', seriesColumns: { series: 'series' }, declaration: '无声明' } };
  const articles = new Map(source.map(([slug, data]) => [slug, { slug, data: { title: slug, description: '副标题', ...data }, body: data.body ?? '<p>正文</p>', sourcePath: '/unused', sourceHash: `hash-${slug}` }]));
  const registry = emptyRegistry(config), checkpoints = [], calls = [];
  const store = { save: async value => { checkpoints.push(structuredClone(value)); } };
  const editor = {
    ownArticles: async () => [],
    createDraft: async (prepared, persist) => { calls.push(['allocate', prepared.slug]); await persist(String(23456789012345000000n + BigInt(calls.length))); },
    runNew: async (prepared, _assets, _cache, options) => { calls.push(['publish', prepared.slug, prepared.html]); await options.onBeforeSubmit(); return { status: 'created', submitted: true, id: prepared.id }; },
    run: async prepared => { calls.push(['refresh', prepared.slug, prepared.html]); return { status: 'updated', id: prepared.id }; },
  };
  const run = async (mode = 'apply', options = {}) => {
    const effective = effectiveConfig(config, registry, articles);
    const items = [...articles.values()].map(article => ({ prepared: renderArticle(article, effective, articles, { allowNew: true, allowPendingLinks: true }), assets: [] }));
    const report = { articles: [] };
    await synchronize({ config, registry, store, articles, items, mode, editor, cache: { images: {} }, saveCache: async () => {}, output: '/unused', sourceCommit: 'source-commit', report, ...options });
    return report;
  };
  return { config, registry, articles, checkpoints, calls, store, editor, run };
}

test('new article verify discovers candidates without allocating, writing state or publishing', async () => {
  const f = fixture();
  const report = await f.run('verify');
  assert.equal(report.articles[0].status, 'new_article');
  assert.deepEqual(f.calls, []); assert.deepEqual(f.checkpoints, []);
});

test('creation intent and exact ID are persisted before publication, with a separate publication checkpoint', async () => {
  const f = fixture();
  const report = await f.run();
  assert.equal(report.articles[0].status, 'created');
  assert.deepEqual(f.checkpoints.map(state => state.articles.new.stage), ['allocating', 'draft', 'publishing', 'published']);
  assert.equal(f.checkpoints[0].articles.new.id, null);
  assert.equal(typeof f.checkpoints[1].articles.new.id, 'string');
  assert.deepEqual(f.calls.map(call => call[0]), ['allocate', 'publish']);
});

test('state storage failure or an unmapped matching title stops before allocating a draft', async () => {
  const f = fixture();
  f.store.save = async () => { throw Object.assign(new Error('offline'), { code: 'REGISTRY_UNAVAILABLE' }); };
  assert.equal((await f.run()).articles[0].code, 'REGISTRY_UNAVAILABLE'); assert.deepEqual(f.calls, []);
  const g = fixture();
  g.editor.ownArticles = async () => [{ id: '34567890123456789012', title: 'new' }];
  assert.equal((await g.run()).articles[0].code, 'UNMAPPED_EXISTING_ARTICLE');
  assert.deepEqual(g.calls, []); assert.deepEqual(g.checkpoints, []);
});

test('interrupted allocation does not allocate another ID on a retry', async () => {
  const f = fixture();
  f.editor.createDraft = async () => { f.calls.push(['allocate']); throw Object.assign(new Error('unknown'), { code: 'CREATE_OUTCOME_UNKNOWN' }); };
  assert.equal((await f.run()).articles[0].code, 'CREATE_OUTCOME_UNKNOWN');
  assert.equal((await f.run()).articles[0].code, 'CREATE_OUTCOME_UNKNOWN');
  assert.equal(f.calls.length, 1);
});

test('publication uncertainty keeps the same ID and retries only read-only reconciliation', async () => {
  const f = fixture();
  f.editor.runNew = async (_prepared, _assets, _cache, options) => {
    if (options.allowSubmit) await options.onBeforeSubmit();
    return { status: 'failed', code: 'WRITE_OUTCOME_UNKNOWN', submitted: true };
  };
  await f.run();
  const id = f.registry.articles.new.id;
  assert.equal(f.registry.articles.new.stage, 'publishing');
  await f.run();
  assert.equal(f.registry.articles.new.id, id); assert.equal(f.calls.length, 1);
  f.editor.runNew = async (_prepared, _assets, _cache, options) => { assert.equal(options.allowSubmit, false); return { status: 'already_current', id }; };
  assert.equal((await f.run()).articles[0].status, 'already_current');
  assert.equal(f.registry.articles.new.stage, 'published');
});

test('multiple new articles finish with Zhihu cross-links and final series navigation', async () => {
  const f = fixture([['one', { series: 'series', seriesOrder: 1, body: '[two](/blog/two)' }], ['two', { series: 'series', seriesOrder: 2, body: '[one](/blog/one)' }]]);
  const report = await f.run();
  const refresh = f.calls.find(call => call[0] === 'refresh' && call[1] === 'one');
  assert.ok(refresh);
  assert.ok(refresh[2].includes(`https://zhuanlan.zhihu.com/p/${f.registry.articles.two.id}`));
  assert.ok(!refresh[2].includes('href="https://blog.example/blog/two"'));
  assert.ok(refresh[2].includes('href="https://blog.example/blog/one"'));
  assert.equal(report.articles.find(article => article.slug === 'one').navigationRefreshed, true);
});

test('an article-local failure does not repeat submission or block independent articles', async () => {
  const f = fixture([['bad', {}], ['good', {}]]);
  const publish = f.editor.runNew;
  f.editor.runNew = async (prepared, ...args) => prepared.slug === 'bad' ? { status: 'failed', code: 'FORMAT_MISMATCH' } : publish(prepared, ...args);
  const report = await f.run();
  assert.equal(report.articles.find(item => item.slug === 'bad').status, 'failed');
  assert.equal(report.articles.find(item => item.slug === 'good').status, 'created');
  assert.equal(f.calls.filter(call => call[0] === 'refresh' && call[1] === 'bad').length, 0);
});

test('a shared credential failure stops the batch before another allocation', async () => {
  const f = fixture([['one', {}], ['two', {}]]);
  f.editor.ownArticles = async () => { throw Object.assign(new Error('Expired session'), { code: 'AUTH_REQUIRED' }); };
  const report = await f.run();
  assert.equal(report.articles[0].code, 'AUTH_REQUIRED');
  assert.equal(f.calls.length, 0);
});

test('one failed ownership lookup covers both new titles while mapped articles still sync', async () => {
  const f = fixture([['one', {}], ['two', {}], ['old', {}]]);
  f.config.articles.old = { id: '123456789', published: true, enabled: true };
  let lookups = 0;
  f.editor.ownArticles = async () => {
    lookups++;
    throw Object.assign(new Error(), { code: 'AUTHOR_LIST_UNAVAILABLE', diagnostic: { phase: 'author.me', timedOut: true } });
  };
  const report = await f.run();
  assert.equal(lookups, 1);
  assert.deepEqual(report.articles.map(item => item.status), ['failed', 'failed', 'updated']);
  assert.equal(report.articles[0].phase, 'author.me');
  assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [['refresh', 'old']]);
  assert.deepEqual(f.checkpoints, []);
});

test('global access, identity and registry failures stop before any mapped article is written', async () => {
  for (const code of ['AUTH_REQUIRED', 'AUTHOR_MISMATCH', 'WEBSITE_RATE_LIMITED', 'REGISTRY_CONFLICT']) {
    const f = fixture([['one', {}], ['old', {}]]);
    f.config.articles.old = { id: '123456789', published: true, enabled: true };
    f.editor.ownArticles = async () => { throw Object.assign(new Error(), { code }); };
    const report = await f.run();
    assert.equal(report.code, code);
    assert.equal(report.articles[0].code, code);
    assert.deepEqual(report.articles[1], { slug: 'old', status: 'skipped', code: 'BATCH_STOPPED', blockedBy: code });
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.checkpoints, []);
  }
});

test('two pending articles with the same rendered title never allocate', async () => {
  const f = fixture([['one', { title: 'same' }], ['two', { title: 'same' }]]);
  assert.deepEqual((await f.run()).articles.map(item => item.code), ['UNMAPPED_EXISTING_ARTICLE', 'UNMAPPED_EXISTING_ARTICLE']);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.checkpoints, []);
});

test('legacy article hashes do not skip baseline verification; recorded receipts skip unchanged articles only', async () => {
  const f = fixture([['old', {}], ['other', {}]]);
  f.config.articles.old = { id: '123456789', published: true, enabled: true };
  f.config.articles.other = { id: '987654321', published: true, enabled: true };
  f.registry.articles.old = { id: '123456789', stage: 'published', sourceHash: 'hash-old', sourceUrl: 'https://blog.example/blog/old' };
  const options = { changedOnly: true, trackConfirmed: true };
  await f.run('apply', options);
  assert.deepEqual(f.calls.map(c => c[1]), ['old', 'other']);
  assert.ok(f.registry.confirmedSync.other); // explicit mapping without an allocation entry
  f.calls.length = 0;
  f.articles.get('old').body = 'Changed';
  const report = await f.run('apply', options);
  assert.deepEqual(report.articles.map(item => item.status), ['updated', 'skipped_unchanged']);
  assert.deepEqual(f.calls.map(c => c[1]), ['old']);
  f.calls.length = 0;
  await f.run('verify');
  assert.deepEqual(f.calls.map(c => c[1]), ['old', 'other']); // manual verify never skips
});

test('failed read-back does not confirm the new revision or leave a stale rollback receipt', async () => {
  const f = fixture([['old', {}]]);
  f.config.articles.old = { id: '123456789', published: true, enabled: true };
  const options = { changedOnly: true, trackConfirmed: true };
  await f.run('apply', options);
  const previous = f.articles.get('old').body;
  f.articles.get('old').body = 'Changed';
  f.editor.run = async () => ({ status: 'failed', code: 'WRITE_OUTCOME_UNKNOWN' });
  assert.equal((await f.run('apply', options)).articles[0].status, 'failed');
  assert.equal(f.registry.confirmedSync.old, undefined);
  f.articles.get('old').body = previous;
  assert.equal((await f.run('apply', options)).articles[0].status, 'failed');
});

test('a previously confirmed article is refreshed if a new publication changes a generated link', async () => {
  const f = fixture([['old', { series: 'series', seriesOrder: 1 }], ['next', { series: 'series', seriesOrder: 2 }]]);
  f.config.articles.old = { id: '123456789', published: true, enabled: true, column: 'series' };
  const effective = effectiveConfig(f.config, f.registry, f.articles);
  const prepared = renderArticle(f.articles.get('old'), effective, f.articles, { allowNew: true, allowPendingLinks: true });
  f.registry.confirmedSync = { old: confirmedFingerprint(prepared, []) };
  await f.run('apply', { changedOnly: true, trackConfirmed: true });
  const refreshed = f.calls.find(c => c[0] === 'refresh' && c[1] === 'old');
  assert.ok(refreshed?.[2].includes(f.registry.articles.next.id));
});
