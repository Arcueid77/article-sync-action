import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { bmpToPng, downloadImage } from './assets.mjs';
import { fail } from './errors.mjs';
import { canonicalMarkdown, csdnMediaHosts, editorAddress, publishedAddress, safeUrl, samePilotBody, samePilotOrCsdnMedia } from './publishing-source.mjs';
import { withTimeout } from './browser-timeout.mjs';

function findCsdnMediaUrl(value, seen = new Set()) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/https:\/\/[a-z0-9.-]+\/[^\s"'<>)]+/gi)) {
      const candidate = safeUrl(match[0]);
      if (candidate && csdnMediaHosts.includes(candidate.hostname)) return candidate.href;
    }
    return null;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return null;
  seen.add(value);
  for (const item of Array.isArray(value) ? value : Object.values(value)) {
    const found = findCsdnMediaUrl(item, seen);
    if (found) return found;
  }
  return null;
}

const definitions = {
  csdn: {
    composer: 'https://editor.csdn.net/md/',
    lists: ['https://mp.csdn.net/mp_blog/manage/article'],
    title: 'input.article-bar__title--input',
    editor: '.editor__inner',
    action: /^(发布文章|更新文章|发布)$/,
    confirm: /^(发布|发布文章|确认发布|立即发布)$/,
  },
  juejin: {
    composer: 'https://juejin.cn/editor/drafts/new',
    lists: ['https://juejin.cn/creator/content/article', 'https://juejin.cn/creator/content/article/drafts'],
    title: 'input.title-input, textarea.title-input',
    editor: '.CodeMirror',
    action: /^(发布|更新)$/,
    confirm: /^(提交审核|确认发布|更新)$/,
  },
};
const isCsdnDraftSave = url =>
  url.origin === 'https://bizapi.csdn.net' && url.pathname === '/blog-console-api/v3/mdeditor/saveArticle';
const csdnImportControl = 'input#import-markdown-file-input[type="file"][accept=".md"]';

export class CreatorPublisher {
  constructor(config, context) { this.config = config; this.context = context; this.ui = definitions[config.platform]; }

  async withPage(action) {
    const page = await this.context.newPage();
    try { return await action(page); }
    finally { await withTimeout(page.close(), 5000, 'BROWSER_CLOSE_FAILED', 'creator.page.close'); }
  }

  async go(page, url) {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
    if (response && [403, 412, 429].includes(response.status())) fail('WEBSITE_ACCESS_RESTRICTED', 'The creator portal refused this browser session.');
    if (/passport\.csdn\.net|login|passport/.test(new URL(page.url()).hostname + new URL(page.url()).pathname)) {
      fail('AUTH_REQUIRED', 'Sign in to the dedicated creator account.');
    }
    if (!response?.ok()) fail('CREATOR_PAGE_UNAVAILABLE', 'The native creator page could not be opened.');
  }

  async authorOn(page) {
    if (this.config.platform === 'csdn') {
      // The creator scripts use the account's server-issued UserName cookie.
      const cookies = await this.context.cookies('https://mp.csdn.net');
      const owner = cookies.find(cookie => cookie.name === 'UserName')?.value;
      if (!owner) fail('AUTH_REQUIRED', 'The CSDN creator account is not signed in.');
      if (!/^[\w-]{1,64}$/.test(owner)) fail('AUTHOR_UNCONFIRMED', 'CSDN returned an unrecognized account identifier.');
      if (this.config.author && owner.toLowerCase() !== this.config.author.toLowerCase()) fail('AUTHOR_MISMATCH', 'The CSDN creator account does not match.');
      const pageReady = page.getByPlaceholder('请输入标题关键词', { exact: true }).or(page.locator(this.ui.title)).filter({ visible: true }).first();
      await pageReady.waitFor({ state: 'visible', timeout: 10000 }).catch(() => fail('AUTH_REQUIRED', 'The CSDN creator controls are unavailable.'));
      return owner;
    }
    const header = page.locator('header, .main-header, .main-navigator, .creator-header');
    const profile = header.locator('a[href^="/user/"], a[href^="https://juejin.cn/user/"]').filter({ visible: true });
    if (!await profile.count()) {
      const avatar = header.locator('[class="avatar"], [class="avatar-wrapper"], .user-dropdown').filter({ visible: true }).first();
      if (await avatar.count()) await avatar.hover({ timeout: 2500 }).catch(() => {});
    }
    await profile.first().waitFor({ state: 'visible', timeout: 7000 }).catch(() => fail('AUTHOR_UNCONFIRMED', 'Cannot confirm the signed-in 掘金 profile in the creator header.'));
    const ids = await profile.evaluateAll(links => links.flatMap(link => {
      const url = new URL(link.href);
      const result = /^\/user\/([1-9]\d{3,30})(?:\/|$)/.exec(url.pathname);
      return url.origin === 'https://juejin.cn' && result ? [result[1]] : [];
    }));
    const owners = [...new Set(ids)];
    if (owners.length !== 1) fail('AUTHOR_UNCONFIRMED', 'The 掘金 creator header did not identify one logged-in account.');
    if (this.config.author && owners[0] !== this.config.author) fail('AUTHOR_MISMATCH', 'The 掘金 creator account does not match.');
    return owners[0];
  }

  async assertAuthor() {
    return this.withPage(async page => {
      await this.go(page, this.ui.lists.at(-1));
      return this.authorOn(page);
    });
  }

  async csdnInventory() {
    return this.withPage(async page => {
      const rows = new Map();
      const request = (filter, action) => {
        // Consume the request issued by the signed-in creator portal. The
        // browser retains the site's request headers and authentication.
        const pending = page.waitForResponse(response => {
          const url = new URL(response.url());
          return response.request().method() === 'GET'
            && url.origin === 'https://bizapi.csdn.net'
            && url.pathname === '/blog/phoenix/console/v1/article/list'
            && (url.searchParams.get('status') ?? 'all_v3') === filter;
        }, { timeout: 15000 }).catch(() => null);
        return action().then(async () => {
          const response = await pending;
          if (!response?.ok()) fail('INVENTORY_REQUEST_UNCONFIRMED', 'CSDN did not return a signed-in list response.');
          const data = await response.json().catch(() => null);
          if (data?.code !== 200 || !Array.isArray(data.data?.list)) {
            fail('INVENTORY_RESPONSE_UNCONFIRMED', 'CSDN did not return an owned article list.');
          }
          return data.data;
        });
      };
      const start = await request('all_v3', () => this.go(page, this.ui.lists[0]));
      await this.authorOn(page);
      for (const filter of ['all_v3', 'draft']) {
        const tab = page.locator('li.nav-item').filter({ hasText: /草稿箱/ }).filter({ visible: true });
        if (filter === 'draft' && await tab.count() !== 1) fail('INVENTORY_DRAFT_CONTROL_UNCONFIRMED', 'CSDN did not expose a unique drafts tab.');
        let data = filter === 'all_v3' ? start : await request(filter, () => tab.click({ timeout: 8000 }));
        const seen = new Set();
        const total = Number(data.total);
        for (let index = 1; index <= 80; index++) {
          const pageSize = Number(data.size);
          if (Number(data.page) !== index || !Number.isSafeInteger(total) || total < 0 || Number(data.total) !== total
              || !Number.isSafeInteger(pageSize) || pageSize < 1
              || data.list.length !== Math.min(pageSize, Math.max(0, total - seen.size))) {
            fail('INVENTORY_PAGING_UNCONFIRMED', 'CSDN did not confirm the complete owned list.');
          }
          for (const article of data.list) {
            const id = String(article?.articleId ?? '');
            if (!/^[1-9]\d{0,30}$/.test(id) || (typeof article.articleId === 'number' && !Number.isSafeInteger(article.articleId))
                || typeof article.title !== 'string' || !article.title.trim() || seen.has(id)) {
              fail('INVENTORY_ARTICLE_UNCONFIRMED', 'The CSDN list contains a missing or repeated article identity.');
            }
            seen.add(id);
            if (rows.has(id) && rows.get(id).title !== article.title) {
              fail('INVENTORY_ARTICLE_UNCONFIRMED', 'CSDN returned conflicting titles for the same article.');
            }
            const editorUrl = Number(article.editorType) === 1 ? this.ui.composer + '?articleId=' + id : undefined;
            const publicUrl = filter === 'all_v3' ? publishedAddress(this.config, article.url ?? article.articleUrl) : undefined;
            rows.set(id, { ...rows.get(id), id, title: article.title, ...(filter === 'draft' && { draft: true }), ...(editorUrl && { editorUrl }), ...(publicUrl && { publicUrl }) });
          }
          if (seen.size === total) break;
          const next = page.locator('button.btn-next').filter({ visible: true });
          if (index === 80 || await next.count() !== 1 || !await next.isEnabled()) {
            fail('INVENTORY_PAGING_UNCONFIRMED', 'The CSDN list could not be paged to completion.');
          }
          data = await request(filter, () => next.click({ timeout: 8000 }));
        }
      }
      return [...rows.values()];
    });
  }

  async inventory() {
    if (this.config.platform === 'csdn') return this.csdnInventory();
    const items = new Map();
    for (const url of this.ui.lists) {
      await this.withPage(async page => {
        await this.go(page, url);
        await this.authorOn(page);
        const urls = new Set();
        for (let n = 0; n < 80; n++) {
          const list = page.locator('main, [role="main"], .article-list, .article-manage, .manage-content').filter({ visible: true }).first();
          await list.waitFor({ state: 'visible', timeout: 8000 }).catch(() => fail('INVENTORY_UNCONFIRMED', 'The owned article list is not visible.'));
          const rows = await list.locator('a[href]').evaluateAll(nodes => nodes.map(a => ({ url: a.href, title: a.innerText.trim() })).filter(row => row.title));
          const articles = rows.flatMap(row => {
            const publicUrl = publishedAddress(this.config, row.url);
            const editorUrl = editorAddress(this.config.platform, row.url);
            if (!publicUrl && !editorUrl) return [];
            const id = editorUrl ? this.editorId(editorUrl) : this.publicId(publicUrl);
            return [{ id, title: row.title, ...(publicUrl && { publicUrl }), ...(editorUrl && { editorUrl }) }];
          });
            const next = page.locator('button.btn-next, button[aria-label="下一页"], [title="下一页"]').filter({ visible: true });
            const empty = list.getByText(/^(暂无数据|暂无文章|暂无草稿|暂无内容|还没有文章|还没有草稿)$/).filter({ visible: true });
            if (!articles.length && !await empty.count()) fail('INVENTORY_UNCONFIRMED', 'An owned list has neither verified rows nor an empty result.');
            // If the client changes how it paginates, do not declare the list complete.
            if (await next.count() > 1) fail('INVENTORY_UNCONFIRMED', 'The list has more than one next-page control.');
            for (const row of articles) {
              const key = row.publicUrl ?? row.editorUrl;
              if (urls.has(key)) fail('INVENTORY_UNCONFIRMED', 'The owned list repeated a previous page.');
              urls.add(key);
              items.set(key, row);
            }
            if (!await next.count() || !await next.isEnabled() || await next.getAttribute('aria-disabled') === 'true') break;
            if (n === 79) fail('INVENTORY_UNCONFIRMED', 'The bounded owned list scan could not finish.');
            const before = await list.innerText();
            await next.click({ timeout: 8000 });
            await page.waitForFunction(text => [...document.querySelectorAll('main, [role="main"], .article-list, .article-manage, .manage-content')]
              .find(el => el.getClientRects().length)?.innerText !== text, before, { timeout: 8000 })
              .catch(() => fail('INVENTORY_UNCONFIRMED', 'The next owned page did not load.'));
          }
      });
    }
    return [...items.values()];
  }

  editorId(address) {
    const url = new URL(address);
    return this.config.platform === 'csdn' ? url.searchParams.get('articleId') : url.pathname.split('/').at(-1);
  }

  publicId(address) { return new URL(address).pathname.replace(/\/$/, '').split('/').at(-1); }

  async controls(page) {
    const title = page.locator(this.ui.title);
    const editor = page.locator(this.ui.editor).filter({ visible: true });
    try {
      await editor.first().waitFor({ state: 'visible', timeout: 12000 });
      if (this.config.platform === 'csdn' && !await title.first().isVisible()) {
        const display = page.locator('.article-bar__title-display').filter({ visible: true });
        await display.waitFor({ state: 'visible', timeout: 8000 });
        if (await display.count() !== 1) fail('EDITOR_UNCONFIRMED', 'The CSDN title display is ambiguous.');
        await display.click({ timeout: 6000 });
      }
      await title.first().waitFor({ state: 'visible', timeout: 10000 });
    } catch {
      fail('EDITOR_UNCONFIRMED', 'The native Markdown editor did not load.');
    }
    if (await title.count() !== 1 || await editor.count() !== 1) fail('EDITOR_UNCONFIRMED', 'The native editor has ambiguous controls.');
    // The title control remains in the DOM when it collapses after blur.
    return { title, editor };
  }

  async value(editor) {
    return editor.evaluate(node => node.CodeMirror?.getValue() ?? node.innerText);
  }

  async importCsdnDraft(page, prepared, { editor, title }) {
    const location = new URL(page.url());
    const composer = new URL(this.ui.composer);
    const initialTitle = (await title.inputValue()).trim();
    const initialBody = canonicalMarkdown(await this.value(editor));
    const tutorial = initialTitle === '【无标题】'
      && (!initialBody || (initialBody.includes('# 欢迎使用Markdown编辑器') && initialBody.includes('这是你第一次使用')));
    if (location.origin !== composer.origin || !/^\/md\/?$/.test(location.pathname) || location.searchParams.has('articleId')
        || !(tutorial || (!initialTitle && !initialBody))) {
      fail('NEW_DRAFT_UNCONFIRMED', 'CSDN did not open a new, unbound Markdown document.');
    }

    const file = page.locator(csdnImportControl);
    const filename = prepared.slug + '.md';
    if (await file.count() !== 1) fail('EDITOR_IMPORT_CONTROL_UNCONFIRMED', 'CSDN did not expose one Markdown file input.');
    await file.setInputFiles({ name: filename, mimeType: 'text/markdown', buffer: Buffer.from(prepared.markdown, 'utf8') });
    await page.waitForFunction(({ selector, titleSelector, slug }) =>
      document.querySelector(selector)?.value === '' && document.querySelector(titleSelector)?.value === slug,
    { selector: csdnImportControl, titleSelector: this.ui.title, slug: prepared.slug }, { timeout: 12000 })
      .catch(() => fail('EDITOR_IMPORT_STATE_UNCONFIRMED', 'CSDN did not switch to the imported Markdown document.'));

    const more = page.locator('button.navigation_bar_more_actions_trigger').filter({ visible: true });
    const exportMenu = page.locator('.more-actions-popup').getByRole('button', { name: '导出', exact: true });
    const exportMarkdown = page.locator('.side-bar__panel--menu').getByText(/^导出为\s*Markdown\s*文件$/);
    try {
      await more.click({ timeout: 8000 });
      await exportMenu.click({ timeout: 8000 });
      await exportMarkdown.waitFor({ state: 'visible', timeout: 8000 });
    } catch {
      fail('EDITOR_EXPORT_CONTROL_UNCONFIRMED', 'CSDN did not expose its native Markdown export.');
    }
    const download = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      exportMarkdown.click({ timeout: 8000 }),
    ]).then(([result]) => result, () => fail('EDITOR_EXPORT_UNCONFIRMED', 'CSDN did not download the native Markdown export.'));
    if (download.suggestedFilename() !== filename) fail('EDITOR_EXPORT_ID_MISMATCH', 'CSDN exported a different document.');
    const exported = await withTimeout(download.path(), 8000, 'EDITOR_EXPORT_UNCONFIRMED', 'csdn.download.path');
    if ((await stat(exported)).size > 5_242_880) fail('EDITOR_EXPORT_UNCONFIRMED', 'The Markdown export exceeded the editor file limit.');
    const actual = canonicalMarkdown(await readFile(exported, 'utf8'));
    const expected = canonicalMarkdown(prepared.markdown);
    if (actual !== expected) {
      let matchingPrefix = 0;
      while (matchingPrefix < Math.min(actual.length, expected.length) && actual[matchingPrefix] === expected[matchingPrefix]) {
        matchingPrefix++;
      }
      console.log(JSON.stringify({
        event: 'csdn_markdown_export_mismatch', expectedLength: expected.length, actualLength: actual.length, matchingPrefix,
        transferPlaceholder: /\[外链图片转存(?:中|失败)/.test(actual),
        sourceLinkPresent: actual.includes(prepared.sourceUrl),
        imageLinksPresent: (prepared.assets ?? []).filter(asset => actual.includes(asset.url)).length,
      }));
      fail('EDITOR_FORMAT_MISMATCH', 'The Markdown exported by CSDN differs from the source.');
    }
  }

  async probeCsdnImport(prepared) {
    return this.withPage(async page => {
      await page.route(/^https?:\/\//, route =>
        ['GET', 'HEAD', 'OPTIONS'].includes(route.request().method()) ? route.fallback() : route.abort('blockedbyclient'));
      await page.routeWebSocket('**/*', socket => socket.close());
      await this.go(page, this.ui.composer);
      await this.importCsdnDraft(page, prepared, await this.controls(page));
      return true;
    });
  }

  async read(entry) {
    const address = editorAddress(this.config.platform, entry.editorUrl);
    if (!address) fail('EDITOR_BINDING_REQUIRED', 'The native draft/edit address must be recorded first.');
    return this.withPage(async page => {
      if (this.config.platform === 'csdn') return this.openCsdnArticle(page, entry);
      await this.go(page, address);
      if (editorAddress(this.config.platform, page.url()) !== address) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The creator redirected to a different draft.');
      if (this.editorId(address) !== entry.id) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The creator editor ID did not match.');
      const { title, editor } = await this.controls(page);
      if (!await title.inputValue()) fail('EDITOR_UNCONFIRMED', 'The server draft has not loaded its title.');
      return { id: entry.id, title: await title.inputValue(), markdown: await this.value(editor), editorUrl: address, publicUrl: entry.publicUrl };
    });
  }

  async openCsdnArticle(page, entry) {
    const address = editorAddress('csdn', entry.editorUrl);
    if (!address || this.editorId(address) !== entry.id) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The CSDN editor ID does not match.');
    const remote = page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET'
        && url.origin === 'https://bizapi.csdn.net'
        && url.pathname === '/blog-console-api/v3/editor/getArticle'
        && url.searchParams.get('id') === entry.id;
    }, { timeout: 16000 }).catch(() => null);
    await this.go(page, address);
    if (editorAddress('csdn', page.url()) !== address) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'CSDN opened a different editor.');
    const response = await remote;
    const result = response?.ok() ? await response.json().catch(() => null) : null;
    const saved = result?.data;
    if (result?.code !== 200 || String(saved?.article_id) !== entry.id || !saved?.title || typeof saved.markdowncontent !== 'string') {
      fail('EDITOR_READ_UNCONFIRMED', 'CSDN did not confirm the stored Markdown under this editor ID.');
    }
    // These status values are the ones displayed by the CSDN creator portal.
    const status = String(saved.status ?? '');
    const creatorState = status === '1' ? 'published' : status === '2' ? 'draft'
      : ['7', '16'].includes(status) ? 'in_review' : ['6', '9', '99'].includes(status) ? 'rejected' : 'unknown';
    const publicAudience = saved.read_type === 'public';
    return {
      id: entry.id, title: saved.title, markdown: saved.markdowncontent, editorUrl: address, publicUrl: entry.publicUrl,
      creatorState, creatorStatus: /^\d{1,3}$/.test(status) ? status : null,
      publicAudience, published: creatorState === 'published',
    };
  }

  async uploadCsdnImage(bytes, filename) {
    return this.withPage(async page => {
      await page.route(isCsdnDraftSave, route => route.abort('blockedbyclient'));
      await page.routeWebSocket('**/*', socket => socket.close());
      let resolveUpload;
      const uploadedResponse = new Promise(resolve => { resolveUpload = resolve; });
      page.on('response', async response => {
        try {
          const host = new URL(response.url()).hostname;
          if (!/(?:\.|^)(?:csdn\.net|csdnimg\.cn|aliyuncs\.com|myhuaweicloud\.com)$/i.test(host) || !response.ok()) return;
          const type = response.headers()['content-type'] ?? '';
          if (!/json|text/i.test(type)) return;
          const found = findCsdnMediaUrl(await response.text().catch(() => ''));
          if (found) resolveUpload(found);
        } catch { /* Ignore unrelated responses. */ }
      });
      await this.go(page, this.ui.composer);
      const { editor } = await this.controls(page);
      const initialEditor = await this.value(editor);
      const inputSelector = 'input.cfw-file-input[type="file"], input[type="file"][accept*="image"]';
      const editorUpload = page.waitForFunction(({ selector, before }) => {
        const text = document.querySelector(selector)?.innerText ?? '';
        return text !== before && /https:\/\/[^\s)]+/.test(text);
      }, { selector: this.ui.editor, before: initialEditor }, { timeout: 28000 })
        .then(async () => findCsdnMediaUrl(await this.value(editor)), () => null);
      const file = page.locator(inputSelector).first();
      if (!await file.count()) {
        const button = page.locator('button[data-title^="图片"]').filter({ visible: true }).first();
        if (await button.count() !== 1) fail('IMAGE_UPLOAD_UI_CHANGED', 'CSDN did not expose an image upload control.');
        await button.click({ timeout: 6000 });
        await file.waitFor({ state: 'attached', timeout: 8000 }).catch(() => fail('IMAGE_UPLOAD_UI_CHANGED', 'CSDN image file input did not attach.'));
      }
      await file.setInputFiles({ name: filename, mimeType: 'image/png', buffer: bytes });
      let url = await Promise.race([
        uploadedResponse,
        editorUpload,
        new Promise(resolve => setTimeout(() => resolve(null), 6000)),
      ]);
      if (!url) {
        const button = page.locator('button[data-title^="图片"]').filter({ visible: true }).first();
        if (await button.count() === 1) {
          await button.click({ timeout: 6000 }).catch(() => {});
          const visibleInput = page.locator(inputSelector).first();
          if (await visibleInput.count() === 1) {
            await visibleInput.setInputFiles({ name: filename, mimeType: 'image/png', buffer: bytes });
          }
        }
        url = await Promise.race([
          uploadedResponse,
          editorUpload,
          new Promise(resolve => setTimeout(() => resolve(null), 22000)),
        ]);
      }
      const verified = safeUrl(url);
      if (!verified || !csdnMediaHosts.includes(verified.hostname)) fail('IMAGE_UPLOAD_FAILED', 'CSDN did not return a verified image CDN URL.');
      return verified.href;
    });
  }

  async prepareCsdnAssets(prepared, storedCsdn) {
    if (this.config.platform !== 'csdn') return prepared;
    const bmpAssets = (prepared.assets ?? []).filter(asset => /\.bmp$/i.test(new URL(asset.url).pathname));
    const hasUnconvertedBmp = Boolean(storedCsdn && bmpAssets.some(asset => storedCsdn.markdown.includes(asset.url)));
    if (storedCsdn && !hasUnconvertedBmp && await samePilotOrCsdnMedia(this.config, prepared, storedCsdn)) {
      return { ...prepared, markdown: storedCsdn.markdown };
    }
    if (!bmpAssets.length) return prepared;
    let updated = prepared.markdown;
    for (const asset of bmpAssets) {
      const downloaded = await downloadImage(asset.url, this.config);
      const png = await bmpToPng(downloaded.bytes);
      const baseName = path.basename(new URL(asset.url).pathname, '.bmp') || 'image';
      const uploadedUrl = await this.uploadCsdnImage(png, baseName + '.png');
      updated = updated.replaceAll(asset.url, uploadedUrl);
    }
    return { ...prepared, markdown: updated };
  }

  async publishCsdn(page, prepared, entry) {
    await page.bringToFront();
    const toolbar = page.locator('button.btn-publish').filter({ visible: true });
    const trigger = await toolbar.count() === 1
      ? toolbar : page.getByRole('button', { name: this.ui.action }).filter({ visible: true });
    const dialog = page.locator('[role="dialog"]:has(.publish-article-modal__body), [role="dialog"][aria-label="Insert publishArticle"]').filter({ visible: true });
    // CSDN's Vue error handler consumes component failures before Playwright's
    // pageerror event. Record only modal lifecycle and sanitized error types.
    const editorTrace = await page.evaluateHandle(() => {
      const root = document.querySelector('.app')?.__vue__?.$root;
      const trace = { vueRoot: Boolean(root), modalTransitions: [], vueErrors: [], accountCallbacks: [], formMounted: false, notice: false };
      const store = root?.$store;
      store?.subscribe?.(({ type }, state) => {
        if (trace.modalTransitions.length >= 12 || !['modal/setStack', 'modal/setHidden'].includes(type)) return;
        trace.modalTransitions.push({
          publish: state.modal?.stack?.[0]?.type === 'publishArticle',
          open: Boolean(state.modal?.stack?.length),
          hidden: Boolean(state.modal?.hidden),
        });
      });
      const config = root?.constructor?.config;
      if (config) {
        const original = config.errorHandler;
        config.errorHandler = function (error, component, phase) {
          if (trace.vueErrors.length < 8) {
            const property = String(error?.message ?? '').match(/Cannot read properties of (?:undefined|null) \(reading '([a-z0-9_$]{1,30})'\)/i)?.[1];
            const kind = ['TypeError', 'ReferenceError', 'SyntaxError', 'Error'].includes(error?.name) ? error.name : 'other';
            trace.vueErrors.push({
              kind, property,
              phase: /^[a-z ]{1,26}$/i.test(phase ?? '') ? phase : undefined,
              publishComponent: Boolean(component?.$el?.matches?.('.modal__publish-article, .publish-article-modal__body')),
            });
          }
          return original?.call(this, error, component, phase);
        };
      }
      const loginBox = window.csdn?.loginBox;
      const nativeKey = loginBox?.key;
      if (typeof nativeKey === 'function') {
        loginBox.key = function (options, ...args) {
          if (options?.biz !== 'blog' || options?.subBiz !== 'article' || trace.accountCallbacks.length >= 6) {
            return nativeKey.call(this, options, ...args);
          }
          const call = { alreadyOpen: Boolean(this.self2), riskCheck: Boolean(options.riskCheck), callback: null };
          trace.accountCallbacks.push(call);
          const observed = { ...options };
          for (const name of ['cb', 'error']) {
            if (typeof options[name] !== 'function') continue;
            observed[name] = function (...parameters) {
              call.callback = name;
              try {
                return options[name].apply(this, parameters);
              } catch (error) {
                call.callbackError = /^(TypeError|ReferenceError|SyntaxError|Error)$/.test(error?.name ?? '') ? error.name : 'other';
                throw error;
              }
            };
          }
          return nativeKey.call(this, observed, ...args);
        };
      }
      const observer = new MutationObserver(() => {
        trace.formMounted ||= Boolean(document.querySelector('.publish-article-modal__body'));
        if (trace.notice) return;
        const notices = [...document.querySelectorAll('[role="alert"], .notice__text, .notice, .el-message')];
        trace.notice = notices.some(element => element.getClientRects().length && /安全口令|密钥|安全验证|验证码|实名认证/.test(element.textContent));
      });
      observer.observe(document.body, { childList: true, subtree: true });
      return trace;
    });
    const accountChecks = {};
    const scriptErrors = new Set();
    page.on('pageerror', error => {
      const property = error.message.match(/Cannot read properties of (?:undefined|null) \(reading '([a-z0-9_$]{1,30})'\)/i)?.[1];
      const kind = ['TypeError', 'ReferenceError', 'SyntaxError', 'Error'].includes(error.name) ? error.name : 'other';
      scriptErrors.add(property ? kind + '.' + property : kind);
    });
    page.on('response', async response => {
      const url = new URL(response.url());
      if (url.origin !== 'https://passport.csdn.net' || response.request().method() !== 'POST') return;
      if (url.pathname === '/v1/api/check/userstatus') {
        const result = await response.json().catch(() => null);
        const detail = result?.detail;
        accountChecks.status = {
          http: response.status(), active: typeof result?.status === 'boolean' ? result.status : null,
          detail: ['deleted', 'activate', 'speechForbidden', 'bindWeiXin', 'bindWeChat', 'bindThird'].includes(detail)
            ? detail : detail ? 'other' : null,
        };
      } else if (url.pathname === '/v1/api/user/risk/check') {
        const result = await response.json().catch(() => null);
        accountChecks.risk = { http: response.status(), code: /^\d{3,5}$/.test(result?.code ?? '') ? Number(result.code) : null };
      }
    });
    let sent;
    let rejected = false;
    let rejectionReasons = [];
    let notifyRejected;
    const rejectedSignal = new Promise(resolve => { notifyRejected = () => resolve(null); });
    let submitAuthorized = false;
    await page.route(isCsdnDraftSave, route => {
      const request = route.request();
      if (request.method() !== 'POST') return route.fallback();
      if (!submitAuthorized) return route.abort('blockedbyclient');
      let body;
      try { body = request.postDataJSON(); } catch { /* An unreadable request is unsafe to submit. */ }
      if (body?.pubStatus === 'draft') return route.abort('blockedbyclient');
      const reasons = [];
      if (sent) reasons.push('duplicate_submit');
      if (!body || typeof body !== 'object') {
        reasons.push('unreadable_body');
      } else {
        if (String(body.id) !== entry.id) reasons.push('id_mismatch');
        if (body.title !== prepared.title) reasons.push('title_mismatch');
        if (body.pubStatus !== 'publish') {
          const kind = typeof body.pubStatus === 'string' && /^[a-z0-9_-]{1,20}$/i.test(body.pubStatus) ? body.pubStatus : typeof body.pubStatus;
          reasons.push('pubStatus:' + kind);
        }
        if (body.status !== 0) {
          const kind = typeof body.status === 'number' && Number.isSafeInteger(body.status) ? body.status : typeof body.status;
          reasons.push('status:' + kind);
        }
        if (body.readType !== 'public') {
          const kind = typeof body.readType === 'string' && /^[a-z0-9_-]{1,20}$/i.test(body.readType) ? body.readType : typeof body.readType;
          reasons.push('readType:' + kind);
        }
        if (Number(body.sync_git_code ?? 0) !== 0) reasons.push('sync_git_code');
        if (typeof body.markdowncontent !== 'string' || !body.markdowncontent.trim()) {
          reasons.push('empty_markdown');
        } else {
          if (/\[外链图片转存(?:中|失败)/.test(body.markdowncontent)) reasons.push('transfer_placeholder');
          if (/img-home\.csdnimg\.cn\/images\/20230724024159\.png\?origin_url=/.test(body.markdowncontent)) reasons.push('failed_origin_url');
        }
      }
      if (reasons.length) {
        rejected = true;
        rejectionReasons = reasons;
        notifyRejected?.();
        return route.abort('blockedbyclient');
      }
      sent = request;
      return route.fallback();
    });
    let phase = 'title';
    try {
      await page.waitForFunction(({ selector, expected }) => document.querySelector(selector)?.value === expected,
        { selector: this.ui.title, expected: prepared.title }, { timeout: 14000 });
      phase = 'toolbar';
      await trigger.click({ timeout: 15000 });
      phase = 'dialog';
      try {
        await dialog.waitFor({ state: 'visible', timeout: 18000 });
      } catch (error) {
        const editor = await editorTrace.jsonValue();
        const securityGate = page.locator('iframe[src*="passport.csdn.net"], .passport-login-container2, .login-mark').filter({ visible: true });
        if (editor.notice || editor.formMounted || accountChecks.status?.active !== true ||
            await securityGate.count() || await page.evaluate(() => Boolean(window.csdn?.loginBox?.self2))) throw error;
        // The toolbar opens a form. Use its supported keyboard activation if
        // the signed-in click completed without opening one.
        phase = 'keyboard-dialog';
        await trigger.press('Enter', { timeout: 8000 });
        await dialog.waitFor({ state: 'visible', timeout: 20000 });
      }
    } catch {
      const controls = await page.evaluate(() => {
        const visible = element => element.getClientRects().length > 0;
        const has = selector => [...document.querySelectorAll(selector)].some(visible);
        const login = has('iframe[src*="passport.csdn.net"], .passport-login-container2, .login-mark');
        const notices = [...document.querySelectorAll('[role="alert"], .notice__text, .notice, .el-message')].filter(visible)
          .map(element => element.textContent).join(' ');
        return {
          toolbar: has('button.btn-publish'), formBody: has('.publish-article-modal__body'),
          dialogs: [...document.querySelectorAll('[role="dialog"]')].filter(visible).length,
          login, loginCheckPending: Boolean(window.csdn?.loginBox?.self2), titleNotice: /标题长度/.test(notices),
          securityNotice: /安全口令|密钥|安全验证|验证码|实名认证/.test(notices),
        };
      }).catch(() => null);
      const editor = await editorTrace.jsonValue().catch(() => null);
      console.log(JSON.stringify({ event: 'csdn_publish_form_unconfirmed', phase, controls, accountChecks, scriptErrors: [...scriptErrors], editor }));
      if (controls?.login || controls?.securityNotice || editor?.notice) fail('USER_ACTION_REQUIRED', 'CSDN requires an account or security check before publication.');
      fail('PUBLISH_FORM_UNCONFIRMED', 'CSDN did not show its publication form.');
    }
    await editorTrace.dispose();
    // The GitCode backup row contains already-agreed policy text even when
    // backup is off. Only actionable consent or a live account prompt blocks.
    const consent = dialog.getByRole('checkbox', { name: /我已阅读|(?:同意|接受).*协议/ }).filter({ visible: true });
    const accountPrompt = dialog.getByText(/(?:请先|需要|请完成).{0,16}(?:安全验证|验证码|实名认证)/).filter({ visible: true });
    if (await consent.count() || await accountPrompt.count()) {
      console.log(JSON.stringify({ event: 'csdn_publish_form_unconfirmed', phase: 'account-or-consent' }));
      fail('USER_ACTION_REQUIRED', 'The CSDN publication form requires an account or agreement action.');
    }
    const audience = dialog.locator('input[type="radio"][value="public"]');
    if (await audience.count() !== 1 || !await audience.isChecked()) {
      console.log(JSON.stringify({ event: 'csdn_publish_form_unconfirmed', phase: 'audience' }));
      fail('PUBLISH_FORM_UNCONFIRMED', 'The CSDN article is not set to public.');
    }
    const backup = dialog.locator('.gitcode-box input[type="checkbox"]');
    if (await backup.count() === 1 && await backup.isChecked()) {
      await dialog.locator('.gitcode-box .el-checkbox').click({ timeout: 5000 });
      if (await backup.isChecked()) fail('PUBLISH_FORM_UNCONFIRMED', 'CSDN still has GitCode backup selected.');
    }
    const selectedTags = dialog.locator('.mark_selection_title_el_tag .mark_selection_box_el_tag');
    const addTag = dialog.getByRole('button', { name: '添加文章标签' });
    if (!await selectedTags.count() && await addTag.isVisible()) {
      await addTag.click({ timeout: 6000 });
      const picker = dialog.locator('.mark_selection_box');
      const search = picker.getByPlaceholder(/请输入文字搜索/);
      const candidates = [...new Set([...(prepared.tags ?? []), '人工智能'])];
      for (const tag of candidates) {
        await search.fill(tag, { timeout: 5000 });
        const options = picker.locator('.el-autocomplete-suggestion__list li, .mark_add_tag_right .mark-option');
        const exact = options.filter({ hasText: new RegExp('^\\s*' + tag.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') + '\\s*$', 'i') });
        if (await exact.first().waitFor({ state: 'visible', timeout: 2400 }).then(() => true, () => false)) {
          await exact.first().click({ timeout: 5000 });
          break;
        }
      }
      if (await picker.isVisible()) await picker.getByRole('button', { name: '关闭' }).click({ timeout: 5000 });
      if (!await selectedTags.count()) {
        console.log(JSON.stringify({ event: 'csdn_publish_form_unconfirmed', phase: 'tag-picker' }));
        fail('PUBLISH_FORM_UNCONFIRMED', 'CSDN did not accept a publication tag.');
      }
    }
    const submit = dialog.getByRole('button', { name: this.ui.confirm }).filter({ visible: true });
    if (await submit.count() !== 1 || !await submit.isEnabled()) {
      console.log(JSON.stringify({ event: 'csdn_publish_form_unconfirmed', phase: 'submit' }));
      fail('PUBLISH_FORM_UNCONFIRMED', 'CSDN did not offer one enabled publish button.');
    }

    const receipt = page.waitForResponse(response =>
      response.request() === sent && isCsdnDraftSave(new URL(response.url())), { timeout: 60000 })
      .catch(() => null);
    submitAuthorized = true;
    await submit.click({ timeout: 8000 }).catch(() => {});
    const response = await Promise.race([receipt, rejectedSignal]);
    const result = response ? await response.json().catch(() => null) : null;
    if (response?.status() === 401 || result?.code === 401) fail('AUTH_REQUIRED', 'CSDN rejected the creator session.');
    if ([403, 429].includes(response?.status())) fail('WEBSITE_ACCESS_RESTRICTED', 'CSDN refused the publication request.');
    if (response?.status() === 400 && [400300001, 400300011, 400300012, 400300013].includes(Number(result?.code))) {
      console.log(JSON.stringify({
        event: 'csdn_publication_limit', id: entry.id, providerCode: Number(result.code),
        postedCount: /^\d{1,3}$/.test(result.postedCount ?? '') ? Number(result.postedCount) : null,
      }));
      fail('CSDN_DAILY_LIMIT', 'CSDN rejected the submission because the daily publication limit was reached.');
    }
    if (!sent) {
      console.log(JSON.stringify({ event: 'csdn_publish_not_sent', rejected, rejectionReasons, formVisible: await dialog.isVisible() }));
      fail('PUBLISH_FORM_UNCONFIRMED', 'No matching public CSDN submission was sent.');
    }
    if (response?.ok() && result?.code === 200 && String(result?.data?.id) !== entry.id) {
      fail('ARTICLE_IDENTITY_UNCONFIRMED', 'CSDN returned a different article ID.');
    }
    console.log(JSON.stringify({
      event: 'csdn_publish_response', id: entry.id, status: response?.status() ?? null,
      providerCode: Number.isInteger(result?.code) ? result.code : null,
    }));
    const publicUrl = publishedAddress(this.config, 'https://blog.csdn.net/' + this.config.author + '/article/details/' + entry.id);
    return { id: entry.id, editorUrl: entry.editorUrl, publicUrl };
  }

  async write(prepared, entry, { publish, current, onAllocated }) {
    return this.withPage(async page => {
      const csdn = this.config.platform === 'csdn';
      const newCsdnDraft = csdn && !entry?.id;
      let target = prepared;
      let allowCsdnSave = false;
      let sentCsdnSave = false;
      let rejectedCsdnSave = false;
      let nativeValidationRan = false;
      let saveNetworkError;
      const guardCsdnSave = route => {
        if (route.request().method() !== 'POST') return route.fallback();
        // The editor can autosave. Let one native creation through only after
        // the imported body and the intended title have both been confirmed.
        if (!allowCsdnSave || sentCsdnSave) return route.abort('blockedbyclient');
        let body;
        try { body = route.request().postDataJSON(); } catch { /* Treat an unreadable body as a mismatch. */ }
        if (body?.id || body?.pubStatus !== 'draft' || body.status !== 2 || body.title !== target.title
            || canonicalMarkdown(body.markdowncontent) !== canonicalMarkdown(target.markdown)) {
          rejectedCsdnSave = true;
          return route.abort('blockedbyclient');
        }
        sentCsdnSave = true;
        return route.fallback();
      };
      if (newCsdnDraft) {
        await page.route(isCsdnDraftSave, guardCsdnSave);
        page.on('console', message => {
          if (message.text().startsWith('发布数据')) nativeValidationRan = true;
        });
        page.on('requestfailed', request => {
          if (!sentCsdnSave || request.method() !== 'POST' || !isCsdnDraftSave(new URL(request.url()))) return;
          const reason = request.failure()?.errorText;
          if (/^net::ERR_[A-Z0-9_]+$/.test(reason ?? '') && reason !== 'net::ERR_BLOCKED_BY_CLIENT') saveNetworkError = reason;
        });
      }

      const address = entry?.editorUrl ?? this.ui.composer;
      const storedCsdn = csdn && entry?.id ? await this.openCsdnArticle(page, entry) : null;
      if (!storedCsdn) await this.go(page, address);
      if (entry?.editorUrl && editorAddress(this.config.platform, page.url()) !== address) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The creator redirected to a different draft.');
      if (storedCsdn && current && !await samePilotOrCsdnMedia(this.config, current, storedCsdn)) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The CSDN draft changed after the verification read.');
      target = await this.prepareCsdnAssets(prepared, storedCsdn);
      if (storedCsdn && publish && samePilotBody(target, storedCsdn)) return this.publishCsdn(page, target, entry);
      let { title, editor } = await this.controls(page);
      const storedTitle = await title.inputValue();
      if (!storedCsdn && current && (current.title !== storedTitle || canonicalMarkdown(current.markdown) !== canonicalMarkdown(await this.value(editor)))) {
        fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The native editor changed after the verification read.');
      }
      const origin = new URL(page.url()).origin;
      if (origin !== new URL(this.ui.composer).origin) fail('EDITOR_ORIGIN_UNCONFIRMED', 'The native editor switched origins.');
      if (newCsdnDraft) {
        await this.importCsdnDraft(page, target, { title, editor });
        ({ title } = await this.controls(page));
        await title.fill(target.title);
        await title.press('Enter');
        await page.waitForFunction(expected =>
          document.querySelector('.article-bar__title-display')?.textContent.trim() === expected,
        target.title, { timeout: 8000 }).catch(() => fail('EDITOR_TITLE_MISMATCH', 'CSDN did not commit the intended title.'));
      } else {
        if (!entry?.id && storedTitle.trim()) fail('NEW_DRAFT_UNCONFIRMED', 'The editor did not open a blank draft.');
        await page.bringToFront();
        await this.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
        await title.fill(target.title);
        await editor.click({ timeout: 7000 });
        await page.evaluate(body => navigator.clipboard.writeText(body), target.markdown);
        await page.keyboard.press('Control+a');
        await page.keyboard.press('Control+v');
        if (await title.inputValue() !== target.title) fail('EDITOR_TITLE_MISMATCH', 'The native editor changed the intended title.');
        let markdown;
        if (csdn) {
          await page.evaluate(() => navigator.clipboard.writeText('__article_sync_copy_probe__'));
          await page.keyboard.press('Control+a');
          await page.keyboard.press('Control+c');
          markdown = await page.evaluate(() => navigator.clipboard.readText());
          await page.keyboard.press('ArrowRight');
          if (markdown === '__article_sync_copy_probe__') fail('EDITOR_COPY_UNCONFIRMED', 'CSDN did not return its native Markdown selection.');
        } else markdown = await this.value(editor);
        if (canonicalMarkdown(markdown) !== canonicalMarkdown(target.markdown)) {
          fail('EDITOR_FORMAT_MISMATCH', 'The native editor did not preserve the intended Markdown.');
        }
      }

      if (csdn && (newCsdnDraft || !publish)) {
        const save = page.locator('button[data-title="保存草稿"]').filter({ visible: true });
        if (await save.count() !== 1 || !await save.isEnabled()) fail('DRAFT_CONTROL_UNCONFIRMED', 'CSDN does not show an enabled native save button.');
        // The manual save can wait for the editor's background save cycle.
        const receipt = page.waitForResponse(response =>
          response.request().method() === 'POST' && isCsdnDraftSave(new URL(response.url())),
        { timeout: newCsdnDraft ? 65000 : 15000 }).catch(() => null);
        allowCsdnSave = true;
        await save.click({ timeout: 8000 });
        if (newCsdnDraft) {
          const response = await receipt;
          const result = response ? await response.json().catch(() => null) : null;
          const id = result?.data?.id;
          let createdEditor;
          if (response?.ok() && result?.code === 200 && (typeof id !== 'number' || Number.isSafeInteger(id)) && /^[1-9]\d{0,30}$/.test(String(id))) {
            createdEditor = this.ui.composer + '?articleId=' + id;
          } else if (!response && sentCsdnSave) {
            createdEditor = editorAddress('csdn', page.url());
          }
          if (!createdEditor) {
            const prompt = await page.locator('[role="dialog"], .login-mark, .modal__inner').filter({ visible: true })
              .getByText(/请先登录|重新登[录陆]|安全验证|验证码|实名认证/).filter({ visible: true }).count();
            console.log(JSON.stringify({
              event: 'csdn_draft_save_unconfirmed', nativeValidationRan, sentCsdnSave, rejectedCsdnSave, saveNetworkError,
              httpStatus: response?.status() ?? null, providerCode: Number.isInteger(result?.code) ? result.code : null,
              accountPrompt: prompt > 0,
            }));
            if (rejectedCsdnSave && !sentCsdnSave) fail('DRAFT_PAYLOAD_MISMATCH', 'The CSDN draft submission differed from the verified document.');
            if (response?.status() === 401 || result?.code === 401) fail('AUTH_REQUIRED', 'CSDN rejected the creator session when saving.');
            if ([403, 429].includes(response?.status())) fail('WEBSITE_ACCESS_RESTRICTED', 'CSDN restricted the draft save.');
            if (prompt) fail('USER_ACTION_REQUIRED', 'CSDN requests an account action before saving.');
            fail('DRAFT_SAVE_UNKNOWN', 'CSDN did not return an exact new draft ID.');
          }
          const created = { id: this.editorId(createdEditor), editorUrl: createdEditor };
          await onAllocated?.(created);
          if (!publish) return created;
          await page.unroute(isCsdnDraftSave, guardCsdnSave);
          const stored = await this.openCsdnArticle(page, created);
          if (!samePilotBody(target, stored)) fail('PUBLISH_FORM_UNCONFIRMED', 'The new CSDN draft differs from the intended article.');
          return this.publishCsdn(page, target, created);
        } else {
          await receipt;
        }
      }
      if (this.config.platform === 'juejin') {
        await page.getByText('保存成功', { exact: false }).first().waitFor({ state: 'visible', timeout: 20000 })
          .catch(() => fail('DRAFT_SAVE_UNKNOWN', '掘金 did not show a saved draft acknowledgement.'));
      }

      let edited = editorAddress(this.config.platform, page.url());
      if (!edited) {
        await page.waitForURL(value => Boolean(editorAddress(this.config.platform, String(value))), { timeout: 12000 }).catch(() => {});
        edited = editorAddress(this.config.platform, page.url());
      }
      if (!edited) fail('DRAFT_SAVE_UNKNOWN', 'The saved editor did not expose its exact draft address.');
      const id = this.editorId(edited);
      if (entry?.id && id !== entry.id) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The editor changed the article ID.');
      await onAllocated?.({ id, editorUrl: edited });
      if (!publish) return { id, editorUrl: edited };
      if (csdn) return this.publishCsdn(page, target, { id, editorUrl: edited, publicUrl: entry?.publicUrl });

      const trigger = page.getByRole('button', { name: this.ui.action }).filter({ visible: true });
      if (await trigger.count() !== 1 || !await trigger.isEnabled()) fail('PUBLISH_FORM_UNCONFIRMED', 'The native publication form did not open.');
      await trigger.click({ timeout: 8000 });
      const dialog = page.locator('[role="dialog"], .publish-popup, .publish-modal, .modal-publish').filter({ visible: true });
      if (await dialog.count() !== 1) fail('PUBLISH_FORM_UNCONFIRMED', 'The publication confirmation area is ambiguous.');
      if (await dialog.getByText(/我已阅读|同意.*协议|安全验证|验证码|实名认证/).filter({ visible: true }).count()) {
        fail('USER_ACTION_REQUIRED', 'The publication form requires an account or agreement action.');
      }
      const privateAudience = dialog.getByRole('radio', { name: /^(私密|仅自己|仅粉丝可见|付费)$|^(定时发布)$/ }).filter({ visible: true });
      for (const option of await privateAudience.all()) {
        if (await option.getAttribute('aria-checked') === 'true' || await option.isChecked().catch(() => false)) fail('PUBLISH_FORM_UNCONFIRMED', 'The publication form has a restricted audience.');
      }
      const submit = dialog.getByRole('button', { name: this.ui.confirm }).filter({ visible: true });
      if (await submit.count() !== 1 || !await submit.isEnabled()) fail('PUBLISH_FORM_UNCONFIRMED', 'The publication form needs completion in the creator portal.');
      await submit.click({ timeout: 8000 }).catch(() => {});
      const confirmation = page.getByText(/^(文章发布成功|发布成功|已提交审核|提交审核成功|更新成功|审核中)$/).filter({ visible: true }).first();
      const acknowledged = await confirmation.waitFor({ state: 'visible', timeout: 17000 }).then(() => true, () => false);
      const linked = await page.locator('a[href]').evaluateAll(nodes => nodes.map(a => ({ url: a.href, label: a.innerText.trim() }))
        .filter(item => /^(查看文章|查看博文|查看原文|查看详情)$/.test(item.label)));
      const targets = [...new Set(linked.map(link => publishedAddress(this.config, link.url)).filter(Boolean))];
      const publicUrl = entry?.publicUrl || publishedAddress(this.config, page.url()) || (targets.length === 1 ? targets[0] : undefined);
      if (!acknowledged && !publicUrl) fail('WRITE_OUTCOME_UNKNOWN', 'The creator has not confirmed public submission.');
      return { id, editorUrl: edited, ...(publicUrl && { publicUrl }) };
    });
  }
}
