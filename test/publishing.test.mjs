import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import sharp from 'sharp';
import { actionInputs } from '../src/action.mjs';
import { CnblogsPublisher, DevPublisher } from '../src/publishing-api.mjs';
import { emptyPilotRegistry, payloadHash, pilotConfig, preparePilotArticle, sameCsdnMedia, validatePilotRegistry } from '../src/publishing-source.mjs';
import { synchronizePilot } from '../src/publishing-sync.mjs';
import { GitHubRegistry } from '../src/registry.mjs';

const setup = (platform, author = 'author') => pilotConfig({
  version: 1, blogUrl: 'https://blog.example', stateBranch: 'dev/article-state', allowPublish: true,
  source: { seriesTitle: 'hex' }, assetHosts: ['blog.example'], mappings: {},
}, platform, author);
const post = (slug, order, body = '## 正文\n\n正文') => ({
  slug, sourceHash: 'a'.repeat(64), data: { title: slug, series: 'example', seriesOrder: order }, body,
});
const plans = () => {
  const posts = [post('first', 0), post('second', 1, '## 示例\n\n![截图](/img/demo.png)\n\n```js\nlet a = 1;\n```')];
  return new Map(posts.map(item => [item.slug, item]));
};

test('all four destinations use the same planning entry point and preserve source links and images', () => {
  for (const id of ['cnblogs', 'devto', 'csdn', 'juejin']) {
    assert.equal(actionInputs({ SYNC_PLATFORM: id, SYNC_MODE: 'draft' }).platform, id);
    const cfg = setup(id, id === 'juejin' ? '9123456789' : 'author');
    const articles = plans();
    const rendered = preparePilotArticle(articles.get('second'), cfg, articles, emptyPilotRegistry(cfg));
    assert.equal(rendered.title, '0x01：second');
    assert.match(rendered.markdown, /https:\/\/blog\.example\/img\/demo\.png/);
    assert.match(rendered.markdown, /https:\/\/blog\.example\/blog\/first/);
    assert.match(rendered.markdown, /https:\/\/blog\.example\/blog\/second/);
    assert.match(rendered.markdown, /let a = 1;/);
    if (id === 'csdn') {
      assert.match(rendered.markdown, /!\[截图\]\[article-image-1\]/);
      assert.match(rendered.markdown, /\[article-image-1\]: <https:\/\/blog\.example\/img\/demo\.png>/);
      assert.equal(load(rendered.html)('img').attr('alt'), '截图');
    }
  }
});

test('DEV uses the owned inventory and updates the original ID with the source canonical URL', async () => {
  const calls = [];
  let article;
  const profile = { id: 12, username: 'author' };
  const dev = new DevPublisher(setup('devto'), 'fixture-api-token', async (url, request) => {
    assert.equal(request.headers['api-key'], 'fixture-api-token');
    const u = new URL(url);
    calls.push([request.method, u.pathname]);
    if (u.pathname.endsWith('/users/me')) return Response.json(profile);
    if (u.pathname.endsWith('/articles/me/all')) return Response.json(article ? [article] : []);
    const { article: requested } = JSON.parse(request.body);
    article = { ...requested, id: 42, user: profile, url: 'https://dev.to/author/first-copy' };
    return Response.json(article);
  });
  await dev.assertAuthor();
  assert.deepEqual(await dev.inventory(), []);
  const data = { title: '原文', markdown: '正文', series: 'example', sourceUrl: 'https://blog.example/blog/first' };
  const draft = await dev.write(data, undefined, { publish: false });
  assert.equal(draft.published, false);
  const edited = await dev.write({ ...data, markdown: '改稿' }, draft, { publish: true });
  assert.equal(edited.id, draft.id);
  assert.equal((await dev.read(edited)).markdown, '改稿');
  assert.equal(article.canonical_url, data.sourceUrl);
  assert.deepEqual(calls.slice(2, 4), [['POST', '/api/articles'], ['PUT', '/api/articles/42']]);
});

test('博客园 uses the designated MetaWeblog identity and keeps the category on same-ID edits', async () => {
  const methods = [];
  const cfg = setup('cnblogs');
  const response = value => new Response('<methodResponse><params><param><value>' + value + '</value></param></params></methodResponse>');
  const fields = (content, id = '95') => '<struct><member><name>postid</name><value><string>' + id + '</string></value></member><member><name>title</name><value><string>原文</string></value></member><member><name>description</name><value><string>' + content + '</string></value></member><member><name>link</name><value><string>https://www.cnblogs.com/author/p/95</string></value></member></struct>';
  const api = new CnblogsPublisher(cfg, 'fixture-token', async (url, request) => {
    assert.equal(url, 'https://rpc.cnblogs.com/metaweblog/author');
    const $ = load(request.body, { xml: true });
    const method = $('methodName').text();
    methods.push(method);
    assert.match(request.body, /fixture-token/);
    if (method === 'blogger.getUsersBlogs') return response('<array><data><value><struct><member><name>url</name><value><string>https://www.cnblogs.com/author/</string></value></member><member><name>blogid</name><value><string>author</string></value></member></struct></value></data></array>');
    if (method === 'metaWeblog.getRecentPosts') return response('<array><data></data></array>');
    if (method === 'metaWeblog.newPost') {
      assert.equal($('boolean').last().text(), '0');
      return response('<string>95</string>');
    }
    if (method === 'metaWeblog.getPost') return response(fields('正文'));
    assert.equal(method, 'metaWeblog.editPost');
    assert.equal($('param').first().text(), '95');
    assert.match(request.body, /\[Markdown\]/);
    assert.match(request.body, /existing-category/);
    return response('<boolean>1</boolean>');
  });
  await api.assertAuthor();
  assert.equal((await api.inventory()).length, 0);
  const prepared = { title: '原文', markdown: '正文', series: 'example' };
  const draft = await api.write(prepared, undefined, { publish: false });
  const current = await api.read(draft);
  current.metadata.categories = ['existing-category'];
  assert.equal((await api.write(prepared, draft, { publish: true, current })).id, '95');
  assert.deepEqual(methods, ['blogger.getUsersBlogs', 'metaWeblog.getRecentPosts', 'metaWeblog.newPost', 'metaWeblog.getPost', 'metaWeblog.editPost']);
});

test('a lost publication response never retries the same write before a verified readback', async () => {
  const config = setup('devto');
  const articles = plans();
  const registry = emptyPilotRegistry(config);
  const url = 'https://dev.to/author/first';
  registry.articles.first = { id: '42', stage: 'published', sourceUrl: 'https://blog.example/blog/first', publicUrl: url };
  let writes = 0, applied;
  let available = false;
  const publisher = {
    async assertAuthor() {},
    async inventory() { return []; },
    async read() { return { id: '42', title: 'old', markdown: 'old', publicUrl: url }; },
    async write(expected, existing) {
      assert.equal(existing.id, '42');
      assert.equal(registry.articles.first.stage, 'submitting');
      writes++; applied = expected;
      throw Object.assign(new Error('lost'), { code: 'WRITE_OUTCOME_UNKNOWN' });
    },
  };
  const store = { async save(value) { validatePilotRegistry(value, config); } };
  const run = async () => {
    const report = [];
    await synchronizePilot({ config, articles, slugs: ['first'], registry, store, publisher, mode: 'apply', report, sourceCommit: 'd'.repeat(40),
      confirmPublic: async (actual, expected) => actual === url && available && expected.markdown === applied.markdown });
    return report[0].status;
  };
  assert.equal(await run(), 'failed');
  assert.equal(await run(), 'review_pending');
  assert.equal(writes, 1);
  available = true;
  assert.equal(await run(), 'published');
  assert.equal(registry.articles.first.publicUrl, url);
  assert.equal(await run(), 'already_current');
  assert.equal(writes, 1);
});

test('new registries reuse the existing state branch and do not create a branch', async () => {
  const config = setup('devto');
  let missing = false;
  const calls = [];
  const store = new GitHubRegistry(config, {
    token: 'fixture-token', repository: 'demo/site', existingBranchOnly: true,
    empty: emptyPilotRegistry, validate: validatePilotRegistry,
    fetchImpl: async (url, input) => {
      calls.push([input.method, new URL(url).pathname]);
      if (url.includes('/git/ref/') && !missing) return Response.json({ object: { sha: 'a'.repeat(40) } });
      return input.method === 'GET' ? new Response(null, { status: 404 }) : Response.json({ content: { sha: 'c'.repeat(40) } });
    },
  });
  const state = await store.load();
  await store.save(state);
  assert.equal(calls.at(-1)[0], 'PUT');
  assert.match(calls.at(-1)[1], /devto-sync-state\.json$/);
  missing = true;
  await assert.rejects(store.load(), { code: 'REGISTRY_REQUIRED' });
  await assert.rejects(store.save(state), { code: 'REGISTRY_REQUIRED' });
  assert(!calls.some(([method]) => method === 'POST'));
});

test('a new draft editor that never becomes ready releases only the unused reservation', async () => {
  const config = setup('csdn');
  const articles = plans();
  const registry = emptyPilotRegistry(config);
  const checkpoints = [];
  const report = [];
  const publisher = {
    async assertAuthor() {},
    async inventory() { return []; },
    async write() {
      assert.equal(registry.articles.first.stage, 'allocating');
      throw Object.assign(new Error('No editor controls'), { code: 'EDITOR_UNCONFIRMED' });
    },
  };
  const store = { async save(state) { validatePilotRegistry(state, config); checkpoints.push(Object.keys(state.articles)); } };
  await synchronizePilot({ config, articles, slugs: ['first'], registry, store, publisher, mode: 'draft', report, sourceCommit: 'e'.repeat(40) });
  assert.deepEqual(checkpoints, [['first'], []]);
  assert.equal(report[0].code, 'EDITOR_UNCONFIRMED');
});

test('CSDN verify can identify an exact stored draft after an unconfirmed create without writing anything', async () => {
  const config = setup('csdn');
  const articles = plans();
  const registry = emptyPilotRegistry(config);
  const prepared = preparePilotArticle(articles.get('first'), config, articles, registry);
  registry.articles.first = { id: null, stage: 'allocating', sourceUrl: prepared.sourceUrl, sourceHash: prepared.sourceHash };
  const editorUrl = 'https://editor.csdn.net/md/?articleId=42';
  const report = [];
  const publisher = {
    async assertAuthor() {},
    async inventory() { return [{ id: '42', title: prepared.title, editorUrl, draft: true }]; },
    async read() { return { id: '42', title: prepared.title, markdown: prepared.markdown, editorUrl }; },
    async write() { assert.fail('Verify must never write to CSDN'); },
  };
  const store = { async save() { assert.fail('Verify must not modify draft state'); } };
  await synchronizePilot({ config, articles, slugs: ['first'], registry, store, publisher, mode: 'verify', report, sourceCommit: 'e'.repeat(40) });
  assert.deepEqual(report, [{ slug: 'first', status: 'draft_current', id: '42', editorUrl, matchesSource: true }]);
  assert.equal(registry.articles.first.stage, 'allocating');
});

test('CSDN applies the checked draft even after an adjacent post acquires a CSDN link', async () => {
  const config = setup('csdn');
  const articles = plans();
  const registry = emptyPilotRegistry(config);
  const saved = preparePilotArticle(articles.get('first'), config, articles, registry);
  const editorUrl = 'https://editor.csdn.net/md/?articleId=42';
  const publicUrl = 'https://blog.csdn.net/author/article/details/42';
  registry.articles.first = {
    id: '42', stage: 'draft', sourceUrl: saved.sourceUrl, editorUrl,
    sourceHash: saved.sourceHash, payloadHash: payloadHash(saved),
  };
  registry.articles.second = {
    id: '43', stage: 'published', sourceUrl: 'https://blog.example/blog/second',
    publicUrl: 'https://blog.csdn.net/author/article/details/43',
  };
  assert.notEqual(preparePilotArticle(articles.get('first'), config, articles, registry).markdown, saved.markdown);
  const report = [];
  let published = false;
  const publisher = {
    async assertAuthor() {},
    async read() {
      return { id: '42', title: saved.title, markdown: saved.markdown, editorUrl, published, publicAudience: published };
    },
    async write(article, entry, { publish, onAllocated }) {
      assert.equal(article.markdown, saved.markdown);
      assert.equal(entry.id, '42');
      assert.equal(publish, true);
      assert.equal(onAllocated, undefined);
      published = true;
      return { id: '42', editorUrl, publicUrl };
    },
  };
  await synchronizePilot({
    config, articles, slugs: ['first'], registry, publisher, mode: 'apply', report, sourceCommit: 'e'.repeat(40),
    store: { async save(state) { validatePilotRegistry(state, config); } },
    async confirmPublic(url, article) {
      assert.equal(url, publicUrl);
      assert.equal(article.markdown, saved.markdown);
      return false;
    },
  });
  assert.deepEqual(report, [{ slug: 'first', id: '42', status: 'published', publicUrl }]);
});

test('CSDN publication can change the image host only when the image and article match', async () => {
  const config = setup('csdn');
  const image = color => sharp({ create: { width: 2, height: 2, channels: 3, background: color } }).png().toBuffer();
  const original = await image('red');
  const badMirror = await image('blue');
  const expected = { title: '同一篇', markdown: '## 标题\n\n![图片](https://blog.example/image.png)' };
  const current = { ...expected, markdown: expected.markdown.replace('blog.example', 'img-blog.csdnimg.cn') };
  const fetchImage = mirror => async url => new Response(url.hostname === 'blog.example' ? original : mirror, { headers: { 'content-type': 'image/png' } });
  assert.equal(await sameCsdnMedia(expected, current, config, fetchImage(original)), true);
  assert.equal(await sameCsdnMedia(expected, current, config, fetchImage(badMirror)), false);
  assert.equal(await sameCsdnMedia(expected, { ...current, markdown: current.markdown + '\n\n额外正文' }, config, fetchImage(original)), false);
});

test('CSDN media verification decodes BMP sources before comparing pixels with PNG copies', async () => {
  const config = setup('csdn');
  const bmp = Buffer.alloc(70);
  bmp.write('BM'); bmp.writeUInt32LE(54, 10); bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(2, 18); bmp.writeInt32LE(2, 22); bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28);
  bmp[54] = 255; bmp[62 + 2] = 255;
  const { bmpToPng } = await import('../src/assets.mjs');
  const expectedPng = await bmpToPng(bmp);
  const wrongPng = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'green' } }).png().toBuffer();
  const expected = { title: 'BMP 文章', markdown: '## 标题\n\n![截图][img1]\n\n[img1]: <https://blog.example/screen.bmp>' };
  const current = { title: 'BMP 文章', markdown: '## 标题\n\n![截图][img1]\n\n[img1]: <https://i-blog.csdnimg.cn/direct/screen.png>' };
  const fetchImage = mirror => async url => new Response(url.hostname === 'blog.example' ? bmp : mirror, { headers: { 'content-type': url.hostname === 'blog.example' ? 'image/bmp' : 'image/png' } });
  assert.equal(await sameCsdnMedia(expected, current, config, fetchImage(expectedPng)), true);
  assert.equal(await sameCsdnMedia(expected, current, config, fetchImage(wrongPng)), false);
});

test('CSDN daily quota restores the existing draft and stops the batch', async () => {
  const config = setup('csdn');
  const articles = plans();
  const registry = emptyPilotRegistry(config);
  const saved = preparePilotArticle(articles.get('first'), config, articles, registry);
  const entry = {
    id: '42', stage: 'draft', sourceUrl: saved.sourceUrl, editorUrl: 'https://editor.csdn.net/md/?articleId=42',
    sourceHash: saved.sourceHash, payloadHash: payloadHash(saved),
  };
  registry.articles.first = entry;
  let attempts = 0;
  const publisher = {
    async assertAuthor() {},
    async read(row) { return { id: row.id, title: saved.title, markdown: saved.markdown }; },
    async write() {
      attempts++;
      throw Object.assign(new Error('Daily post limit'), { code: 'CSDN_DAILY_LIMIT' });
    },
  };
  const report = [];
  await synchronizePilot({
    config, articles, slugs: ['first', 'second'], registry, publisher, mode: 'apply', report,
    sourceCommit: 'e'.repeat(40), store: { async save(state) { validatePilotRegistry(state, config); } },
  });
  assert.equal(attempts, 1);
  assert.equal(registry.articles.first.stage, 'draft');
  assert.equal(registry.articles.first.pending, undefined);
  assert.equal(registry.articles.second, undefined);
  assert.deepEqual(report, [{ slug: 'first', status: 'failed', code: 'CSDN_DAILY_LIMIT', id: '42' }]);
});

test('CSDN pre-submit asset timeout restores draft and recovers submitting state when creator confirms draft', async () => {
  const config = setup('csdn');
  const articles = plans();
  const registry = emptyPilotRegistry(config);
  const saved = preparePilotArticle(articles.get('first'), config, articles, registry);
  registry.articles.first = {
    id: '42', stage: 'submitting', sourceUrl: saved.sourceUrl, editorUrl: 'https://editor.csdn.net/md/?articleId=42',
    sourceHash: saved.sourceHash, payloadHash: payloadHash(saved),
    pending: { title: saved.title, markdown: saved.markdown, series: saved.series, publish: true },
  };
  let failOnce = true;
  let published = false;
  const publisher = {
    async assertAuthor() {},
    async read(row) {
      return { id: row.id, title: saved.title, markdown: saved.markdown, creatorState: published ? 'published' : 'draft', published, publicAudience: published };
    },
    async write() {
      if (failOnce) {
        failOnce = false;
        throw Object.assign(new Error('Image download did not complete.'), { code: 'ASSET_DOWNLOAD' });
      }
      published = true;
      return { id: '42', editorUrl: 'https://editor.csdn.net/md/?articleId=42', publicUrl: 'https://blog.csdn.net/author/article/details/42' };
    },
  };
  const run = async () => {
    const report = [];
    await synchronizePilot({
      config, articles, slugs: ['first'], registry, publisher, mode: 'apply', report,
      sourceCommit: 'e'.repeat(40), store: { async save(state) { validatePilotRegistry(state, config); } },
      confirmPublic: async () => published,
    });
    return report[0];
  };
  assert.deepEqual(await run(), { slug: 'first', status: 'failed', code: 'ASSET_DOWNLOAD', id: '42' });
  assert.equal(registry.articles.first.stage, 'draft');
  assert.equal(registry.articles.first.pending, undefined);
  assert.deepEqual(await run(), { slug: 'first', id: '42', status: 'published', publicUrl: 'https://blog.csdn.net/author/article/details/42' });
  assert.equal(registry.articles.first.stage, 'published');
});
