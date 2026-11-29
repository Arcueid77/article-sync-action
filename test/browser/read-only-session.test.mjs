import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { launchSession } from '../../src/browser.mjs';

const editPath = '/p/12345/edit';
const draftPath = '/api/articles/12345/draft';
const createPath = '/api/articles/drafts';
const auth = JSON.stringify({
  cookies: [{ name: 'fixture_session', value: 'fixture', domain: '.zhihu.com', path: '/' }],
  origins: [],
});

test('verify blocks editor autosave and draft creation while preserving reads', async () => {
  const observedWrites = [];
  const server = createServer((request, response) => {
    if (request.url === editPath) {
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(`<!doctype html><meta charset="utf-8"><script>
        async function send(url, method) {
          try {
            const response = await fetch(url, { method });
            return response.status;
          } catch {
            return 'blocked';
          }
        }
        Promise.all([
          send('${draftPath}', 'GET'),
          send('${draftPath}', 'PATCH'),
          send('${createPath}', 'POST'),
        ]).then(results => { window.results = results; });
      </script>`);
      return;
    }
    if (['PATCH', 'POST'].includes(request.method)) observedWrites.push(request.method + ' ' + request.url);
    response.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const editUrl = 'http://127.0.0.1:' + server.address().port + editPath;
  try {
    for (const readOnly of [true, false]) {
      const { browser, context } = await launchSession(undefined, { serialized: auth, readOnly });
      try {
        const page = await context.newPage();
        await page.goto(editUrl);
        await page.waitForFunction(() => Array.isArray(window.results));
        const results = await page.evaluate(() => window.results);
        if (readOnly) {
          assert.deepEqual(results, [200, 'blocked', 'blocked']);
          assert.deepEqual(observedWrites, []);
        } else {
          assert.deepEqual(results, [200, 200, 200]);
          assert.deepEqual(observedWrites.sort(), ['PATCH ' + draftPath, 'POST ' + createPath]);
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
