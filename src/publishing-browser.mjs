import { fail } from './errors.mjs';
import { canonicalMarkdown, editorAddress, publishedAddress } from './publishing-source.mjs';
import { withTimeout } from './browser-timeout.mjs';

const definitions = {
  csdn: {
    composer: 'https://editor.csdn.net/md/',
    lists: ['https://mp.csdn.net/mp_blog/manage/article'],
    title: 'input.article-bar__title--input',
    editor: '.editor__inner',
    action: /^(发布文章|更新文章)$/,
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

  async read(entry) {
    const address = editorAddress(this.config.platform, entry.editorUrl);
    if (!address) fail('EDITOR_BINDING_REQUIRED', 'The native draft/edit address must be recorded first.');
    return this.withPage(async page => {
      const csdn = this.config.platform === 'csdn';
      const remote = csdn ? page.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === 'GET'
          && url.origin === 'https://bizapi.csdn.net'
          && url.pathname === '/blog-console-api/v3/editor/getArticle'
          && url.searchParams.get('id') === entry.id;
      }, { timeout: 16000 }).catch(() => null) : null;
      await this.go(page, address);
      if (editorAddress(this.config.platform, page.url()) !== address) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The creator redirected to a different draft.');
      if (this.editorId(address) !== entry.id) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The creator editor ID did not match.');
      if (csdn) {
        const response = await remote;
        const result = response?.ok() ? await response.json().catch(() => null) : null;
        const saved = result?.data;
        if (result?.code !== 200 || String(saved?.article_id) !== entry.id || !saved?.title || typeof saved.markdowncontent !== 'string') {
          fail('EDITOR_READ_UNCONFIRMED', 'CSDN did not confirm the stored Markdown under this editor ID.');
        }
        return { id: entry.id, title: saved.title, markdown: saved.markdowncontent, editorUrl: address, publicUrl: entry.publicUrl };
      }
      const { title, editor } = await this.controls(page);
      if (!await title.inputValue()) fail('EDITOR_UNCONFIRMED', 'The server draft has not loaded its title.');
      return { id: entry.id, title: await title.inputValue(), markdown: await this.value(editor), editorUrl: address, publicUrl: entry.publicUrl };
    });
  }

  async write(prepared, entry, { publish, current, onAllocated }) {
    return this.withPage(async page => {
      const address = entry?.editorUrl ?? this.ui.composer;
      await this.go(page, address);
      if (entry?.editorUrl && editorAddress(this.config.platform, page.url()) !== address) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The creator redirected to a different draft.');
      let { title, editor } = await this.controls(page);
      const storedTitle = await title.inputValue();
      if (current && (current.title !== storedTitle || canonicalMarkdown(current.markdown) !== canonicalMarkdown(await this.value(editor)))) {
        fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The native editor changed after the verification read.');
      }
      const origin = new URL(page.url()).origin;
      if (origin !== new URL(this.ui.composer).origin) fail('EDITOR_ORIGIN_UNCONFIRMED', 'The native editor switched origins.');
      if (!entry?.id) {
        const csdn = this.config.platform === 'csdn';
        const existingDraft = csdn && editorAddress('csdn', page.url());
        let titleIsNew = !storedTitle.trim();
        if (csdn && storedTitle.trim() === '【无标题】') {
          const initial = canonicalMarkdown(await this.value(editor));
          // CSDN initializes new Markdown documents with an untitled tutorial.
          titleIsNew = !initial || (initial.includes('# 欢迎使用Markdown编辑器') && initial.includes('这是你第一次使用'));
        }
        if (existingDraft || !titleIsNew) fail('NEW_DRAFT_UNCONFIRMED', 'The editor did not open a blank or provider-initialized draft.');
      }
      await page.bringToFront();
      await this.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      const csdn = this.config.platform === 'csdn';
      if (csdn && !entry?.id) {
        // Use the site's Markdown import control for new drafts rather than
        // running the editor's rich clipboard transformation.
        const file = page.locator('input#import-markdown-file-input[type="file"][accept=".md"]');
        if (await file.count() !== 1) fail('EDITOR_UNCONFIRMED', 'CSDN did not expose the native Markdown import.');
        await file.setInputFiles({ name: prepared.slug + '.md', mimeType: 'text/markdown', buffer: Buffer.from(prepared.markdown, 'utf8') });
        await page.waitForFunction(() => document.querySelector('#import-markdown-file-input')?.value === '', null, { timeout: 12000 })
          .catch(() => fail('EDITOR_IMPORT_UNCONFIRMED', 'The CSDN Markdown import did not finish.'));
        ({ title, editor } = await this.controls(page));
      }
      await title.fill(prepared.title);
      await editor.click({ timeout: 7000 });
      if (!csdn || entry?.id) {
        await page.evaluate(body => navigator.clipboard.writeText(body), prepared.markdown);
        await page.keyboard.press('Control+a');
        await page.keyboard.press('Control+v');
      }
      if (await title.inputValue() !== prepared.title) fail('EDITOR_TITLE_MISMATCH', 'The native editor changed the intended title.');
      if (csdn && !entry?.id && !publish) {
        // The importer can change the editor's preview and selection. Confirm
        // its source and images here, then check the full Markdown from the
        // server after the private draft is saved.
        const anchors = [prepared.sourceUrl, ...(prepared.assets ?? []).map(asset => asset.url)].filter(Boolean);
        const displayed = await editor.textContent();
        if (anchors.length && !anchors.every(url => displayed.includes(url))) {
          fail('EDITOR_IMPORT_UNCONFIRMED', 'CSDN did not display the imported source and image references.');
        }
      } else {
        let markdown;
        if (csdn) {
          await page.evaluate(() => navigator.clipboard.writeText('__article_sync_copy_probe__'));
          await page.keyboard.press('Control+a');
          await page.keyboard.press('Control+c');
          markdown = await page.evaluate(() => navigator.clipboard.readText());
          await page.keyboard.press('ArrowRight');
          if (markdown === '__article_sync_copy_probe__') fail('EDITOR_COPY_UNCONFIRMED', 'CSDN did not return its native Markdown selection.');
        } else markdown = await this.value(editor);
        if (canonicalMarkdown(markdown) !== canonicalMarkdown(prepared.markdown)) {
          fail('EDITOR_FORMAT_MISMATCH', 'The native editor did not preserve the intended Markdown.');
        }
      }

      if (this.config.platform === 'csdn' && (!entry?.id || !publish)) {
        const save = page.locator('button[data-title="保存草稿"]').filter({ visible: true });
        if (await save.count() !== 1 || !await save.isEnabled()) fail('DRAFT_CONTROL_UNCONFIRMED', 'CSDN does not show an enabled native save button.');
        await save.click({ timeout: 8000 });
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
