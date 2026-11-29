import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { readOwnArticles } from '../../src/author-list.mjs';

const profile = 'https://www.zhihu.com/people/owner/posts';
const article = (id, author = 'owner') => ({ id, title: 'title-' + id, author: { url_token: author } });

test('profile and API gates classify denials before allocation and require complete, owned pagination', async () => {
  const browser = await chromium.launch();
  try {
    for (const scenario of ['paged', 'login', 'challenge', 'me403', 'list429', 'wrongOwner', 'ambiguous', 'emptyPage']) {
      const context = await browser.newContext();
      const calls = [], events = [];
      try {
        await context.route('**/*', route => {
          const url = new URL(route.request().url());
          calls.push(url.pathname);
          assert.equal(route.request().method(), 'GET');
          if (url.pathname === '/people/owner/posts') {
            if (scenario === 'login') return route.fulfill({ status: 302, headers: { location: '/signin?secret=fixture-signature' } });
            return route.fulfill({ contentType: 'text/html; charset=utf-8', body: scenario === 'challenge' ? '<title>安全验证</title>' : '<title>Profile</title>' });
          }
          if (url.pathname === '/signin') return route.fulfill({ contentType: 'text/html', body: '<title>Login</title>' });
          if (url.pathname === '/api/v4/me') return route.fulfill({ status: scenario === 'me403' ? 403 : 200, json: { url_token: 'owner' } });
          assert.equal(url.pathname, '/api/v4/members/owner/articles');
          if (scenario === 'list429') return route.fulfill({ status: 429, body: 'fixture-signature' });
          const second = url.searchParams.get('offset') === '1';
          const row = article(second && scenario !== 'ambiguous' ? '33002' : '33001', scenario === 'wrongOwner' ? 'other' : 'owner');
          return route.fulfill({ json: { data: scenario === 'emptyPage' ? [] : [row], paging: { is_end: second } } });
        });
        const lookup = readOwnArticles(context, 'owner', profile, { log: event => events.push(event) });
        if (scenario === 'paged') {
          assert.deepEqual((await lookup).map(item => item.id), ['33001', '33002']);
          assert.deepEqual(events.filter(event => event.phase === 'author.articles' && event.event === 'end').map(event => event.offset), [0, 1]);
        } else {
          const code = { login: 'AUTH_REQUIRED', challenge: 'AUTH_REQUIRED', me403: 'AUTH_REQUIRED', list429: 'WEBSITE_RATE_LIMITED', wrongOwner: 'AUTHOR_MISMATCH', ambiguous: 'AUTHOR_LIST_UNAVAILABLE', emptyPage: 'AUTHOR_LIST_UNAVAILABLE' }[scenario];
          await assert.rejects(lookup, { code });
          if (['login', 'challenge'].includes(scenario)) assert.ok(!calls.includes('/api/v4/me'));
          if (scenario === 'me403') assert.ok(!calls.includes('/api/v4/members/owner/articles'));
        }
        assert.ok(!JSON.stringify(events).includes('fixture-signature'));
        assert.equal(events.at(-1).phase, 'author.page.close');
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
});
