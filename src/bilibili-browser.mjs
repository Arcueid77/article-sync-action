import path from 'node:path';
import { describeHtml, escapeHtml, fail, normalizeText, writeJson } from './core.mjs';
import { bilibiliClipboardHtml, bilibiliImageIdentity, bilibiliImageUrl, compareBilibiliArticle, decimalId, materializeBilibiliImages, publicBilibiliUrl } from './bilibili.mjs';

export function exactJson(text) {
  return JSON.parse(text.replace(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token => /^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token)) ? JSON.stringify(token) : token));
}
export function allocatedId(data) {
  const value = data?.data?.article_id ?? data?.data?.aid ?? data?.data?.id;
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return data?.code === 0 && decimalId(id) ? id : null;
}

const bodySelector = '.ql-editor[contenteditable="true"],.ProseMirror[contenteditable="true"],[contenteditable="true"][data-placeholder*="正文"]';
const savePaths = new Set(['/x/article/creative/draft/addupdate', '/x/dynamic/feed/article/draft/add', '/draft-save']);
const opusCreatePath = '/x/dynamic/feed/create/opus';
const opusEditPath = '/x/dynamic/feed/edit/opus';
const articleDetailPath = '/x/article/creative/article/view';
const opusCreateUrl = url => url.origin === 'https://api.bilibili.com' && url.pathname === opusCreatePath;
const opusEditUrl = url => url.origin === 'https://api.bilibili.com' && url.pathname === opusEditPath;
const publicAudiences = ['公开', '公开可见', '所有人', '所有人可见', '全部可见', '任何人可见', '全站可见', '全部用户可见'];
const restrictedAudiences = ['仅自己', '仅自己可见', '仅粉丝可见', '粉丝可见', '互关可见', '好友可见', '私密', '仅登录用户可见'];

async function publicationAudience(scope) {
  const label = scope.getByText('可见范围', { exact: true }).filter({ visible: true });
  if (await label.count() !== 1) return [];
  return label.evaluate((element, choices) => {
    for (let group = element.parentElement; group && group !== document.body; group = group.parentElement) {
      const observed = new Set();
      for (const item of group.querySelectorAll('*')) {
        const text = (item.getAttribute('aria-label') || item.innerText || '').trim();
        if (choices.includes(text) && item.getClientRects().length && getComputedStyle(item).visibility === 'visible') observed.add(text);
      }
      if (observed.size) return [...observed];
    }
    return [];
  }, [...publicAudiences, ...restrictedAudiences]);
}

export function opusPublicationUrl(response) {
  const data = response?.data;
  const direct = [data?.url, data?.opus_url, data?.share_url].find(publicBilibiliUrl);
  if (direct) return direct;
  const ids = [data?.opus_id_str, data?.opus_id, data?.dyn_id_str, data?.dyn_id]
    .filter(value => value !== undefined && value !== null)
    .map(value => typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value);
  if (!ids.length || !ids.every(value => decimalId(value) && value === ids[0])) return undefined;
  return 'https://www.bilibili.com/opus/' + ids[0];
}

export function bilibiliInventory(data, kind) {
  if (data?.code !== 0) fail('ARTICLE_LIST_UNCONFIRMED', 'The article inventory request failed.');
  if (kind === 'draft' && Object.hasOwn(data, 'artlist') && data.artlist === null) return { articles: [], total: 0 };
  const list = data.artlist ?? data.data;
  const articles = kind === 'draft' ? list?.drafts : list?.articles;
  const total = list?.page?.total ?? list?.page?.count;
  if (!Array.isArray(articles) || !Number.isSafeInteger(total) || total < 0) fail('ARTICLE_LIST_UNCONFIRMED', 'The owned article inventory is incomplete.');
  return { articles, total };
}

function matchesPublishedUpdate(request, published, controls, title) {
  let data;
  try { data = exactJson(request.postData()); } catch { return false; }
  const target = published.opusId
    ? data?.dyn_id_str === published.opusId && data.cvid_str === undefined
    : data?.cvid_str === published.cvId && data.dyn_id_str === undefined;
  const opus = data?.opus_req?.opus;
  const cover = opus?.article?.cover?.[0]?.url;
  return target && !Object.hasOwn(data, 'draft_id_str') && opus?.title === title
    && String(opus.article?.list_id) === controls.collectionId
    && (cover ? bilibiliImageIdentity(cover) === bilibiliImageIdentity(controls.cover) && controls.cover !== null : controls.cover === null)
    && data.opus_req?.option?.private_pub === undefined && data.opus_req?.option?.only_fans === undefined;
}

export class BilibiliEditor {
  constructor(context, { writerUrl = 'https://member.bilibili.com/platform/upload/text', accountUrl = 'https://api.bilibili.com/x/web-interface/nav', publicFor } = {}) {
    this.context = context; this.writerUrl = writerUrl; this.accountUrl = accountUrl; this.publicFor = publicFor;
  }
  async assertAuthor(mid) {
    let response, data;
    try { response = await this.context.request.get(this.accountUrl, { timeout: 30_000 }); data = exactJson(await response.text()); } catch { fail('AUTH_REQUIRED', 'Cannot confirm the Bilibili account.'); }
    if ([403, 412, 429].includes(response.status())) fail('WEBSITE_ACCESS_RESTRICTED', 'Bilibili refused this browser session; no bypass is attempted.');
    if (!response.ok() || data.code !== 0 || !data.data?.isLogin) fail('AUTH_REQUIRED', 'Log in to the dedicated Bilibili browser first.');
    if (String(data.data.mid) !== mid) fail('AUTHOR_MISMATCH', 'The Bilibili account does not match authorMid.');
  }
  async ownedInventory(kind) {
    const found = [];
    for (let pn = 1; pn <= 100; pn++) {
      const url = new URL(`/x/article/creative/${kind}/list`, this.accountUrl);
      url.search = new URLSearchParams({ pn: String(pn), ps: '50', group: '0', sort: 'publish_time' }).toString();
      let response, data;
      try { response = await this.context.request.get(url.href, { timeout: 30_000 }); data = exactJson(await response.text()); } catch { fail('ARTICLE_LIST_UNCONFIRMED', 'Cannot confirm the owned article inventory.'); }
      if ([403, 412, 429].includes(response.status())) fail('WEBSITE_ACCESS_RESTRICTED', 'Bilibili refused the inventory request.');
      if (!response.ok()) fail('ARTICLE_LIST_UNCONFIRMED', 'The owned-article inventory request failed.');
      const { articles, total } = bilibiliInventory(data, kind);
      found.push(...articles);
      if (found.length >= total) return found;
      if (!articles.length) break;
    }
    fail('ARTICLE_LIST_UNCONFIRMED', 'The complete owned article inventory could not be checked.');
  }
  async assertNoDuplicate(title, existingDraftId) {
    for (const kind of ['article', 'draft']) {
      const articles = await this.ownedInventory(kind);
      if (articles.some(article => {
        if (article.title !== title) return false;
        const id = allocatedId({ code: 0, data: article });
        return !(kind === 'draft' && existingDraftId && id === existingDraftId);
      })) fail('UNMAPPED_EXISTING_ARTICLE', 'An owned article already has this title. Bind its ID first.');
    }
  }
  async inspectUncertainPublication(entry, expected, knownTitles) {
    const articles = await this.ownedInventory('article');
    const drafts = await this.ownedInventory('draft');
    const exact = article => article.title === expected.title;
    const item = article => ({
      id: allocatedId({ code: 0, data: article }),
      publicUrl: opusPublicationUrl({ data: article }) ?? null,
      fields: Object.keys(article).filter(key => /^[a-z_][a-z0-9_]{0,32}$/i.test(key)).slice(0, 32),
    });
    const matches = articles.filter(exact).map(item);
    const matchingDrafts = drafts.filter(exact).map(item);
    const covered = knownTitles.filter(title => articles.some(article => article.title === title)).length;
    let draftValidation, previewCode, publicationForm;
    if (!matches.length && matchingDrafts.length === 1 && matchingDrafts[0].id === entry.id) {
      try {
        draftValidation = compareBilibiliArticle(expected, await this.readDraft(entry.id));
        if (draftValidation.ok) publicationForm = await this.inspectPublication(entry.id, expected);
      }
      catch (error) { previewCode = error.code ?? 'SAVED_DRAFT_UNCONFIRMED'; }
    }
    return { matches, matchingDrafts, publicInventory: { covered, expected: knownTitles.length }, ...(draftValidation ? { draftValidation } : {}), ...(publicationForm ? { publicationForm } : {}), ...(previewCode ? { previewCode } : {}) };
  }
  async findPublishedCandidate(title) {
    const rows = (await this.ownedInventory('article')).filter(row => row.title === title);
    if (rows.length !== 1) return undefined;
    const row = rows[0];
    const opus = opusPublicationUrl({ data: row });
    if (opus) return opus;
    if (typeof row.view_url !== 'string') return undefined;
    let url;
    try { url = new URL(row.view_url, 'https://www.bilibili.com'); } catch { return undefined; }
    if (url.protocol === 'http:' && url.hostname === 'www.bilibili.com') url.protocol = 'https:';
    url.search = ''; url.hash = '';
    return publicBilibiliUrl(url.href) ? url.href : undefined;
  }
  async controls(page) {
    if (/passport\.bilibili\.com/.test(page.url())) fail('AUTH_REQUIRED', 'Bilibili redirected to login.');
    let scope = page;
    const modern = /\/platform\/upload\/text\/new-edit/.test(new URL(page.url()).pathname);
    if (modern) {
      const iframe = page.locator('iframe[src*="/york/read-editor"]');
      await iframe.waitFor({ state: 'attached', timeout: 30_000 });
      scope = await (await iframe.elementHandle()).contentFrame();
      if (!scope) fail('EDITOR_UNSUPPORTED', 'The native editor frame is unavailable.');
      await scope.waitForURL(/\/york\/read-editor/, { timeout: 30_000 });
    }
    const title = scope.locator('textarea[placeholder*="标题"],input[placeholder*="标题"]');
    const body = scope.locator(bodySelector);
    await title.first().waitFor({ state: 'visible', timeout: 30_000 });
    await body.first().waitFor({ state: 'visible', timeout: 30_000 });
    if (await title.count() !== 1 || await body.count() !== 1) fail('EDITOR_UNSUPPORTED', 'The Bilibili editor layout is ambiguous.');
    return { title, body, scope, modern };
  }
  async open(id) {
    const page = await this.context.newPage();
    try {
      const u = new URL(this.writerUrl);
      const modern = u.hostname === 'member.bilibili.com';
      let read;
      if (modern) {
        u.pathname = '/platform/upload/text/new-edit';
        if (id) u.searchParams.set('aid', id);
        if (id) read = page.waitForResponse(response => new URL(response.url()).pathname === '/x/dynamic/feed/article/draft/view', { timeout: 30_000 }).then(async response => ({ ok: response.ok(), data: exactJson(await response.text()) })).catch(() => null);
      } else if (id) { u.pathname = u.pathname.replace(/\/$/, '') + '/edit'; u.searchParams.set('aid', id); }
      await page.goto(u.href, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      const controls = { page, ...await this.controls(page) };
      if (read) {
        const saved = await read;
        const draft = saved?.data?.data?.draft;
        if (!saved?.ok || saved.data.code !== 0 || String(draft?.article_id) !== id || typeof draft.title !== 'string' || typeof draft.content !== 'string' || !draft.opus) fail('SAVED_DRAFT_UNCONFIRMED', 'Cannot confirm the requested server draft and rich content.');
        await controls.scope.waitForFunction(({ title, prefix, selector }) => {
          const field = document.querySelector('textarea[placeholder*="标题"]');
          const body = document.querySelector(selector);
          return field?.value === title && body && (!prefix || body.textContent.normalize('NFC').replace(/[\s\u200B-\u200D\uFEFF]/gu, '').includes(prefix));
        }, { title: draft.title, prefix: normalizeText(draft.content).slice(0, 30), selector: bodySelector }, { timeout: 20_000 });
        controls.nativeRead = { id, reader: 'bilibili-draft-view' };
      }
      return controls;
    } catch (error) { await page.close(); throw error; }
  }
  async save(page, expectedId) {
    const response = page.waitForResponse(value => {
      const u = new URL(value.url());
      return value.request().method() === 'POST' && savePaths.has(u.pathname);
    }, { timeout: 45_000 }).then(async value => ({ ok: value.ok(), data: exactJson(await value.text()) }));
    // Attach the rejection handler before clicking; an uncertain save is never retried.
    const completion = response.catch(() => null);
    const { scope } = await this.controls(page);
    const save = scope.getByText(/^(?:存草稿|保存草稿|保存为草稿)$/, { exact: true });
    if (await save.count() !== 1) fail('EDITOR_UNSUPPORTED', 'A unique native draft-save control is required.');
    await save.click();
    const result = await completion;
    const id = result?.ok && allocatedId(result.data);
    if (!id) fail('DRAFT_SAVE_UNKNOWN', 'The save result is unconfirmed. Preserve the current record and reconcile it.');
    if (expectedId && id !== expectedId) fail('REGISTRY_CONFLICT', 'The editor saved another article ID.');
    return id;
  }
  async createDraft(prepared, onAllocated) {
    const controls = await this.open();
    let observed;
    let pending = Promise.resolve();
    const capture = response => {
      if (!savePaths.has(new URL(response.url()).pathname)) return;
      pending = pending.then(async () => {
        let id;
        try { id = allocatedId(exactJson(await response.text())); } catch { return; }
        if (!id) return;
        if (observed && observed !== id) fail('CREATE_OUTCOME_UNKNOWN', 'The native editor returned more than one allocation ID.');
        if (!observed) { observed = id; await onAllocated(id); }
      });
      pending.catch(() => {});
    };
    controls.page.on('response', capture);
    try {
      // Native save allocates once. The caller has already persisted allocating.
      await controls.title.fill(prepared.title);
      // The modern editor refuses an empty body, and may autosave as soon as
      // text is inserted. Capture every allocation response before this step.
      await this.replaceBody(controls, `<p>${escapeHtml(prepared.title)}</p>`);
      const id = await this.save(controls.page);
      await pending;
      if (observed && observed !== id) fail('CREATE_OUTCOME_UNKNOWN', 'The native save returned a different allocation ID.');
      if (!observed) await onAllocated(id);
      return id;
    } finally { controls.page.off('response', capture); await controls.page.close(); }
  }
  async snapshot(controls) {
    await controls.body.locator('img').evaluateAll(images => Promise.all(images.map(image => new Promise(resolve => {
      if (image.complete) return resolve();
      const timer = setTimeout(resolve, 20_000);
      const done = () => { clearTimeout(timer); resolve(); };
      image.addEventListener('load', done, { once: true }); image.addEventListener('error', done, { once: true });
    }))));
    const html = await controls.body.innerHTML();
    const imagesLoaded = await controls.body.locator('img[src]').evaluateAll(images => images.every(image => image.complete && image.naturalWidth > 0));
    return { title: await controls.title.inputValue(), html, imagesLoaded, ...(controls.nativeRead ? { id: controls.nativeRead.id, readSource: controls.nativeRead.reader } : { readSource: 'editor-dom' }) };
  }
  async readDraft(id) {
    const controls = await this.open(id);
    try { return await this.snapshot(controls); } finally { await controls.page.close(); }
  }
  async inspectPublication(id, expected) {
    const controls = await this.open(id);
    const requests = [];
    const block = async route => {
      const request = route.request();
      const url = new URL(request.url());
      if ((url.hostname === 'bilibili.com' || url.hostname.endsWith('.bilibili.com')) && /^\/(?:x|api)\//.test(url.pathname) && requests.length < 20) {
        requests.push({ method: request.method(), host: url.hostname, path: url.pathname });
      }
      await route.abort();
    };
    const labels = ['发布', '提交文章', '更新文章', '确认发布', '立即发布', '继续投稿', '发布设置', '分类', '分区', '封面', '标签', '话题', '原创', '转载', '创作声明', '定时发布', '发布范围', '可见范围'];
    const visibleLabels = async scope => {
      const matches = await Promise.all(labels.map(async label => [label, await scope.getByText(label, { exact: true }).filter({ visible: true }).count()]));
      return Object.fromEntries(matches.filter(([, count]) => count));
    };
    await this.context.route('**/*', block);
    try {
      let validation = compareBilibiliArticle(expected, await this.snapshot(controls));
      if (!validation.ok) {
        await controls.title.fill(expected.title);
        await this.replaceBody(controls, expected.html);
        validation = compareBilibiliArticle(expected, await this.snapshot(controls));
      }
      if (!validation.ok) return { modern: controls.modern, validation, blockedRequests: requests };
      const before = { editor: await visibleLabels(controls.scope), outer: controls.modern ? await visibleLabels(controls.page) : {} };
      const trigger = controls.scope.getByText(/^(?:发布|提交文章|更新文章)$/, { exact: true }).filter({ visible: true });
      const candidateCount = await trigger.count();
      const buttonEnabled = candidateCount === 1 && await trigger.isEnabled();
      let previewClickCompleted = false;
      if (buttonEnabled) {
        previewClickCompleted = await trigger.click({ timeout: 5000 }).then(() => true, () => false);
        await controls.page.waitForTimeout(1200);
      }
      const after = { editor: await visibleLabels(controls.scope), outer: controls.modern ? await visibleLabels(controls.page) : {} };
      const audience = controls.modern ? await publicationAudience(controls.scope) : [];
      const feedback = await controls.scope.evaluate(() => {
        const notices = [...document.querySelectorAll('[role="alert"], [role="dialog"], [class*="toast"], [class*="modal"], [class*="tooltip"], [class*="popover"]')]
          .filter(element => element.getClientRects().length && getComputedStyle(element).visibility === 'visible')
          .map(element => element.innerText ?? '').join('\n');
        const patterns = [
          ['PUBLISH_LIMIT', /(?:今日|每天|当日|每日|发布次数|投稿次数)[^。\n]{0,40}(?:上限|已用完|最多|限制)/],
          ['RATE_LIMIT', /操作过于频繁|操作频繁|发布过于频繁|稍后再试/],
          ['USER_VERIFICATION', /请完成验证|安全验证|需要验证|实名认证/],
        ];
        return patterns.filter(([, pattern]) => pattern.test(notices)).map(([code]) => code);
      });
      return { modern: controls.modern, validation, candidateCount, before, after, audience, buttonEnabled, previewClickCompleted, feedback, blockedRequests: requests };
    } finally {
      await controls.page.close();
      await this.context.unroute('**/*', block);
    }
  }
  async upload(controls, asset) {
    const acknowledgement = controls.page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'POST' && /upload|upcover/i.test(url.pathname) && [new URL(this.writerUrl).origin, 'https://api.bilibili.com', 'https://member.bilibili.com'].includes(url.origin) && response.headers()['content-type']?.includes('json');
    }, { timeout: 60_000 }).then(async response => ({ ok: response.ok(), data: exactJson(await response.text()) })).catch(() => null);
    const imageInput = 'input[type="file"][accept*="image"],input[type="file"][accept*=".png"],input[type="file"][accept*=".jpg"]';
    let input = controls.scope.locator(imageInput);
    const nativeImage = controls.scope.locator('eva3-toolbar-image');
    if (await input.count() !== 1 && await nativeImage.count() === 1) {
      const selected = controls.page.waitForEvent('filechooser', { timeout: 15_000 }).catch(() => null);
      await nativeImage.click();
      const chooser = await selected;
      if (!chooser) fail('IMAGE_UPLOAD_UNSUPPORTED', 'The native image toolbar did not open a file picker.');
      await chooser.setFiles(asset.file);
    } else {
      if (await input.count() !== 1) {
        const imageButton = controls.scope.getByRole('button', { name: /图片|上传图片/ });
        if (await imageButton.count() !== 1) fail('IMAGE_UPLOAD_UNSUPPORTED', 'Cannot identify the native Bilibili image control.');
        await imageButton.click();
        input = controls.scope.locator(imageInput);
      }
      if (await input.count() !== 1) fail('IMAGE_UPLOAD_UNSUPPORTED', 'Cannot identify a unique image file input.');
      await input.setInputFiles(asset.file);
    }
    const receipt = await acknowledgement;
    const url = receipt?.ok && receipt.data?.code === 0 ? bilibiliImageUrl(receipt.data.data?.image_url ?? receipt.data.data?.url) : null;
    if (!url) fail('ASSET_NOT_UPLOADED', 'Native upload did not produce a Bilibili CDN image.');
    const loaded = await controls.scope.evaluate(url => new Promise(resolve => {
      const image = new Image(); const timer = setTimeout(() => resolve(false), 20_000);
      image.onload = () => { clearTimeout(timer); resolve(image.naturalWidth > 0); };
      image.onerror = () => { clearTimeout(timer); resolve(false); }; image.src = url;
    }), url);
    if (!loaded) fail('ASSET_NOT_UPLOADED', 'The uploaded Bilibili image is not publicly loadable.');
    return url;
  }
  async replaceBody(controls, html) {
    const literalEdits = [];
    if (controls.modern) html = bilibiliClipboardHtml(html, literalEdits);
    await controls.page.bringToFront();
    await this.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(controls.scope.url()).origin });
    await controls.scope.evaluate(async html => {
      const text = new DOMParser().parseFromString(html, 'text/html').body.textContent;
      await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) })]);
    }, html);
    try {
      await controls.body.click();
      await controls.body.press('ControlOrMeta+A');
      await controls.body.press('Backspace');
      await controls.body.click();
      for (let quotes = await controls.body.locator('blockquote').count(); quotes; quotes = await controls.body.locator('blockquote').count()) {
        await controls.body.press('ControlOrMeta+Home');
        await controls.body.press('Backspace');
        await controls.scope.waitForFunction(({ previous, selector }) => {
          const body = document.querySelector(selector);
          return body && body.querySelectorAll('blockquote').length < previous && !body.querySelector('img[src]') && !body.textContent.trim();
        }, { previous: quotes, selector: bodySelector }, { timeout: 5000 });
        await controls.body.click();
      }
      await controls.body.press('ControlOrMeta+V');
      await controls.scope.waitForFunction(({ expected, selector }) => document.querySelector(selector)?.textContent.normalize('NFC').replace(/[\s\u200B-\u200D\uFEFF]/gu, '').includes(expected), { expected: describeHtml(html).text.slice(0, 30), selector: bodySelector }, { timeout: 15_000 });
      if (literalEdits.length) await this.restoreClipboardLiterals(controls, literalEdits);
    } finally { await controls.scope.evaluate(() => navigator.clipboard.writeText('')).catch(() => {}); }
  }
  async restoreClipboardLiterals({ body, page }, edits) {
    for (const { protectedValue, value } of edits) {
      let current = protectedValue;
      for (let index = 0; index < value.length; index++) {
        if (protectedValue[index] === value[index]) continue;
        const selected = await body.evaluate((editor, { current, index }) => {
          const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode;
            const start = node.data.indexOf(current);
            if (start < 0 || !node.parentElement?.closest('span[style]')) continue;
            window.getSelection().setBaseAndExtent(node, start + index, node, start + index + 1);
            return true;
          }
          return false;
        }, { current, index });
        if (!selected) fail('FORMAT_MISMATCH', 'The editor did not preserve a literal inline value during paste.');
        await page.keyboard.insertText(value[index]);
        current = current.slice(0, index) + value[index] + current.slice(index + 1);
      }
    }
  }
  async writeEditor(controls, prepared, assets, entry, onImage, outputDirectory) {
    const uploaded = {};
    for (const asset of assets) {
      let url = entry.images?.[asset.hash];
      if (url) {
        const loaded = await controls.scope.evaluate(url => new Promise(resolve => { const image = new Image(); const timer = setTimeout(() => resolve(false), 15_000); image.onload = () => { clearTimeout(timer); resolve(image.naturalWidth > 0); }; image.onerror = () => { clearTimeout(timer); resolve(false); }; image.src = url; }), url);
        if (!loaded) url = null;
      }
      if (!url) { url = await this.upload(controls, asset); await onImage(asset.hash, url); }
      uploaded[asset.key] = url;
    }
    const expected = { ...prepared, html: materializeBilibiliImages(prepared.html, uploaded) };
    await controls.title.fill(prepared.title);
    await this.replaceBody(controls, expected.html);
    const actualEditor = await this.snapshot(controls);
    await writeJson(path.join(outputDirectory, 'after-editor.json'), actualEditor);
    const validation = compareBilibiliArticle(expected, actualEditor);
    await writeJson(path.join(outputDirectory, 'editor-validation.json'), validation);
    if (!validation.ok) fail('FORMAT_MISMATCH', 'The native Bilibili editor changed article content or formatting.');
    return expected;
  }
  async writeDraft(prepared, assets, entry, onImage, outputDirectory) {
    const controls = await this.open(entry.id);
    try {
      await writeJson(path.join(outputDirectory, 'before-draft.json'), await this.snapshot(controls));
      const expected = await this.writeEditor(controls, prepared, assets, entry, onImage, outputDirectory);
      await this.save(controls.page, entry.id);
      const actual = await this.readDraft(entry.id);
      const saved = compareBilibiliArticle(expected, actual);
      await writeJson(path.join(outputDirectory, 'saved-draft.json'), actual);
      await writeJson(path.join(outputDirectory, 'saved-draft-validation.json'), saved);
      if (!saved.ok) fail('SAVED_DRAFT_MISMATCH', 'The independently reopened draft does not match the source.');
      return expected;
    } finally { await controls.page.close(); }
  }
  async readPublished(entry, authorMid) {
    // A modern draft article_id is not a public cv/opus identifier.
    // Without an explicit website URL, retain pending state instead of guessing.
    const target = entry.publicUrl ?? this.publicFor?.(entry.id);
    if (!target) return null;
    // Only a page and images visible without the author session can finish review.
    this.publicContext ??= this.context.browser().newContext({ locale: 'zh-CN', serviceWorkers: 'block' });
    const context = await this.publicContext;
    const page = await context.newPage();
    try {
      const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      if (response?.status() === 404) return null;
      if (!response?.ok() || [403, 412, 429].includes(response.status())) fail('WEBSITE_ACCESS_RESTRICTED', 'Bilibili public article access was refused.');
      const url = page.url().split('?')[0];
      if (!publicBilibiliUrl(url)) fail('PUBLISHED_READ_UNCONFIRMED', 'The public article redirected to an unrecognized URL.');
      const holder = page.locator('.article-holder,.opus-module-content');
      await holder.first().waitFor({ state: 'visible', timeout: 30_000 });
      if (await holder.count() !== 1) fail('PUBLISHED_READ_UNCONFIRMED', 'The public article body is ambiguous.');
      const identity = await page.evaluate(() => {
        const state = window.__INITIAL_STATE__;
        const basic = state?.detail?.basic;
        return {
          owner: String(basic?.uid ?? state?.readInfo?.author?.mid ?? state?.readInfo?.mid ?? ''),
          opusId: state?.detail?.id_str,
          cvId: basic?.comment_type === 12 && basic.rid_str === basic.comment_id_str ? basic.rid_str : undefined,
          collectionId: basic?.collection_id,
        };
      });
      if (identity.owner !== authorMid) fail('AUTHOR_MISMATCH', 'Cannot confirm the published article author.');
      const dest = new URL(url).pathname.replace(/\/$/, '');
      const requested = new URL(target).pathname.replace(/\/$/, '');
      if (dest.startsWith('/opus/') && identity.opusId !== dest.slice(6)) fail('PUBLISHED_READ_UNCONFIRMED', 'The public page does not identify the requested Opus.');
      if (requested !== dest && requested !== '/read/cv' + identity.cvId) fail('PUBLISHED_READ_UNCONFIRMED', 'The published address resolved to a different article.');
      if (dest.startsWith('/read/cv')) identity.cvId = dest.slice(8);
      const title = page.locator('h1.title,.opus-module-title');
      if (await title.count() !== 1) fail('PUBLISHED_READ_UNCONFIRMED', 'Cannot confirm the public title.');
      const images = holder.locator('img');
      await images.evaluateAll(nodes => { for (const image of nodes) if (image.loading === 'lazy') image.loading = 'eager'; });
      for (const image of await images.all()) await image.scrollIntoViewIfNeeded({ timeout: 3500 }).catch(() => {});
      let imagesLoaded = await images.evaluateAll(async nodes => {
        await Promise.all(nodes.filter(image => !image.complete).map(image => new Promise(resolve => {
          const done = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(done, 20000);
          image.addEventListener('load', done, { once: true });
          image.addEventListener('error', done, { once: true });
        })));
        return nodes.every(image => image.complete && image.naturalWidth > 0);
      });
      if (!imagesLoaded) {
        // A display resize can fail independently of the public CDN original.
        const urls = await images.evaluateAll(nodes => nodes
          .filter(image => !image.complete || !image.naturalWidth).map(image => image.getAttribute('src')));
        imagesLoaded = (await Promise.all(urls.map(async src => {
          const address = bilibiliImageUrl(src);
          if (!address) return false;
          try {
            const response = await context.request.get(address, { timeout: 12000, maxRedirects: 0 });
            try { return response.ok() && /^image\//i.test(response.headers()['content-type'] ?? '') && (await response.body()).length > 0; }
            finally { await response.dispose(); }
          } catch { return false; }
        }))).every(Boolean);
      }
      return { title: (await title.innerText()).trim(), html: await holder.innerHTML(), publicUrl: url, imagesLoaded, ...identity };
    } finally { await page.close(); }
  }
  async openPublished(published, guard) {
    if (!publicBilibiliUrl(published.publicUrl) || !decimalId(published.cvId)) fail('PUBLISHED_EDITOR_UNCONFIRMED', 'The public page did not establish an editable article ID.');
    const page = await this.context.newPage();
    const { cvId, opusId } = published;
    const address = new URL('https://member.bilibili.com/platform/upload/text/new-edit');
    address.search = new URLSearchParams({ aid: cvId, type: '3' });
    // A published update must never fall back to the draft or create endpoints.
    await page.route(url => {
      return (url.origin === 'https://api.bilibili.com' || url.origin === 'https://member.bilibili.com')
        && (url.pathname === opusCreatePath || url.pathname === opusEditPath
          || /^\/x\/(?:dynamic\/feed\/article\/draft|article\/creative\/(?:article|draft))\//.test(url.pathname));
    }, route => {
      const request = route.request();
      if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return route.fallback();
      if (request.method() !== 'POST' || !opusEditUrl(new URL(request.url())) || !guard.ready || guard.sent) return route.abort();
      if (!guard.accept(request)) {
        guard.reject?.();
        return route.abort();
      }
      guard.sent = true;
      return guard.inspect ? route.abort() : route.fallback();
    });
    try {
      const detail = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === 'https://api.bilibili.com' && url.pathname === articleDetailPath
          && url.searchParams.get('aid') === cvId && response.request().method() === 'GET';
      }, { timeout: 25000 }).then(async response => ({
        status: response.status(), data: response.ok() ? exactJson(await response.text()) : undefined,
      })).catch(() => null);
      await page.goto(address.href, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const controls = { page, ...await this.controls(page) };
      const currentUrl = new URL(controls.scope.url());
      const response = await detail;
      if ([403, 412, 429].includes(response?.status)) fail('WEBSITE_ACCESS_RESTRICTED', 'Bilibili refused access to the owned editor.');
      const data = response?.data?.data;
      if (!controls.modern || currentUrl.origin !== address.origin || currentUrl.pathname !== '/york/read-editor'
          || currentUrl.searchParams.get('aid') !== cvId || currentUrl.searchParams.get('type') !== '3'
          || response?.data?.code !== 0 || String(data?.id) !== cvId || data.title !== published.title
          || (opusId !== undefined && data.dyn_id_str !== opusId) || data.private_pub || data.only_fans) {
        fail('PUBLISHED_EDITOR_UNCONFIRMED', 'The owned editor could not confirm the public, original article.');
      }
      const collectionId = String(data.list?.id ?? '0');
      if (collectionId !== String(published.collectionId ?? '0') || collectionId !== '0' && !decimalId(collectionId)) {
        fail('PUBLISHED_EDITOR_UNCONFIRMED', 'The original article collection could not be confirmed.');
      }
      const originalCover = data.opus?.article?.cover?.[0]?.url ?? data.image_urls?.[0];
      const cover = originalCover ? bilibiliImageUrl(originalCover) : null;
      if (originalCover && !cover) fail('PUBLISHED_EDITOR_UNCONFIRMED', 'The original cover could not be verified.');
      const prefix = describeHtml(published.html).text.slice(0, 35);
      if (!prefix) fail('PUBLISHED_EDITOR_UNCONFIRMED', 'The original public body is unavailable.');
      await controls.scope.waitForFunction(({ title, prefix, selector }) => {
        const body = document.querySelector(selector);
        const field = document.querySelector('textarea[placeholder*="标题"]');
        return field?.value === title && body?.textContent.normalize('NFC').replace(/[\s\u200B-\u200D\uFEFF]/gu, '').includes(prefix);
      }, { title: data.title, prefix, selector: bodySelector }, { timeout: 20000 });
      return { ...controls, editUrl: address.href, collectionId, cover };
    } catch (error) { await page.close(); throw error; }
  }
  async inspectPublishedEditing(published) {
    const guard = { ready: false, inspect: true };
    const controls = await this.openPublished(published, guard);
    try {
      const previewTitle = '预览' + [...published.title].slice(0, 38).join('');
      await controls.title.fill(previewTitle);
      const button = controls.scope.getByRole('button', { name: '发布', exact: true }).filter({ visible: true });
      const updateReady = await button.count() === 1 && await button.isEnabled();
      let verifiedRequest = false;
      if (updateReady) {
        guard.accept = request => matchesPublishedUpdate(request, published, controls, previewTitle);
        const preview = controls.page.waitForRequest(request => request.method() === 'POST' && opusEditUrl(new URL(request.url())), { timeout: 9000 })
          .then(request => guard.accept(request)).catch(() => false);
        guard.ready = true;
        await button.click({ timeout: 8000 }).catch(() => {});
        verifiedRequest = await preview;
      }
      return { editUrl: controls.editUrl, cvId: published.cvId, collectionId: controls.collectionId, updateReady, verifiedRequest };
    } finally { await controls.page.close(); }
  }
  async updatePublished(entry, published, prepared, assets, onImage, outputDirectory, onBeforeSubmit) {
    const guard = { ready: false, sent: false };
    const controls = await this.openPublished(published, guard);
    try {
      await writeJson(path.join(outputDirectory, 'before-published.json'), await this.snapshot(controls));
      const expected = await this.writeEditor(controls, prepared, assets, entry, onImage, outputDirectory);
      const button = controls.scope.getByRole('button', { name: '发布', exact: true }).filter({ visible: true });
      if (await button.count() !== 1 || !await button.isEnabled()) fail('PUBLISH_FORM_UNSUPPORTED', 'The original article has no enabled native update control.');
      guard.accept = request => matchesPublishedUpdate(request, published, controls, expected.title);
      const completion = controls.page.waitForResponse(response => response.request().method() === 'POST' && opusEditUrl(new URL(response.url())), { timeout: 45000 })
        .then(async response => ({ status: response.status(), data: response.ok() ? exactJson(await response.text()) : undefined })).catch(() => null);
      const rejected = new Promise(resolve => { guard.reject = () => resolve(null); });
      await onBeforeSubmit(expected);
      guard.ready = true;
      await button.click({ timeout: 15000 }).catch(() => {});
      const receipt = await Promise.race([completion, rejected]);
      if (!guard.sent) fail('PUBLISH_NOT_SENT', 'The editor did not send a verified update for the original article.');
      if ([403, 412, 429].includes(receipt?.status)) fail('WEBSITE_ACCESS_RESTRICTED', 'Bilibili refused the original article update.');
      if (receipt?.data?.code !== 0) fail('PUBLISH_OUTCOME_UNKNOWN', 'The original article update was not acknowledged.');
      const returnedUrl = opusPublicationUrl(receipt.data);
      if (returnedUrl && returnedUrl !== published.publicUrl) fail('REGISTRY_CONFLICT', 'The update response identifies a different article.');
      return expected;
    } finally { await controls.page.close(); }
  }
  async submit(entry, prepared, onBeforeSubmit) {
    const controls = await this.open(entry.id);
    try {
      if (!compareBilibiliArticle(prepared, await this.snapshot(controls)).ok) fail('SAVED_DRAFT_MISMATCH', 'Draft content changed before publication.');
      if (controls.modern) {
        if (entry.publicUrl) fail('PUBLISH_FORM_UNSUPPORTED', 'A published modern article requires a validated update form.');
        const audience = await publicationAudience(controls.scope);
        if (audience.length !== 1 || !publicAudiences.includes(audience[0])) fail('PUBLISH_AUDIENCE_UNCONFIRMED', 'The editor must show one public audience before submitting.');
      }
      const submit = controls.scope.getByText(controls.modern ? '发布' : /^(?:提交文章|更新文章)$/, { exact: true }).filter({ visible: true });
      if (await submit.count() !== 1) fail('PUBLISH_FORM_UNSUPPORTED', 'The publication form needs validation before submission.');
      let sent = false;
      if (controls.modern) {
        await controls.page.route(opusCreateUrl, route => {
          if (route.request().method() !== 'POST') return route.fallback();
          if (sent) return route.abort();
          sent = true;
          return route.fallback();
        });
      }
      const completion = controls.page.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === 'POST' && (controls.modern ? opusCreateUrl(url) : /^\/x\/article\/creative\/article\/(?:add|addupdate|submit)$/.test(url.pathname));
      }, { timeout: 45_000 }).then(async response => ({ status: response.status(), ok: response.ok(), data: response.ok() ? exactJson(await response.text()) : undefined })).catch(() => null);
      // Persist the uncertainty boundary before the single native submit click.
      await onBeforeSubmit();
      await submit.click({ timeout: 15000 }).catch(() => {});
      const response = await completion;
      if (!response && controls.modern && !sent) fail('PUBLISH_NOT_SENT', 'The native editor did not send the publication request.');
      if ([403, 412, 429].includes(response?.status)) fail('WEBSITE_ACCESS_RESTRICTED', 'Bilibili refused publication traffic.');
      if (!response?.ok || response.data?.code !== 0) fail('PUBLISH_OUTCOME_UNKNOWN', 'No confirmed native submission response was observed. Reconcile this ID before another submission.');
      if (controls.modern) return { publicUrl: opusPublicationUrl(response.data) };
      const id = allocatedId(response.data);
      if (id && id !== entry.id) fail('REGISTRY_CONFLICT', 'The publication response targets another ID.');
    } finally { await controls.page.close(); }
  }
}
