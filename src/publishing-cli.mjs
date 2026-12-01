import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { load } from 'cheerio';
import { fail, loadArticles, writeJson } from './core.mjs';
import { FileRegistry, GitHubRegistry } from './registry.mjs';
import { launchSession } from './browser.mjs';
import { closeBrowser, withTimeout } from './browser-timeout.mjs';
import { CnblogsPublisher, DevPublisher } from './publishing-api.mjs';
import { CreatorPublisher } from './publishing-browser.mjs';
import { eligible, emptyPilotRegistry, pilotConfig, preparePilotArticle, publishedAddress, samePilotBody, validatePilotRegistry } from './publishing-source.mjs';
import { synchronizePilot } from './publishing-sync.mjs';

const { values } = parseArgs({ options: {
  mode: { type: 'string', default: 'plan' }, article: { type: 'string', default: 'all' },
  'source-root': { type: 'string', default: '.' }, config: { type: 'string', default: 'publishing-sync.json' },
  output: { type: 'string', default: 'article-sync-output' }, cache: { type: 'string' }, 'expected-sha': { type: 'string' },
  registry: { type: 'string' }, platform: { type: 'string' }, 'state-file': { type: 'string' },
} });
const platform = values.platform ?? process.env.SYNC_PLATFORM;
const token = process.env.GITHUB_TOKEN;
const credential = process.env.PILOT_CREDENTIAL;
delete process.env.PILOT_CREDENTIAL;
delete process.env.GITHUB_TOKEN;
const sourceRoot = path.resolve(values['source-root']);
const output = path.resolve(values.output);
const report = { version: 1, platform, mode: values.mode, status: 'running', articles: [] };
let session, guest;
const social = platform === 'csdn' || platform === 'juejin';

async function confirmPublic(config, address, expected) {
  if (!publishedAddress(config, address)) return false;
  const unavailable = (reason, details = {}) => {
    if (platform === 'csdn') console.log(JSON.stringify({ event: 'csdn_public_readback', reason, ...details }));
    return false;
  };
  session ??= { browser: await chromium.launch({ headless: true, timeout: 30000 }) };
  guest ??= await session.browser.newContext({ serviceWorkers: 'block', locale: 'zh-CN' });
  const page = await guest.newPage();
  const inspect = async () => {
    const response = await page.goto(address, { waitUntil: 'domcontentloaded', timeout: 26000 }).catch(() => null);
    if (!response?.ok()) return unavailable('http', { status: response?.status() ?? null });
    const url = new URL(page.url());
    url.search = ''; url.hash = '';
    const opened = publishedAddress(config, url.href);
    const requested = publishedAddress(config, address);
    const sameAddress = platform === 'csdn' ? opened?.toLowerCase() === requested.toLowerCase() : opened === requested;
    if (!sameAddress) return unavailable('address');
    const selectors = {
      cnblogs: ['#cb_post_title_url', '#cnblogs_post_body'],
      devto: ['.crayons-article__header h1', '#article-body'],
      csdn: ['h1.title-article', '#content_views'],
      juejin: ['h1.article-title', '.article-content.markdown-body, .article-content .markdown-body'],
    };
    const [title, body] = selectors[platform].map(selector => page.locator(selector).first());
    if (!await title.isVisible() || !await body.isVisible()) return unavailable('article-controls', { status: response.status() });
    if (platform === 'juejin' && !await page.locator('.author-info-block a, .author-info-box a, .author-info a').evaluateAll((links, user) => links.some(link => new URL(link.href).pathname === '/user/' + user), config.author)) return false;
    await body.locator('img').evaluateAll(images => images.forEach(image => { image.loading = 'eager'; }));
    const imagesOk = await body.locator('img').evaluateAll(images => Promise.all(images.map(img => new Promise(resolve => {
      if (img.complete) return resolve(img.naturalWidth > 0);
      const timer = setTimeout(() => resolve(false), 8000);
      img.addEventListener('load', () => { clearTimeout(timer); resolve(img.naturalWidth > 0); }, { once: true });
      img.addEventListener('error', () => { clearTimeout(timer); resolve(false); }, { once: true });
    })))).then(states => states.every(Boolean));
    const html = load(await body.innerHTML(), null, false);
    html('a[href]').each((_, a) => {
      const link = new URL(html(a).attr('href'), url);
      const redirect = ['https://link.csdn.net', 'https://link.juejin.cn'].includes(link.origin) && link.searchParams.get('target');
      if (redirect && (redirect.startsWith('https://') || redirect.startsWith('http://'))) html(a).attr('href', redirect);
    });
    if (platform === 'devto') {
      html('img[src]').each((_, image) => {
        const src = new URL(html(image).attr('src'), url);
        if (!/^media[1-9]\.dev\.to$/.test(src.hostname)) return;
        const original = src.pathname.split('/').at(-1);
        if (original?.startsWith('https%3A%2F%2F')) html(image).attr('src', decodeURIComponent(original));
      });
    }
    const publicTitle = (await title.innerText()).trim();
    if (!imagesOk || !samePilotBody(expected, { title: publicTitle, html: html.html() })) {
      return unavailable('payload', { status: response.status(), titleMatches: publicTitle === expected.title, imagesOk, images: html('img').length });
    }
    return true;
  };
  try {
    return await withTimeout(inspect(), 42000, 'PUBLIC_PAGE_TIMEOUT', 'public.page.readback');
  } catch (error) {
    if (error.code === 'PUBLIC_PAGE_TIMEOUT') return unavailable('timeout');
    throw error;
  } finally {
    await withTimeout(page.close(), 5000, 'BROWSER_CLOSE_FAILED', 'public.page.close');
  }
}

try {
  const configPath = path.resolve(sourceRoot, values.config);
  const config = pilotConfig(JSON.parse(await fs.readFile(configPath, 'utf8')), platform, process.env.PILOT_AUTHOR, process.env.PILOT_LOGIN);
  if (!['plan', 'verify', 'draft', 'apply'].includes(values.mode)) fail('ARGUMENT_INVALID', 'Use plan, verify, draft, or apply for this platform.');
  if (values.mode === 'apply' && !config.allowPublish) fail('PUBLISH_DISABLED', 'Public synchronization is disabled in the source configuration.');
  let sourceCommit;
  try { sourceCommit = execFileSync('git', ['-C', sourceRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { if (values.mode !== 'plan') fail('SOURCE_REVISION_REQUIRED', 'The source checkout must be committed.'); }
  if (values['expected-sha'] && sourceCommit !== values['expected-sha']) fail('SOURCE_REVISION_MISMATCH', 'The checkout revision does not match.');
  report.sourceCommit = sourceCommit;
  if (['draft', 'apply'].includes(values.mode) && execFileSync('git', ['-C', sourceRoot, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).trim()) {
    fail('SOURCE_DIRTY', 'Commit the blog source before performing platform writes.');
  }
  const articles = await loadArticles(sourceRoot, config);
  for (const article of articles.values()) {
    if (article.data[platform] !== undefined && typeof article.data[platform] !== 'boolean') fail('SOURCE_INVALID', 'A platform opt-out flag must be boolean.');
  }
  const slugs = values.article === 'all' ? [...articles.keys()].filter(slug => eligible(articles.get(slug), platform)) : values.article.split(',');
  if (!slugs.length || new Set(slugs).size !== slugs.length || slugs.some(slug => !articles.has(slug) || !eligible(articles.get(slug), platform))) {
    fail('ARTICLE_DISABLED', 'The chosen article is missing or opted out.');
  }
  if (values.mode === 'plan') {
    const registry = emptyPilotRegistry(config);
    for (const slug of slugs) {
      try {
        const post = preparePilotArticle(articles.get(slug), config, articles, registry);
        const directory = path.join(output, slug);
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'preview.md'), post.markdown + '\n');
        await fs.writeFile(path.join(directory, 'preview.html'), '<!doctype html><meta charset="utf-8">' + post.html);
        report.articles.push({ slug, status: 'planned', images: post.assets.length });
      } catch (error) { report.articles.push({ slug, status: 'failed', code: error.code ?? 'PREVIEW_FAILED' }); }
    }
  } else {
    if (!config.author || !credential && !(social && values['state-file'])) fail('AUTH_REQUIRED', 'Configure the platform author and dedicated credential.');
    const validation = { validate: validatePilotRegistry, empty: emptyPilotRegistry };
    const store = token && process.env.GITHUB_REPOSITORY
      ? new GitHubRegistry(config, { ...validation, repository: process.env.GITHUB_REPOSITORY, token, existingBranchOnly: true })
      : new FileRegistry(values.registry, config, validation);
    const registry = await store.load();
    if (social) session = await launchSession(values['state-file'], {
      platform, serialized: credential, serviceWorkers: 'block', readOnly: values.mode === 'verify',
      headed: platform === 'csdn' && values.mode === 'apply' && Boolean(process.env.DISPLAY),
      channel: platform === 'csdn' && process.env.ARTICLE_SYNC_CSDN_CHROME_CHANNEL === 'chrome' ? 'chrome' : undefined,
    });
    const publisher = platform === 'cnblogs' ? new CnblogsPublisher(config, credential)
      : platform === 'devto' ? new DevPublisher(config, credential) : new CreatorPublisher(config, session.context);
    await synchronizePilot({ config, articles, slugs, registry, store, publisher, sourceCommit, mode: values.mode, report: report.articles,
      confirmPublic: (url, expected) => confirmPublic(config, url, expected),
    });
  }
  report.status = report.articles.some(item => ['failed', 'different'].includes(item.status)) ? 'failed'
    : report.articles.some(item => item.status === 'review_pending') ? 'pending' : 'success';
} catch (error) {
  report.status = 'failed';
  report.code = error.code ?? 'SYNC_FAILED';
} finally {
  if (session?.browser) {
    try { await closeBrowser(session.browser); }
    catch (error) { report.status = 'failed'; report.code ??= error.code; }
  }
  await writeJson(path.join(output, 'report.json'), report);
  for (const item of report.articles) {
    const detail = item.code ?? (item.importVerified ? 'native Markdown export matched' : '');
    console.log(item.slug + ': ' + item.status + (detail ? ' (' + detail + ')' : ''));
  }
  if (report.code) console.error(report.code);
  if (report.status === 'failed') process.exitCode = 1;
}
