import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readOwnArticles } from '../src/author-list.mjs';
import { closeBrowser } from '../src/browser-timeout.mjs';

const origin = 'https://www.zhihu.com';
const profile = origin + '/people/owner/posts';
const pending = () => new Promise(() => {});

function fixture(overrides = {}) {
  const events = [];
  const page = Object.assign(new EventEmitter(), {
    goto: async () => ({ url: () => profile, status: () => 200 }),
    waitForLoadState: async () => {},
    url: () => profile,
    evaluate: async (_fn, arg) => {
      if (!arg) return { url: profile };
      if (arg.identity) return { status: 200, url: origin + arg.pathname, author: 'owner' };
      return { status: 200, url: origin + arg.pathname, end: true, articles: [] };
    },
    close: async () => {},
  }, overrides);
  const run = (limits = {}) => readOwnArticles({ newPage: async () => page }, 'owner', profile,
    { totalMs: 1500, requestMs: 500, navigationMs: 500, closeMs: 250, log: event => events.push(event), ...limits });
  return { page, events, run };
}

test('a hung renderer and a hung page close have independent Node deadlines', async () => {
  const f = fixture({ close: pending });
  const evaluate = f.page.evaluate;
  f.page.evaluate = (fn, arg) => arg?.identity ? pending() : evaluate(fn, arg);
  await assert.rejects(f.run({ requestMs: 20, closeMs: 20 }),
    error => error.code === 'AUTHOR_LIST_UNAVAILABLE' && error.diagnostic.phase === 'author.me' && error.diagnostic.timedOut);
  assert.deepEqual(f.events.filter(event => event.event === 'failed').map(event => event.phase), ['author.me', 'author.page.close']);
  const g = fixture({ close: pending });
  await assert.rejects(g.run({ closeMs: 20 }), error => error.diagnostic.phase === 'author.page.close');
});

test('HTTP denials keep their code across cleanup failure and never log query strings or opaque redirect paths', async () => {
  const f = fixture({ goto: async () => ({ url: () => origin + '/account/unhuman/private-path?signature=private-query', status: () => 403 }), close: pending });
  await assert.rejects(f.run({ closeMs: 10 }), error => error.code === 'AUTH_REQUIRED' && error.diagnostic.httpStatus === 403);
  assert.ok(!JSON.stringify(f.events).includes('private'));
  assert.ok(!f.events.some(event => event.phase === 'author.me'));
});

test('a budget shared across nonterminal pages bounds the whole lookup', async () => {
  const f = fixture();
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, arg) => {
    if (!arg || arg.identity) return evaluate(fn, arg);
    const offset = Number(new URLSearchParams(arg.query).get('offset'));
    await new Promise(resolve => setTimeout(resolve, 20));
    return { url: origin + arg.pathname, status: 200, end: false, articles: [{ id: String(10000 + offset), title: 'Title', author: 'owner' }] };
  };
  await assert.rejects(f.run({ totalMs: 100 }), error => error.code === 'AUTHOR_LIST_UNAVAILABLE' && error.diagnostic.timedOut);
  const pages = f.events.filter(event => event.phase === 'author.articles' && event.event === 'start');
  assert.ok(pages.length > 0 && pages.length < 50);
  assert.equal(f.events.at(-1).phase, 'author.page.close');
});

test('browser shutdown rejects a stalled transport and records only sanitized diagnostics', async () => {
  const events = [];
  await assert.rejects(closeBrowser({ close: pending }, { timeoutMs: 10, log: e => events.push(e) }),
    error => error.code === 'BROWSER_CLOSE_FAILED' && error.diagnostic.timedOut);
  assert.deepEqual(events.map(event => event.event), ['start', 'failed']);
});
