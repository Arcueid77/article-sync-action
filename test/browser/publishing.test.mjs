import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { CreatorPublisher } from '../../src/publishing-browser.mjs';
import { pilotConfig } from '../../src/publishing-source.mjs';

for (const platform of ['csdn', 'juejin']) {
  test(platform + ' Playwright saves and reopens a draft and updates the same editor once', async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const isCsdn = platform === 'csdn';
    const author = isCsdn ? 'fixture_author' : '9912345612345678';
    const id = isCsdn ? '1234567' : '9234567890123456';
    const draftUrl = isCsdn ? 'https://editor.csdn.net/md/?articleId=' + id : 'https://juejin.cn/editor/drafts/' + id;
    const publicUrl = isCsdn ? 'https://blog.csdn.net/' + author + '/article/details/' + id : 'https://juejin.cn/post/9323456789012345';
    const csdnSaveUrl = 'https://bizapi.csdn.net/blog-console-api/v3/mdeditor/saveArticle?client=fixture';
    const config = pilotConfig({
      version: 1, blogUrl: 'https://blog.example', stateBranch: 'dev/article-state',
      allowPublish: true, assetHosts: ['blog.example'],
    }, platform, author);
    if (isCsdn) await context.addCookies([{ name: 'UserName', value: author, domain: '.csdn.net', path: '/' }]);
    let saved = { title: '', markdown: '' }, drafts = 0, submits = 0;
    await context.route('https://**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.href === csdnSaveUrl) {
        const headers = { 'Access-Control-Allow-Origin': 'https://editor.csdn.net', 'Access-Control-Allow-Headers': 'content-type' };
        if (request.method() === 'OPTIONS') return route.fulfill({ headers, status: 204 });
        const data = request.postDataJSON();
        if (data.pubStatus === 'publish') {
          assert.equal(String(data.id), id);
          assert.equal(data.readType, 'public');
          assert.equal(data.tags, 'fixture-tag');
          submits++;
        } else drafts++;
        saved = { title: data.title, markdown: data.markdowncontent };
        return route.fulfill({ headers, json: { code: 200, data: { id } } });
      }
      if (url.pathname === '/fixture/save') {
        saved = request.postDataJSON();
        return route.fulfill({ json: { saved: true } });
      }
      if (url.pathname === '/fixture/submit') {
        submits++;
        saved = request.postDataJSON();
        return route.fulfill({ json: { saved: true } });
      }
      if (url.hostname === 'bizapi.csdn.net' && url.pathname === '/blog/phoenix/console/v1/article/list') {
        return route.fulfill({
          headers: { 'Access-Control-Allow-Origin': 'https://mp.csdn.net' },
          json: { code: 200, data: { page: 1, size: 20, total: 0, list: [] } },
        });
      }
      if (url.hostname === 'bizapi.csdn.net' && url.pathname === '/blog-console-api/v3/editor/getArticle') {
        return route.fulfill({
          headers: { 'Access-Control-Allow-Origin': 'https://editor.csdn.net' },
          json: { code: 200, data: { article_id: id, title: saved.title, markdowncontent: saved.markdown } },
        });
      }
      if (url.pathname === '/mp_blog/manage/article' || url.pathname.startsWith('/creator/content/article')) {
        return route.fulfill({ contentType: 'text/html; charset=UTF-8', body:
          '<header><a href="/user/' + author + '">我的主页</a></header><main><input placeholder="请输入标题关键词"><button>全部</button><ul><li class="nav-item" id="drafts">草稿箱（0）</li></ul><p>暂无文章</p></main>' +
            (isCsdn ? '<script>const read=kind=>fetch("https://bizapi.csdn.net/blog/phoenix/console/v1/article/list?status="+kind);read("all_v3");document.getElementById("drafts").onclick=()=>read("draft");</script>' : ''),
        });
      }
      if (!(url.pathname.startsWith('/md/') || url.pathname.startsWith('/editor/drafts/'))) return route.abort();
      const titleClass = isCsdn ? 'article-bar__title--input' : 'title-input';
      const editorClass = isCsdn ? 'editor__inner' : 'CodeMirror';
      const hostDraftPath = new URL(draftUrl).pathname + new URL(draftUrl).search;
      const state = url.href === draftUrl ? saved : isCsdn
        ? { title: '【无标题】', markdown: '# 欢迎使用Markdown编辑器\n\n你好！这是你第一次使用 Markdown 编辑器。' }
        : { title: '', markdown: '' };
      return route.fulfill({ contentType: 'text/html; charset=UTF-8', body:
        '<!doctype html><meta charset="utf-8"><style>pre{min-height:100px}</style>' +
        (isCsdn ? '<div class="article-bar__title-display">输入标题</div>' : '') +
        '<input class="' + titleClass + '"' + (isCsdn ? ' hidden' : '') + '><pre class="' + editorClass + '" contenteditable="true"></pre>' +
        (isCsdn ? '<input id="import-markdown-file-input" accept=".md" type="file" hidden>' : '') +
        (isCsdn ? '<button class="navigation_bar_more_actions_trigger">更多操作</button><div class="more-actions-popup" hidden><button id="export-menu">导出</button></div><div class="side-bar__panel--menu" hidden><a id="export-markdown" href="#">导出为 Markdown文件</a></div>' : '') +
        '<button id="save" data-title="保存草稿">保存草稿</button><button id="open">' + (isCsdn ? '发布文章' : '更新') + '</button>' +
        '<section id="dialog" role="dialog"' + (isCsdn ? ' aria-label="Insert publishArticle"' : '') + ' hidden><button id="submit">' + (isCsdn ? '确认发布' : '更新') + '</button>' +
        (isCsdn ? '<label><input type="radio" value="public" checked>全部可见</label><div class="gitcode-box"><label class="el-checkbox"><input type="checkbox">同时备份到GitCode</label><p>您已同意GitCode <a>用户协议</a> 和隐私政策</p></div><div class="mark_selection_title_el_tag"></div><button id="add-tag">添加文章标签</button><div class="mark_selection_box" hidden><input placeholder="请输入文字搜索，Enter键入可添加自定义标签"><ul class="el-autocomplete-suggestion__list"><li>fixture-tag</li></ul><button id="close-picker">关闭</button></div>' : '') +
        '</section><p id="status"></p>' +
        '<script>const title=document.querySelector("input"), editor=document.querySelector("pre"), status=document.getElementById("status"), dialog=document.getElementById("dialog");' +
        'title.value=' + JSON.stringify(state.title) + '; editor.innerText=' + JSON.stringify(state.markdown) + ';' +
        (isCsdn ? 'const display=document.querySelector(".article-bar__title-display");display.onclick=()=>{display.hidden=true;title.hidden=false;title.focus()};title.onblur=()=>{display.textContent=title.value;title.hidden=true;display.hidden=false};title.onkeydown=e=>{if(e.key==="Enter")title.blur()};' : '') +
        (isCsdn ? 'let imported;const file=document.getElementById("import-markdown-file-input");file.onchange=async()=>{const selected=file.files[0];imported=(await selected.text()).replace(/!\\[.*?\\]\\(.+?\\)/g,"[外链图片转存中...(fixture)]");editor.innerText=imported.split("\\n")[0];title.value=selected.name.slice(0,-3);file.value="";saveDraft().catch(()=>{});};if(location.search)fetch("https://bizapi.csdn.net/blog-console-api/v3/editor/getArticle?id="+new URLSearchParams(location.search).get("articleId"));' : '') +
        (isCsdn ? 'document.querySelector(".navigation_bar_more_actions_trigger").onclick=()=>document.querySelector(".more-actions-popup").hidden=false;document.getElementById("export-menu").onclick=()=>document.querySelector(".side-bar__panel--menu").hidden=false;document.getElementById("export-markdown").onclick=e=>{e.preventDefault();const link=document.createElement("a");link.href=URL.createObjectURL(new Blob([imported],{type:"text/plain"}));link.download=title.value+".md";link.click()};' : '') +
        (isCsdn ? 'function saveDraft(){return fetch(' + JSON.stringify(csdnSaveUrl) + ',{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({title:title.value,markdowncontent:imported,pubStatus:"draft",status:2})});}' : '') +
        (isCsdn ? 'const picker=document.querySelector(".mark_selection_box");document.getElementById("add-tag").onclick=()=>picker.hidden=false;document.getElementById("close-picker").onclick=()=>picker.hidden=true;picker.querySelector("li").onclick=()=>{document.querySelector(".mark_selection_title_el_tag").innerHTML=\'<span class="mark_selection_box_el_tag">fixture-tag</span>\'};' : '') +
        'function data(){return {title:title.value, markdown:editor.innerText}}' +
        'async function persist(){await fetch("/fixture/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data())}); history.replaceState({}, "", ' + JSON.stringify(hostDraftPath) + ');status.innerText="保存成功";}' +
        (isCsdn ? 'document.getElementById("save").onclick=saveDraft;' : 'document.getElementById("save").onclick=persist;editor.addEventListener("input",persist);') +
        'document.getElementById("open").onclick=()=>dialog.hidden=false;' +
        'document.getElementById("submit").onclick=async()=>{await fetch(' + JSON.stringify(isCsdn ? csdnSaveUrl : '/fixture/submit') + ',{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(' +
        (isCsdn ? '{id:new URLSearchParams(location.search).get("articleId"),title:title.value,markdowncontent:editor.innerText,pubStatus:"publish",status:0,readType:"public",tags:document.querySelector(".mark_selection_box_el_tag")?.textContent}' : 'data()') +
        ')});dialog.hidden=true;status.innerText="发布成功";const a=document.createElement("a");a.href=' + JSON.stringify(publicUrl) + ';a.innerText="查看文章";document.body.append(a)};</script>',
      });
    });
    const publisher = new CreatorPublisher(config, context);
    assert.equal(await publisher.assertAuthor(), author);
    assert.equal(await new CreatorPublisher({ ...config, author: undefined }, context).assertAuthor(), author);
    assert.deepEqual(await publisher.inventory(), []);
    const draftSource = 'https://blog.example/blog/fixture';
    const draftAsset = 'https://blog.example/img/demo.png';
    const inlineImage = '![截图](' + draftAsset + ')';
    const imageMarkdown = isCsdn ? '![截图][draft-image]\n\n[draft-image]: <' + draftAsset + '>' : inlineImage;
    const article = {
      slug: 'fixture', title: 'Fixture 原稿',
      markdown: '## 正文\n\n内容\n\n[原文](' + draftSource + ')\n\n' + imageMarkdown,
      sourceUrl: draftSource, assets: [{ url: draftAsset }],
      tags: ['fixture-tag'],
    };
    if (isCsdn) {
      await assert.rejects(publisher.probeCsdnImport({ ...article, markdown: inlineImage }), { code: 'EDITOR_FORMAT_MISMATCH' });
      assert.equal(await publisher.probeCsdnImport(article), true);
      assert.equal(drafts, 0);
    }
    let persisted;
    const receipt = await publisher.write(article, undefined, { publish: false, onAllocated: async value => { persisted = value; } });
    assert.equal(receipt.editorUrl, draftUrl);
    assert.equal(persisted.id, id);
    const firstRead = await publisher.read(receipt);
    assert.equal(firstRead.title, article.title);
    assert.equal(firstRead.markdown, article.markdown);
    if (isCsdn) assert.equal(drafts, 1);
    assert.equal(submits, 0);

    if (isCsdn) {
      const published = await publisher.write(article, receipt, { publish: true, current: firstRead });
      assert.equal(published.publicUrl, publicUrl);
      assert.equal((await publisher.read(published)).markdown, article.markdown);
      assert.equal(submits, 1);
      assert.equal(drafts, 1);
    }
    const update = { ...article, markdown: '## 正文\n\n已经更新' };
    const published = await publisher.write(update, receipt, { publish: true, current: firstRead });
    assert.equal(published.id, id);
    assert.equal(published.publicUrl, publicUrl);
    assert.equal((await publisher.read(published)).markdown, update.markdown);
    assert.equal(submits, isCsdn ? 2 : 1);
  });
}

test('CSDN publish guard fails fast and logs sanitized rejectionReasons on placeholder images', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const author = 'fixture_author';
  const id = '1234567';
  const draftUrl = 'https://editor.csdn.net/md/?articleId=' + id;
  const csdnSaveUrl = 'https://bizapi.csdn.net/blog-console-api/v3/mdeditor/saveArticle?client=fixture';
  const config = pilotConfig({
    version: 1, blogUrl: 'https://blog.example', stateBranch: 'dev/article-state',
    allowPublish: true, assetHosts: ['blog.example'],
  }, 'csdn', author);
  await context.addCookies([{ name: 'UserName', value: author, domain: '.csdn.net', path: '/' }]);
  const cleanMarkdown = '## 正文\n\n内容\n\n![截图][draft-image]\n\n[draft-image]: <https://blog.example/img/demo.png>';
  let submits = 0;
  await context.route('https://**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.href === csdnSaveUrl) {
      submits++;
      return route.fulfill({ json: { code: 200, data: { id } } });
    }
    if (url.hostname === 'bizapi.csdn.net' && url.pathname === '/blog-console-api/v3/editor/getArticle') {
      return route.fulfill({
        headers: { 'Access-Control-Allow-Origin': 'https://editor.csdn.net' },
        json: { code: 200, data: { article_id: id, title: 'Fixture 原稿', markdowncontent: cleanMarkdown } },
      });
    }
    if (!url.pathname.startsWith('/md/')) return route.abort();
    return route.fulfill({
      contentType: 'text/html; charset=UTF-8',
      body: '<!doctype html><meta charset="utf-8"><div class="article-bar__title-display">Fixture 原稿</div>' +
        '<input class="article-bar__title--input" value="Fixture 原稿" hidden>' +
        '<pre class="editor__inner" contenteditable="true">' + cleanMarkdown + '</pre>' +
        '<button class="btn-publish">发布文章</button>' +
        '<section role="dialog" aria-label="Insert publishArticle" hidden><div class="publish-article-modal__body">' +
        '<input type="radio" value="public" checked><div class="mark_selection_title_el_tag"><span class="mark_selection_box_el_tag">tag</span></div>' +
        '<button id="submit">发布文章</button></div></section>' +
        '<script>fetch("https://bizapi.csdn.net/blog-console-api/v3/editor/getArticle?id=' + id + '");' +
        'document.querySelector(".btn-publish").onclick=()=>document.querySelector("[role=dialog]").hidden=false;' +
        'document.getElementById("submit").onclick=()=>fetch(' + JSON.stringify(csdnSaveUrl) + ',{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:' + JSON.stringify(id) + ',title:"Fixture 原稿",markdowncontent:"![截图](https://img-home.csdnimg.cn/images/20230724024159.png?origin_url=https://blog.example/img/demo.png)",pubStatus:"publish",status:0,readType:"public"})});</script>',
    });
  });
  const publisher = new CreatorPublisher(config, context);
  const article = { slug: 'fixture', title: 'Fixture 原稿', markdown: cleanMarkdown, sourceUrl: 'https://blog.example/blog/fixture', assets: [] };
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  const started = Date.now();
  try {
    await assert.rejects(
      publisher.write(article, { id, editorUrl: draftUrl }, { publish: true }),
      { code: 'PUBLISH_FORM_UNCONFIRMED' },
    );
  } finally { console.log = originalLog; }
  assert.equal(submits, 0);
  assert.ok(Date.now() - started < 15000, 'guard rejection must not wait 60s receipt timeout');
  const event = logs.map(line => { try { return JSON.parse(line); } catch { return null; } }).find(item => item?.event === 'csdn_publish_not_sent');
  assert.deepEqual(event?.rejectionReasons, ['failed_origin_url']);
});

test('CSDN converts BMP assets to PNG via the editor image uploader before publishing', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const author = 'fixture_author';
  const id = '1234568';
  const draftUrl = 'https://editor.csdn.net/md/?articleId=' + id;
  const csdnSaveUrl = 'https://bizapi.csdn.net/blog-console-api/v3/mdeditor/saveArticle?client=fixture';
  const uploadedCdnUrl = 'https://i-blog.csdnimg.cn/direct/converted-screen.png';
  const bmpUrl = 'https://blog.example/img/screen.bmp';
  const config = pilotConfig({
    version: 1, blogUrl: 'https://blog.example', stateBranch: 'dev/article-state',
    allowPublish: true, assetHosts: ['blog.example'],
  }, 'csdn', author);
  await context.addCookies([{ name: 'UserName', value: author, domain: '.csdn.net', path: '/' }]);
  const bmp = Buffer.alloc(70);
  bmp.write('BM'); bmp.writeUInt32LE(54, 10); bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(2, 18); bmp.writeInt32LE(2, 22); bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28);
  bmp[54] = 255; bmp[62 + 2] = 255;
  const originalMarkdown = '## 正文\n\n![截图][img1]\n\n[img1]: <' + bmpUrl + '>';
  const expectedMarkdown = originalMarkdown.replace(bmpUrl, uploadedCdnUrl);
  let savedMarkdown = originalMarkdown;
  let uploads = 0;
  let publishedMarkdown = '';
  await context.route('https://**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.href === csdnSaveUrl) {
      const headers = { 'Access-Control-Allow-Origin': 'https://editor.csdn.net', 'Access-Control-Allow-Headers': 'content-type' };
      if (request.method() === 'OPTIONS') return route.fulfill({ headers, status: 204 });
      const data = request.postDataJSON();
      savedMarkdown = data.markdowncontent;
      if (data.pubStatus === 'publish') publishedMarkdown = data.markdowncontent;
      return route.fulfill({ headers, json: { code: 200, data: { id } } });
    }
    if (url.hostname === 'imgservice.csdn.net') {
      uploads++;
      return route.fulfill({ headers: { 'Access-Control-Allow-Origin': 'https://editor.csdn.net' }, json: { code: 200, data: { url: uploadedCdnUrl } } });
    }
    if (url.hostname === 'bizapi.csdn.net' && url.pathname === '/blog-console-api/v3/editor/getArticle') {
      return route.fulfill({
        headers: { 'Access-Control-Allow-Origin': 'https://editor.csdn.net' },
        json: { code: 200, data: { article_id: id, title: 'BMP 原稿', markdowncontent: savedMarkdown } },
      });
    }
    if (!url.pathname.startsWith('/md/')) return route.abort();
    return route.fulfill({
      contentType: 'text/html; charset=UTF-8',
      body: '<!doctype html><meta charset="utf-8"><div class="article-bar__title-display">BMP 原稿</div>' +
        '<input class="article-bar__title--input" value="BMP 原稿" hidden>' +
        '<pre class="editor__inner" contenteditable="true"></pre>' +
        '<input class="cfw-file-input" type="file" accept="image/*" hidden>' +
        '<button data-title="图片 – Ctrl+Shift+G">图片</button>' +
        '<button class="btn-publish">发布文章</button>' +
        '<section role="dialog" aria-label="Insert publishArticle" hidden><div class="publish-article-modal__body">' +
        '<input type="radio" value="public" checked><div class="mark_selection_title_el_tag"><span class="mark_selection_box_el_tag">tag</span></div>' +
        '<button id="submit">发布文章</button></div></section>' +
        '<script>const pre=document.querySelector(".editor__inner"), ti=document.querySelector("input"), disp=document.querySelector(".article-bar__title-display");' +
        'disp.onclick=()=>{disp.hidden=true;ti.hidden=false;ti.focus()};ti.onblur=()=>{disp.textContent=ti.value;ti.hidden=true;disp.hidden=false};' +
        'pre.innerText=' + JSON.stringify(savedMarkdown) + ';' +
        'const up=document.querySelector(".cfw-file-input");up.onchange=async()=>{const r=await fetch("https://imgservice.csdn.net/upload",{method:"POST"});const j=await r.json();pre.innerText+="![]("+j.data.url+")";};' +
        'if(location.search)fetch("https://bizapi.csdn.net/blog-console-api/v3/editor/getArticle?id=' + id + '");' +
        'document.querySelector(".btn-publish").onclick=()=>document.querySelector("[role=dialog]").hidden=false;' +
        'document.getElementById("submit").onclick=()=>fetch(' + JSON.stringify(csdnSaveUrl) + ',{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:' + JSON.stringify(id) + ',title:ti.value,markdowncontent:pre.innerText,pubStatus:"publish",status:0,readType:"public"})});</script>',
    });
  });
  // Note: mock global fetch for downloadImage inside this test only.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url) === bmpUrl ? new Response(bmp, { headers: { 'content-type': 'image/bmp' } }) : originalFetch(url, init);
  try {
    const publisher = new CreatorPublisher(config, context);
    const article = { slug: 'bmp-post', title: 'BMP 原稿', markdown: originalMarkdown, sourceUrl: 'https://blog.example/blog/bmp-post', assets: [{ url: bmpUrl }] };
    const receipt = await publisher.write(article, { id, editorUrl: draftUrl }, { publish: true });
    assert.equal(uploads, 1);
    assert.equal(publishedMarkdown, expectedMarkdown);
    assert.equal(receipt.publicUrl, 'https://blog.csdn.net/' + author + '/article/details/' + id);
  } finally { globalThis.fetch = originalFetch; }
});
