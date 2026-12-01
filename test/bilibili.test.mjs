import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateBilibiliConfig, emptyBilibiliRegistry, validateBilibiliRegistry, effectiveBilibiliConfig, renderBilibiliArticle, bilibiliImageUrl, bilibiliClipboardHtml, compareBilibiliArticle, comparePublishedBilibiliArticle, normalizeBilibiliHtml } from '../src/bilibili.mjs';
import { synchronizeBilibili, bilibiliContentHash } from '../src/bilibili-sync.mjs';
import { exactJson, allocatedId, bilibiliInventory, BilibiliEditor } from '../src/bilibili-browser.mjs';
import { readStorageState } from '../src/browser.mjs';
import { redactImageUrls } from '../src/core.mjs';
import { actionInputs } from '../src/action.mjs';

const config = () => ({ version: 1, platform: 'bilibili', blogUrl: 'https://blog.example', authorMid: '12345', assetHosts: [], columns: {}, articles: { intro: { enabled: true, published: false } }, newArticles: { enabled: false, stateBranch: 'dev/bilibili-state', stateFile: 'bilibili-state.json' } });
const article = (slug = 'intro') => ({ slug, data: { title: '测试文章', description: '副标题', series: 'test', seriesOrder: 0 }, body: '## 章节\n\n代码 `call()` 和 [链接](https://example.com/)\n\n```js\nconst x = 1;\n```\n\n| 名称 | 内容 |\n|---|---|\n| A | [B](https://example.com/b) |', sourceHash: 'a'.repeat(64), sourcePath: '/fixture/posts/intro.md' });

test('an explicit Bilibili batch preserves its order and cannot select the same article twice', () => {
  assert.equal(actionInputs({ SYNC_PLATFORM: 'bilibili', SYNC_ARTICLE: 'intro,follow-up' }).article, 'intro,follow-up');
  assert.throws(() => actionInputs({ SYNC_PLATFORM: 'bilibili', SYNC_ARTICLE: 'intro,intro' }), { code: 'ARGUMENT_INVALID' });
  assert.throws(() => actionInputs({ SYNC_PLATFORM: 'bilibili', SYNC_ARTICLE: 'all,intro' }), { code: 'ARGUMENT_INVALID' });
  assert.throws(() => actionInputs({ SYNC_PLATFORM: 'zhihu', SYNC_ARTICLE: 'intro,follow-up' }), { code: 'ARGUMENT_INVALID' });
});

test('a gray code mark retains its nested authored emphasis', () => {
  const title = '原样';
  const expected = '<p><strong><span style="background-color: rgb(241, 242, 243)">LastExit</span></strong></p>';
  const actual = '<p><span style="background: linear-gradient(transparent 50%, var(--Ga1) 50%);"><strong data-eva3-scoped>LastExit</strong></span></p>';
  assert.equal(compareBilibiliArticle({ title, html: expected }, { title, html: actual }).ok, true);
  const publicMark = '<p><strong style="background:linear-gradient(transparent 50%, var(--Ga1, #F1F2F3) 50%);color:;">LastExit</strong></p>';
  assert.equal(compareBilibiliArticle({ title, html: expected }, { title, html: publicMark }).ok, true);
  assert.equal(compareBilibiliArticle({ title, html: expected }, { title, html: actual.replace(/<\/?strong[^>]*>/g, '') }).ok, false);
});

test('public Bilibili responsive image addresses preserve their native CDN identity', () => {
  const source = '//i0.hdslb.com/bfs/new_dyn/fixture.png@1192w.webp';
  assert.equal(bilibiliImageUrl(source), 'https://i0.hdslb.com/bfs/new_dyn/fixture.png');
  assert.equal(bilibiliImageUrl('//external.example/bfs/new_dyn/fixture.png'), null);
});

test('Bilibili public images can move between first-party CDN shards', () => {
  const original = 'https://i0.hdslb.com/bfs/new_dyn/diagram.png';
  const publicPage = 'https://www.bilibili.com/opus/42';
  const expected = { title: '图片', html: '<p><img src="' + original + '"></p>' };
  const compare = src => comparePublishedBilibiliArticle(expected, {
    ...expected, publicUrl: publicPage, html: expected.html.replace(original, src), imagesLoaded: true,
  });
  assert.equal(compare('//i2.hdslb.com/bfs/new_dyn/diagram.png@1192w.webp').ok, true);
  assert.equal(compare('//i2.hdslb.com/bfs/new_dyn/different.png').ok, false);
  assert.equal(compare('//other.hdslb.com/bfs/new_dyn/diagram.png').ok, false);
});

test('Bilibili rendering keeps adjacent lists separate and keeps one authored navigation link', () => {
  const c = config();
  c.articles.first = { id: '42', enabled: true, published: true, publicUrl: 'https://www.bilibili.com/opus/4200' };
  const first = article('first'), second = article();
  second.data.seriesOrder = 1;
  second.body = '[上一篇](/blog/first)\n\n<ul><li>甲</li></ul><ul><li>乙</li></ul>';
  const prepared = renderBilibiliArticle(second, c, new Map([['first', first], [second.slug, second]]));
  assert.equal(prepared.html.split(c.articles.first.publicUrl).length - 1, 1);
  assert.match(prepared.html, /<\/ul>\s*<hr>\s*<ul>/);
});

test('a body reference does not suppress the explicit next Bilibili navigation link', () => {
  const c = config();
  c.articles.second = { id: '42', enabled: true, published: true, publicUrl: 'https://www.bilibili.com/opus/4200' };
  const first = article(), second = article('second');
  second.data.seriesOrder = 1;
  const posts = new Map([[first.slug, first], [second.slug, second]]);
  first.body = '进度见 [0x01](/blog/second)。';
  const prepared = renderBilibiliArticle(first, c, posts);
  assert.equal(prepared.html.split(c.articles.second.publicUrl).length - 1, 2);
  assert.match(prepared.html, /下一篇：/);
  first.body = '[下一篇：第二章](/blog/second)';
  const authored = renderBilibiliArticle(first, c, posts);
  assert.equal(authored.html.split(c.articles.second.publicUrl).length - 1, 1);
});

test('an unpublished immediate neighbor is not replaced with a different chapter', () => {
  const c = config();
  c.articles.first = { id: '42', enabled: true, published: true, publicUrl: 'https://www.bilibili.com/opus/4200' };
  c.articles.middle = { enabled: true, published: false };
  const first = article('first'), middle = article('middle'), third = article();
  middle.data.seriesOrder = 1;
  third.data.seriesOrder = 2;
  const prepared = renderBilibiliArticle(third, c, new Map([['first', first], ['middle', middle], [third.slug, third]]));
  assert.doesNotMatch(prepared.html, /bilibili\.com\/opus\/4200/);
});

test('a stripped external link retains its label and address as visible copyable text', () => {
  const c = config(), source = article();
  c.articles.intro.plainLinks = ['https://example.com/'];
  const prepared = renderBilibiliArticle(source, validateBilibiliConfig(c), new Map([[source.slug, source]]));
  assert.match(prepared.html, /链接（<span[^>]*>https:\/\/example\.com\/<\/span>）/);
  assert.doesNotMatch(prepared.html, /href="https:\/\/example\.com\/"/);
  assert.match(prepared.html, /href="https:\/\/example\.com\/b"/);
  c.articles.intro.plainLinks = ['file:///secret'];
  assert.throws(() => validateBilibiliConfig(c), { code: 'CONFIG_INVALID' });
});

test('Bilibili configuration, owner and stable URL boundaries are explicit', () => {
  assert.doesNotThrow(() => validateBilibiliConfig(config()));
  for (const bad of [{ authorMid: 12345 }, { platform: 'zhihu' }, { articles: { intro: { enabled: true, published: true, id: '42', publicUrl: 'https://evil.example/opus/42' } } }]) assert.throws(() => validateBilibiliConfig({ ...config(), ...bad }));
  const value = emptyBilibiliRegistry(config());
  assert.throws(() => validateBilibiliRegistry({ ...value, platform: 'zhihu' }, config()));
  value.articles.intro = { id: '42', stage: 'review_pending', sourceUrl: 'https://blog.example/blog/intro', images: { ['b'.repeat(64)]: 'https://article.biliimg.com/bfs/article/abcd.png?token=secret' } };
  assert.throws(() => validateBilibiliRegistry(value, config()), { code: 'REGISTRY_INVALID' });
  assert.equal(bilibiliImageUrl('http://article.biliimg.com/bfs/article/abcd.png?token=secret'), 'https://article.biliimg.com/bfs/article/abcd.png');
  assert.equal(bilibiliImageUrl('https://hdslb.com.evil.example/bfs/article/abcd.png'), null);
});

test('Bilibili renderer preserves subtitles, code, links, table values and same-platform navigation', () => {
  const c = config(), first = article(), next = { ...article('next'), data: { ...article().data, title: '下一篇', seriesOrder: 1 } };
  c.articles.next = { id: '43', enabled: false, published: true, publicUrl: 'https://www.bilibili.com/read/cv43' };
  const result = renderBilibiliArticle(first, c, new Map([['intro', first], ['next', next]]));
  assert.match(result.html, /<blockquote><p>副标题/); assert.match(result.html, /<pre><code class="language-js">const x = 1;/);
  assert.match(result.html, /https:\/\/example.com\/b/); assert.doesNotMatch(result.html, /<table/);
  assert.match(result.html, /https:\/\/www.bilibili.com\/read\/cv43/); assert.doesNotMatch(result.html, /zhihu\.com/);
  assert.equal(compareBilibiliArticle(result, result).ok, true);
  assert.equal(compareBilibiliArticle(result, { ...result, html: result.html.replace('call()', 'lost()') }).ok, false);
  assert.throws(() => renderBilibiliArticle({ ...first, data: { ...first.data, title: '长'.repeat(41) } }, c, new Map()), { code: 'TITLE_TOO_LONG' });
});

test('discovery respects Bilibili opt-out and disabled bindings independently of Zhihu', () => {
  const c = config(); c.newArticles.enabled = true;
  c.articles.intro.enabled = false;
  const effective = effectiveBilibiliConfig(c, emptyBilibiliRegistry(c), new Map([['intro', article()], ['no', { data: { bilibili: false } }], ['yes', { data: { zhihu: false } }]]));
  assert.equal(effective.articles.intro.enabled, false); assert.equal(effective.articles.no, undefined); assert.equal(effective.articles.yes.enabled, true);
});

test('large IDs never pass through imprecise JSON numbers', () => {
  const data = exactJson('{"code":0,"data":{"id":1234567890123456789},"note":"1234567890123456789"}');
  assert.equal(allocatedId(data), '1234567890123456789'); assert.equal(data.note, '1234567890123456789');
  assert.equal(allocatedId({ code: 0, data: { id: 1234567890123456789 } }), null);
  assert.equal(allocatedId(exactJson('{"code":0,"data":{"article_id":1234567890123456789}}')), '1234567890123456789');
});

test('native clipboard images retain uploaded identity and explicit captions', () => {
  const url = 'https://i0.hdslb.com/bfs/new_dyn/abcd.png';
  const source = `<figure><img src="${url}" alt="图"><figcaption>图注 &amp; 文字</figcaption></figure>`;
  const clipboard = bilibiliClipboardHtml(source);
  assert.match(clipboard, /data-eva-image="enhanced"/);
  assert.match(clipboard, /data-url="https:\/\/i0\.hdslb\.com\/bfs\/new_dyn\/abcd\.png"/);
  assert.doesNotMatch(clipboard, /figcaption/);
  assert.equal(compareBilibiliArticle({ title: '图', html: source }, { title: '图', html: clipboard }).ok, true);
  assert.match(bilibiliClipboardHtml(`<img src="${url}" alt="仅替代文字">`), /alt="\[图片\]"/);
  for (const caption of ['长'.repeat(101), '😀'.repeat(51), '<strong>格式</strong>']) {
    assert.throws(() => bilibiliClipboardHtml(`<figure><img src="${url}"><figcaption>${caption}</figcaption></figure>`), { code: 'UNSUPPORTED_CAPTION_FORMAT' });
  }
  assert.throws(() => bilibiliClipboardHtml('<img src="https://asset.invalid/asset-0">'), { code: 'ASSET_NOT_UPLOADED' });
});

test('actual website inventories require complete pagination metadata', () => {
  assert.deepEqual(bilibiliInventory({ code: 0, artlist: { articles: [], page: { total: 0 } } }, 'article'), { articles: [], total: 0 });
  assert.deepEqual(bilibiliInventory({ code: 0, artlist: null }, 'draft'), { articles: [], total: 0 });
  assert.deepEqual(bilibiliInventory({ code: 0, artlist: { drafts: [{ id: 42 }], page: { total: 1 } } }, 'draft'), { articles: [{ id: 42 }], total: 1 });
  for (const data of [{ code: 0, artlist: null }, { code: 0, artlist: { articles: [] } }, { code: -101, artlist: { articles: [], page: { total: 0 } } }]) {
    assert.throws(() => bilibiliInventory(data, 'article'), { code: 'ARTICLE_LIST_UNCONFIRMED' });
  }
});

test('native editor decoration is ignored while authored content and actual images remain checked', () => {
  const html = '<p><code>call()</code></p><pre><code>one\n  two</code></pre>';
  const actual = '<p><span style="background: linear-gradient(transparent 50%, var(--Ga1) 50%);">call()</span><img class="ProseMirror-separator"></p><pre><span class="eva3-code-block-line-number">1\n2</span><code>one\n  two</code></pre>';
  assert.equal(compareBilibiliArticle({ title: '代码', html }, { title: '代码', html: actual }).ok, true);
  assert.equal(bilibiliContentHash({ title: '代码', html }), bilibiliContentHash({ title: '代码', html: actual }));
  const realImage = '<img class="ProseMirror-separator" src="https://i0.hdslb.com/bfs/new_dyn/abcd.png">';
  assert.match(normalizeBilibiliHtml(realImage), /abcd\.png/);
  assert.equal(compareBilibiliArticle({ title: '代码', html }, { title: '代码', html: actual + realImage }).ok, false);
  assert.equal(compareBilibiliArticle({ title: '代码', html }, { title: '代码', html: actual.replace('call()', 'lost()') }).ok, false);
});

test('a modern draft ID alone never becomes an invented public URL', async () => {
  const editor = new BilibiliEditor({ async newPage() { throw new Error('No public URL was confirmed'); } });
  assert.equal(await editor.readPublished({ id: '386062' }, '12345'), null);
});

test('Bilibili image signatures never survive JSON or HTML report redaction', () => {
  const value = { html: '<img src="https://article.biliimg.com/bfs/article/abcd.png?token=private-secret&amp;expires=1">' };
  const result = JSON.stringify(redactImageUrls(value));
  assert.ok(!result.includes('private-secret')); assert.ok(!result.includes('expires='));
});

test('platform selection never accepts another platform session', async () => {
  assert.equal(actionInputs({ SYNC_PLATFORM: 'bilibili', SYNC_MODE: 'draft' }).platform, 'bilibili');
  assert.throws(() => actionInputs({ SYNC_MODE: 'draft' }), { code: 'ARGUMENT_INVALID' });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bilibili-auth-test-'));
  const file = path.join(root, 'state.json');
  await fs.writeFile(file, JSON.stringify({ cookies: [{ domain: '.zhihu.com' }], origins: [] }));
  await assert.rejects(readStorageState(file, 'bilibili'), { code: 'AUTH_STATE_INVALID' });
});

async function fixture(mode = 'draft') {
  const c = config(), source = article();
  const articles = new Map([['intro', source]]), registry = emptyBilibiliRegistry(c), saved = [];
  const prepared = renderBilibiliArticle(source, c, articles);
  const state = { allocations: 0, submissions: 0, writes: 0, published: null };
  const editor = {
    async assertAuthor() {}, async assertNoDuplicate() {},
    async createDraft(prepared, persist) { state.allocations++; await persist('42'); },
    async writeDraft(prepared) { state.writes++; return prepared; }, async readDraft() { return prepared; },
    async readPublished() { return state.published; },
    async findPublishedCandidate() { return state.published?.publicUrl; },
    async inspectUncertainPublication() { return { matches: state.published ? [{ publicUrl: state.published.publicUrl }] : [] }; },
    async submit(entry, prepared, persist) { await persist(); state.submissions++; },
  };
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'bilibili-flow-test-'));
  const inputs = { config: c, registry, store: { async save(value) { validateBilibiliRegistry(value, c); saved.push(structuredClone(value)); } }, articles, items: [{ prepared, assets: [] }], mode, editor, output, sourceCommit: 'b'.repeat(40), report: { articles: [] } };
  return { inputs, state, saved, prepared };
}

test('draft reruns reuse one ID and do not publish', async () => {
  const f = await fixture(); await synchronizeBilibili(f.inputs); f.inputs.report.articles = []; await synchronizeBilibili(f.inputs);
  assert.equal(f.state.allocations, 1); assert.equal(f.state.submissions, 0); assert.equal(f.inputs.registry.articles.intro.id, '42');
  assert.equal(f.saved[0].articles.intro.stage, 'allocating'); assert.equal(f.inputs.report.articles[0].status, 'draft_saved');
});

test('readback preserves the saved rendering and submission updates links that became public', async () => {
  const f = await fixture();
  const neighbor = article('neighbor');
  neighbor.data.seriesOrder = 1;
  f.inputs.articles.set('neighbor', neighbor);
  f.inputs.config.articles.neighbor = { enabled: true, published: false };
  await synchronizeBilibili(f.inputs);
  assert.deepEqual(f.inputs.registry.articles.intro.renderedLinks, {});
  f.inputs.registry.articles.neighbor = { id: '43', stage: 'published', sourceUrl: 'https://blog.example/blog/neighbor', publicUrl: 'https://www.bilibili.com/opus/4300', images: {} };
  f.inputs.mode = 'verify';
  f.inputs.report.articles = [];
  await synchronizeBilibili(f.inputs);
  assert.equal(f.inputs.report.articles[0].status, 'draft_current');
  f.inputs.report.articles = [];
  f.inputs.mode = 'apply';
  f.inputs.editor.submit = async (entry, prepared, persist) => {
    assert.equal(entry.id, '42');
    assert.equal(bilibiliContentHash(prepared), entry.renderHash);
    assert.match(prepared.html, /bilibili\.com\/opus\/4300/);
    await persist();
    f.state.submissions++;
  };
  await synchronizeBilibili(f.inputs);
  assert.equal(f.state.writes, 2);
  assert.equal(f.state.submissions, 1);
  assert.equal(f.inputs.registry.articles.intro.stage, 'review_pending');
});

test('a freshly accepted publication can supply verified links to the next article', async () => {
  const f = await fixture('apply');
  f.inputs.editor.submit = async (_entry, prepared, persist) => {
    await persist();
    f.state.submissions++;
    f.state.published = { ...prepared, publicUrl: 'https://www.bilibili.com/opus/4200' };
    return { publicUrl: f.state.published.publicUrl };
  };
  await synchronizeBilibili(f.inputs);
  assert.equal(f.state.submissions, 1);
  assert.equal(f.inputs.registry.articles.intro.stage, 'published');
  assert.equal(f.inputs.report.articles[0].status, 'published');
});

test('pending review does not resubmit, and reconciliation records a confirmed public article', async () => {
  const f = await fixture('apply'); await synchronizeBilibili(f.inputs);
  assert.equal(f.inputs.registry.articles.intro.stage, 'review_pending'); assert.equal(f.state.submissions, 1);
  f.inputs.report.articles = []; await synchronizeBilibili(f.inputs); assert.equal(f.state.submissions, 1);
  f.state.published = { ...f.prepared, publicUrl: 'https://www.bilibili.com/read/cv42' };
  f.inputs.mode = 'reconcile';
  f.inputs.report.articles = []; await synchronizeBilibili(f.inputs);
  assert.equal(f.inputs.registry.articles.intro.stage, 'published'); assert.equal(f.inputs.report.articles[0].status, 'already_current');
  assert.equal(f.state.submissions, 1); assert.equal(f.inputs.registry.articles.intro.renderHash, bilibiliContentHash(f.prepared));
});

test('public opus verification accounts for known controls and display-only external URLs', () => {
  const expected = { title: '示例', html: '<p><code>INSTALL.md</code> <a href="https://github.com/owner/repo">仓库</a> <a href="https://blog.example/post">原文</a></p><pre><code>literal</code></pre>' };
  const publicUrl = 'https://www.bilibili.com/opus/42';
  const html = '<p><span style="background:linear-gradient(transparent 50%, var(--Ga1, #F1F2F3) 50%);color:;">INSTALL.md</span> <a class="opus-text-rich-hl link" href="https://www.bilibili.com/york/link-middle-page?rid=42&amp;redirect_url=https%3A%2F%2Fgithub.com%2Fowner%2Frepo">仓库</a> <span style="background:;color:;">https://blog.example/post</span></p><div class="code-block-container opus-para-code"><span>复制代码</span><pre class="code-block-code"><code>literal</code></pre></div>';
  const compare = body => comparePublishedBilibiliArticle(expected, { title: '示例', publicUrl, html: body });
  assert.equal(compare(html).ok, true);
  assert.deepEqual(compare(html).plainLinks, ['https://blog.example/post']);
  assert.equal(compare(html.replace('blog.example/post', 'blog.example/unrelated')).ok, false);
  assert.equal(compare(html.replace('literal', 'different')).ok, false);
});

test('Bilibili adds analytics to Opus links without changing the destination', () => {
  const target = 'https://www.bilibili.com/opus/41';
  const expected = { title: '顺序', html: `<p><a href="${target}">上一篇</a></p>` };
  const actual = { ...expected, publicUrl: 'https://www.bilibili.com/opus/42', html: `<p><a href="${target}?spm_id_from=333.1369.0.0">上一篇</a></p>` };
  assert.equal(comparePublishedBilibiliArticle(expected, actual).ok, true);
  assert.equal(comparePublishedBilibiliArticle(expected, { ...actual, html: actual.html.replace('/opus/41', '/opus/44') }).ok, false);
});

test('uncertain allocation and submit outcomes never create or submit twice', async () => {
  const f = await fixture('apply');
  f.inputs.editor.submit = async (entry, prepared, persist) => { await persist(); throw new Error('connection lost'); };
  await synchronizeBilibili(f.inputs); assert.equal(f.inputs.registry.articles.intro.stage, 'submitting');
  f.inputs.report.articles = []; await synchronizeBilibili(f.inputs); assert.equal(f.state.allocations, 1); assert.equal(f.state.writes, 1);
  f.inputs.registry.articles.intro = { id: null, stage: 'allocating', sourceUrl: 'https://blog.example/blog/intro' };
  f.inputs.report.articles = []; await synchronizeBilibili(f.inputs); assert.equal(f.state.allocations, 1); assert.equal(f.inputs.report.articles[0].code, 'CREATE_OUTCOME_UNKNOWN');
});

test('verify never allocates, writes, submits or persists state', async () => {
  const f = await fixture('verify'); await synchronizeBilibili(f.inputs);
  assert.equal(f.state.allocations + f.state.writes + f.state.submissions, 0); assert.equal(f.saved.length, 0);
});

test('an existing article keeps one public ID and a newer deployment waits for the pending edit', async () => {
  const f = await fixture('apply');
  const { inputs, state, prepared } = f;
  const url = 'https://www.bilibili.com/opus/4200';
  const entry = inputs.registry.articles.intro = {
    id: '42', stage: 'published', publicUrl: url, sourceUrl: 'https://blog.example/blog/intro',
    sourceHash: prepared.sourceHash, renderHash: bilibiliContentHash(prepared), renderedLinks: {},
  };
  const original = { ...prepared, publicUrl: url };
  state.published = original;
  const post = inputs.articles.get('intro');
  post.body += '\n\n第一轮改稿。';
  post.sourceHash = 'c'.repeat(64);
  let submitted;
  inputs.editor.updatePublished = async (owned, publicCopy, replacement, assets, onImage, directory, beforeSubmit) => {
    assert.equal(owned.id, '42');
    assert.equal(owned.publicUrl, url);
    assert.equal(publicCopy, state.published);
    await beforeSubmit(replacement);
    assert.equal(owned.stage, 'submitting');
    assert.equal(owned.pending.html, replacement.html);
    state.submissions++;
    submitted = { ...replacement, publicUrl: url };
    return replacement;
  };
  await synchronizeBilibili(inputs);
  assert.equal(entry.stage, 'review_pending');
  assert.equal(state.submissions, 1);
  post.body += '\n\n第二轮改稿。';
  post.sourceHash = 'd'.repeat(64);
  inputs.report.articles = [];
  await synchronizeBilibili(inputs);
  assert.equal(state.submissions, 1);
  assert.equal(inputs.report.articles[0].status, 'review_pending');
  state.published = submitted;
  inputs.report.articles = [];
  await synchronizeBilibili(inputs);
  assert.equal(state.submissions, 2);
  assert.match(entry.pending.html, /第二轮改稿/);
  state.published = submitted;
  inputs.report.articles = [];
  await synchronizeBilibili(inputs);
  assert.equal(entry.stage, 'published');
  assert.equal(entry.pending, undefined);
  assert.equal(entry.publicUrl, url);
  assert.equal(state.allocations + state.writes, 0);
  assert.equal(state.submissions, 2);
});

test('the first review check that confirms a new chapter backfills its published neighbor', async () => {
  const f = await fixture('apply');
  const { inputs, state, prepared } = f;
  const oldUrl = 'https://www.bilibili.com/opus/4200', newUrl = 'https://www.bilibili.com/opus/4300';
  const neighbor = article('neighbor');
  neighbor.data.title = '后续章节'; neighbor.data.seriesOrder = 1;
  inputs.config.articles.neighbor = { enabled: true, published: false };
  inputs.articles.set(neighbor.slug, neighbor);
  const newPost = renderBilibiliArticle(neighbor, inputs.config, inputs.articles);
  inputs.items.push({ prepared: newPost, assets: [] });
  inputs.all = true;
  inputs.registry.articles.intro = {
    id: '42', stage: 'published', publicUrl: oldUrl, sourceUrl: 'https://blog.example/blog/intro',
    sourceHash: prepared.sourceHash, renderHash: bilibiliContentHash(prepared), renderedLinks: {},
  };
  inputs.registry.articles.neighbor = {
    id: '43', stage: 'review_pending', sourceUrl: 'https://blog.example/blog/neighbor',
    sourceHash: newPost.sourceHash, renderHash: bilibiliContentHash(newPost), renderedLinks: {},
    pending: { title: newPost.title, html: newPost.html },
  };
  let newPublication = null;
  let olderPublication = { ...prepared, publicUrl: oldUrl };
  inputs.editor.findPublishedCandidate = async () => newPublication?.publicUrl;
  inputs.editor.readPublished = async entry => entry.id === '42' ? olderPublication : newPublication;
  const updated = [];
  inputs.editor.updatePublished = async (entry, published, expected, assets, onImage, directory, beforeSubmit) => {
    await beforeSubmit(expected);
    updated.push(entry.id);
    if (entry.id === '42') {
      assert.match(expected.html, /下一篇[^<]+/);
      assert.match(expected.html, /opus\/4300/);
      olderPublication = { ...expected, publicUrl: oldUrl };
    } else {
      // An immediately adjacent previously published chapter is also checked.
      newPublication = { ...expected, publicUrl: newUrl };
    }
    return expected;
  };
  await synchronizeBilibili(inputs);
  assert.deepEqual(updated, []);
  newPublication = { ...newPost, publicUrl: newUrl };
  await synchronizeBilibili(inputs);
  assert.deepEqual(updated, ['43', '42']);
  assert.equal(inputs.registry.articles.intro.renderedLinks.neighbor, newUrl);
  assert.equal(inputs.registry.articles.intro.publicUrl, oldUrl);
  assert.equal(state.allocations + state.writes + state.submissions, 0);
});
