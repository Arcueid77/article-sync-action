import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright';
import { BilibiliEditor } from '../../src/bilibili-browser.mjs';
import { escapeHtml } from '../../src/core.mjs';

const html = '<blockquote><p>副标题</p></blockquote><h2>章节</h2><p><strong>加粗</strong> <code>call()</code> <a href="https://example.com/">原文</a></p><pre><code>one\n  two</code></pre><ul><li>条目</li></ul>';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
const cdn = 'https://article.biliimg.com/bfs/article/abcd.png';
async function fixture(t, options = {}) {
  const state = { id: '42', title: '', html: '', saves: 0, uploads: 0, submits: 0 };
  const server = http.createServer(async (request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.url === '/nav') { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ code: 0, data: { mid: options.mid ?? 12345, isLogin: true } })); return; }
    if (request.url.startsWith('/x/article/creative/article/list')) { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ code: 0, data: { articles: options.duplicate ? [{ title: '测试文章' }] : [], page: { count: options.duplicate ? 1 : 0 } } })); return; }
    if (request.url.startsWith('/x/article/creative/draft/list')) { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ code: 0, data: { drafts: [], page: { count: 0 } } })); return; }
    if (request.url === '/x/article/creative/draft/addupdate') {
      let raw = ''; for await (const part of request) raw += part;
      const input = JSON.parse(raw); state.title = input.title; state.html = options.corruptSave ? input.html.replace('  two', 'two') : input.html; state.saves++;
      response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ code: 0, data: { aid: 42 } })); return;
    }
    if (request.url === '/upload') { for await (const part of request) { /* consume native file upload */ } state.uploads++; response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ code: 0, data: { image_url: cdn } })); return; }
    if (request.url.startsWith('/platform/upload/text')) {
      response.end(`<!doctype html><meta charset="utf-8"><textarea placeholder="请输入标题">${escapeHtml(state.title)}</textarea><div class="ql-editor" contenteditable="true">${state.html}</div><input type="file" accept="image/*"><button id="save">存草稿</button><button id="submit">提交文章</button><script>
      const body=document.querySelector('.ql-editor'),title=document.querySelector('textarea');
      body.addEventListener('paste',e=>{e.preventDefault();document.execCommand('insertHTML',false,e.clipboardData.getData('text/html'));});
      save.onclick=()=>fetch('/x/article/creative/draft/addupdate',{method:'POST',body:JSON.stringify({title:title.value,html:body.innerHTML})});
      document.querySelector('input').onchange=async()=>{const data=new FormData();data.append('file',document.querySelector('input').files[0]);const res=await fetch('/upload',{method:'POST',body:data});const img=document.createElement('img');img.src=(await res.json()).data.image_url;body.append(img);};
      submit.onclick=()=>fetch('/submit',{method:'POST'});
      </script>`); return;
    }
    if (request.url === '/submit') { state.submits++; response.end('{}'); return; }
    response.writeHead(404); response.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch();
  const context = await browser.newContext();
  const root = `http://127.0.0.1:${server.address().port}`;
  await context.route('https://article.biliimg.com/**', route => route.fulfill({ contentType: 'image/png', body: png }));
  const editor = new BilibiliEditor(context, { writerUrl: root + '/platform/upload/text', accountUrl: root + '/nav' });
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'bilibili-native-test-'));
  t.after(async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); });
  return { state, editor, context, output };
}

test('native browser paste and reopened save preserve code, subtitle and links on the same draft ID', async t => {
  const f = await fixture(t), prepared = { title: '测试文章', html };
  await f.editor.assertAuthor('12345'); await f.editor.assertNoDuplicate(prepared.title);
  let allocated;
  await f.editor.createDraft(prepared, async id => { allocated = id; });
  assert.equal(allocated, '42');
  await f.editor.writeDraft(prepared, [], { id: '42' }, async () => {}, f.output);
  await f.editor.writeDraft(prepared, [], { id: '42' }, async () => {}, f.output);
  assert.equal(f.state.title, prepared.title); assert.match(f.state.html, /one\n  two/); assert.equal(f.state.submits, 0);
});

test('native image upload is required and the saved draft retains its CDN image', async t => {
  const f = await fixture(t), prepared = { title: '测试文章', html: html + '<figure><img src="https://asset.invalid/asset-0" alt="图"></figure>' };
  const file = path.join(f.output, 'test.png'); await fs.writeFile(file, png);
  const images = {};
  await f.editor.writeDraft(prepared, [{ key: 'asset-0', hash: 'a'.repeat(64), file }], { id: '42', images }, async (hash, url) => { images[hash] = url; }, f.output);
  assert.equal(f.state.uploads, 1); assert.equal(images['a'.repeat(64)], cdn); assert.ok(f.state.html.includes(cdn));
});

test('an independent saved-draft read detects server formatting loss', async t => {
  const f = await fixture(t, { corruptSave: true });
  await assert.rejects(f.editor.writeDraft({ title: '测试文章', html }, [], { id: '42' }, async () => {}, f.output), { code: 'SAVED_DRAFT_MISMATCH' });
  assert.equal(f.state.submits, 0);
});

test('wrong account or duplicate source title stops before a draft can be allocated', async t => {
  const f = await fixture(t, { mid: 54321, duplicate: true });
  await assert.rejects(f.editor.assertAuthor('12345'), { code: 'AUTHOR_MISMATCH' });
  await assert.rejects(f.editor.assertNoDuplicate('测试文章'), { code: 'UNMAPPED_EXISTING_ARTICLE' });
  assert.equal(f.state.saves, 0);
});

async function modernFixture(t, options = {}) {
  const state = { title: '原始标题', html: '<p>原始正文</p>', saves: 0, uploads: 0, externalImports: 0, submits: 0 };
  const browser = await chromium.launch();
  const context = await browser.newContext();
  t.after(() => browser.close());
  await context.route('https://article.biliimg.com/**', route => route.fulfill({ contentType: 'image/png', body: png }));
  const opusId = '1234567890123456789', cvId = '58', collectionId = '77';
  state.updates = 0;
  const publicUrl = 'https://www.bilibili.com/opus/' + opusId;
  await context.route('https://api.bilibili.com/x/article/creative/article/view?aid=58', route => route.fulfill({
    headers: { 'access-control-allow-origin': 'https://member.bilibili.com' },
    json: { code: 0, data: { id: cvId, dyn_id_str: opusId, title: state.title, list: { id: collectionId } } },
  }));
  await context.route('https://api.bilibili.com/x/dynamic/feed/edit/opus', route => {
    state.updates++;
    state.updatePayload = route.request().postDataJSON();
    return route.fulfill({ headers: { 'access-control-allow-origin': 'https://member.bilibili.com' }, json: { code: 0, data: { opus_id: opusId } } });
  });
  await context.route('https://api.bilibili.com/x/dynamic/feed/create/opus', route => {
    state.submits++;
    return route.fulfill({ headers: { 'access-control-allow-origin': 'https://member.bilibili.com' }, json: { code: 0, data: { opus_id: '1234567890123456789' } } });
  });
  await context.route('https://member.bilibili.com/**', async route => {
    const request = route.request(), url = new URL(request.url());
    const json = value => route.fulfill({ json: value });
    if (url.pathname === '/nav') return json({ code: 0, data: { mid: 12345, isLogin: true } });
    if (url.pathname === '/x/dynamic/feed/article/draft/view') return json({ code: 0, data: { draft: { article_id: options.wrongId ? 43 : 42, title: state.title, content: state.html.replace(/<[^>]*>/g, ''), ...(options.noRichBody ? {} : { opus: { content: {} } }) } } });
    if (url.pathname === '/x/dynamic/feed/article/draft/add') {
      const input = request.postDataJSON(); state.title = input.title; state.html = input.html; state.saves++;
      return json({ code: 0, data: { article_id: 42 } });
    }
    if (url.pathname === '/upload') { state.uploads++; return json({ code: 0, data: { image_url: cdn } }); }
    if (url.pathname === '/external-import') { state.externalImports++; return json({ code: 0 }); }
    if (url.pathname === '/platform/upload/text/new-edit') {
      const query = url.searchParams.get('type') === '3' ? 'aid=58&type=3' : 'aid=42';
      return route.fulfill({ contentType: 'text/html', body: '<iframe style="width:900px;height:850px" src="/york/read-editor?' + query + '"></iframe>' });
    }
    if (url.pathname === '/york/read-editor') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><style>[contenteditable="true"]{min-height:200px}</style>
      <textarea placeholder="请输入标题"></textarea><div class="ProseMirror" contenteditable="true"></div><div class="ProseMirror" contenteditable="false">预览</div>
      <eva3-toolbar-image>图片</eva3-toolbar-image><button id="save">保存为草稿</button><button id="publish">发布</button>
      <div><span>可见范围</span><button>${options.private ? '仅自己可见' : '公开'}</button></div>
      <script>
      const body=document.querySelector('[contenteditable="true"]'),title=document.querySelector('textarea');
      const publishedEdit=new URLSearchParams(location.search).get('type')==='3';
      setTimeout(async()=>{
        const url=publishedEdit?'https://api.bilibili.com/x/article/creative/article/view?aid=58':'/x/dynamic/feed/article/draft/view?article_id=42';
        const {data}=await (await fetch(url)).json();
        title.value=publishedEdit?data.title:data.draft.title;body.innerHTML=${JSON.stringify(state.html)};
      },80);
      body.addEventListener('paste',event=>{
        event.preventDefault();const parsed=new DOMParser().parseFromString(event.clipboardData.getData('text/html'),'text/html');
        for (const span of parsed.querySelectorAll('span[style]')) {
          if (span.textContent !== 'INSTALL.md' && !span.textContent.startsWith('http://') && !span.textContent.startsWith('https://')) continue;
          const link = parsed.createElement('a');
          link.href = span.textContent === 'INSTALL.md' ? 'http://install.md' : span.textContent;
          link.textContent = span.textContent;
          span.replaceWith(link);
        }
        for(const image of parsed.querySelectorAll('img')){
          if(image.getAttribute('data-eva-image')!=='enhanced'){
            fetch('/external-import',{method:'POST'});image.src='https://article.biliimg.com/bfs/article/changed.png';
          }
          const wrapper=parsed.createElement('div');wrapper.className='eva3-enhanced-image-wrapper';
          const caption=parsed.createElement('div');caption.className='eva3-image-caption';caption.textContent=image.getAttribute('data-caption')||'点此添加图片注释';
          if(!image.getAttribute('data-caption'))caption.setAttribute('data-empty','true');
          image.removeAttribute('data-caption');image.replaceWith(wrapper);wrapper.append(image,caption);
        }
        document.execCommand('insertHTML',false,parsed.body.innerHTML);
      });
      save.onclick=()=>fetch('/x/dynamic/feed/article/draft/add',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:title.value,html:body.innerHTML})});
      publish.onclick=()=>{
        const send=()=>{
          if(!publishedEdit)return fetch('https://api.bilibili.com/x/dynamic/feed/create/opus',{method:'POST'}).catch(()=>{});
          const payload={dyn_id_str:${JSON.stringify(options.wrongUpdateId ? '98765' : opusId)},opus_req:{opus:{title:title.value,article:{list_id:${JSON.stringify(collectionId)}}}}};
          return fetch('https://api.bilibili.com/x/dynamic/feed/edit/opus',{method:'POST',body:JSON.stringify(payload)}).catch(()=>{});
        };
        send();
        if (${Boolean(options.doubleSend)}) send();
      };
      document.querySelector('eva3-toolbar-image').onclick=()=>{
        const input=document.createElement('input');input.type='file';input.accept='image/*';input.hidden=true;document.body.append(input);
        input.onchange=async()=>{const data=new FormData();data.append('file',input.files[0]);const result=await(await fetch('/upload',{method:'POST',body:data})).json();const image=document.createElement('img');image.src=result.data.image_url;body.append(image);};input.click();
      };
      </script>` });
    return route.abort();
  });
  const editor = new BilibiliEditor(context, { accountUrl: 'https://member.bilibili.com/nav' });
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'bilibili-modern-test-'));
  const published = { title: state.title, html: state.html, publicUrl, cvId, opusId, collectionId };
  return { state, editor, output, published };
}

test('modern iframe waits for server hydration and preserves native image identity and captions', async t => {
  const f = await modernFixture(t), images = {};
  const file = path.join(f.output, 'test.png'); await fs.writeFile(file, png);
  const prepared = { title: '新版编辑器', html: html + '<figure><img src="https://asset.invalid/asset-0" alt="图片"><figcaption>图片注释</figcaption></figure>' };
  await f.editor.writeDraft(prepared, [{ key: 'asset-0', hash: 'a'.repeat(64), file }], { id: '42', images }, async (hash, url) => { images[hash] = url; }, f.output);
  const saved = await f.editor.readDraft('42');
  assert.equal(saved.readSource, 'bilibili-draft-view');
  assert.equal(saved.id, '42'); assert.equal(f.state.uploads, 1); assert.equal(f.state.externalImports, 0);
  assert.match(saved.html, /图片注释/); assert.match(saved.html, /abcd\.png/);
  await f.editor.writeDraft(prepared, [{ key: 'asset-0', hash: 'a'.repeat(64), file }], { id: '42', images }, async () => assert.fail('Cached images must not be uploaded twice'), f.output);
  assert.equal(f.state.uploads, 1); assert.equal(f.state.externalImports, 0);
});

test('a wrong server draft ID or missing rich body is rejected before editing', async t => {
  for (const options of [{ wrongId: true }, { noRichBody: true }]) {
    const f = await modernFixture(t, options);
    await assert.rejects(f.editor.writeDraft({ title: '测试文章', html }, [], { id: '42' }, async () => {}, f.output), { code: 'SAVED_DRAFT_UNCONFIRMED' });
    assert.equal(f.state.saves, 0); assert.equal(f.state.uploads, 0);
  }
});

test('publication inspection blocks the modern editor submission before it reaches the server', async t => {
  const f = await modernFixture(t);
  const observation = await f.editor.inspectPublication('42', { title: f.state.title, html: f.state.html });
  assert.equal(observation.candidateCount, 1);
  assert.deepEqual(observation.blockedRequests, [{ method: 'POST', host: 'api.bilibili.com', path: '/x/dynamic/feed/create/opus' }]);
  assert.deepEqual(observation.audience, ['公开']);
  assert.equal(f.state.submits, 0);
  assert.equal(f.state.saves, 0);
});

test('the modern editor requires the public audience and waits for one opus receipt', async t => {
  const privateDraft = await modernFixture(t, { private: true });
  await assert.rejects(privateDraft.editor.submit({ id: '42' }, { title: privateDraft.state.title, html: privateDraft.state.html }, () => assert.fail('Private draft was marked submitting')), { code: 'PUBLISH_AUDIENCE_UNCONFIRMED' });
  assert.equal(privateDraft.state.submits, 0);
  const f = await modernFixture(t, { doubleSend: true });
  let marked = 0;
  const receipt = await f.editor.submit({ id: '42' }, { title: f.state.title, html: f.state.html }, () => {
    assert.equal(f.state.submits, 0);
    marked++;
  });
  assert.equal(marked, 1);
  assert.equal(f.state.submits, 1);
  assert.equal(receipt.publicUrl, 'https://www.bilibili.com/opus/1234567890123456789');
});

test('modern paste keeps Markdown filenames and code URLs copyable and unlinked', async t => {
  const f = await modernFixture(t);
  const prepared = { title: '原始标题', html: '<p>文件 <span style="background-color: rgb(241, 242, 243)">INSTALL.md</span> 与 <span style="background-color: rgb(241, 242, 243)">http://127.0.0.1:8790/ui</span> 可复制。</p>' };
  await f.editor.writeDraft(prepared, [], { id: '42' }, async () => {}, f.output);
  const saved = await f.editor.readDraft('42');
  assert.match(saved.html, />INSTALL\.md<\/span>/);
  assert.match(saved.html, />http:\/\/127\.0\.0\.1:8790\/ui<\/span>/);
  assert.doesNotMatch(saved.html, /href|⋅|∶/i);
  assert.equal(f.state.saves, 1);
  assert.equal(f.state.submits, 0);
});

test('the native editor updates the confirmed original and keeps the existing collection', async t => {
  const f = await modernFixture(t, { doubleSend: true });
  const prepared = { title: '更新原标题', html: '<p>更新正文</p>' };
  const entry = { id: '42', publicUrl: f.published.publicUrl };
  const inspection = await f.editor.inspectPublishedEditing(f.published);
  assert.equal(inspection.cvId, '58');
  assert.equal(inspection.collectionId, '77');
  assert.equal(inspection.verifiedRequest, true);
  assert.equal(f.state.updates, 0);
  let checkpoints = 0;
  await f.editor.updatePublished(entry, f.published, prepared, [], async () => {}, f.output, async expected => {
    assert.deepEqual(expected, prepared);
    assert.equal(f.state.updates, 0);
    checkpoints++;
  });
  assert.equal(checkpoints, 1);
  assert.equal(f.state.updates, 1);
  assert.equal(f.state.updatePayload.dyn_id_str, f.published.opusId);
  assert.equal(f.state.updatePayload.opus_req.opus.article.list_id, '77');
  assert.equal(f.state.saves + f.state.submits, 0);
});

test('the published editor blocks a mismatched write before the request can reach Bilibili', async t => {
  const f = await modernFixture(t, { wrongUpdateId: true });
  const prepared = { title: '更新原标题', html: '<p>更新正文</p>' };
  await assert.rejects(f.editor.updatePublished({ id: '42', publicUrl: f.published.publicUrl }, f.published, prepared, [], async () => {}, f.output, async () => {}), { code: 'PUBLISH_NOT_SENT' });
  assert.equal(f.state.updates + f.state.saves + f.state.submits, 0);
});
