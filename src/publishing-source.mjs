import { load } from 'cheerio';
import MarkdownIt from 'markdown-it';
import sharp from 'sharp';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { bmpToPng, downloadImage } from './assets.mjs';
import { bilibiliSeriesNeighbors } from './bilibili.mjs';
import { describeHtml, displayTitle, escapeHtml, fail, renderArticle, sha256 } from './core.mjs';
import { publicSourceUrl, sourceSettings } from './source.mjs';

export const pilotPlatforms = new Set(['cnblogs', 'devto', 'csdn', 'juejin']);
const markdown = new MarkdownIt({ html: true, linkify: false, typographer: false });
function createConverter() {
  const converter = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-', emDelimiter: '*' });
  converter.use(gfm);
  converter.keep(['sup', 'sub']);
  converter.addRule('image-caption', {
    filter: 'figcaption',
    replacement: content => '\n\n*' + content.trim() + '*\n\n',
  });
  return converter;
}
const converter = createConverter();

function csdnMarkdown(html) {
  const converter = createConverter();
  const references = [];
  // CSDN's editor replaces inline external images during import. Reference
  // definitions retain the deployed image URLs and render as the same images.
  converter.addRule('reference-image', {
    filter: 'img',
    replacement: (_, image) => {
      const url = image.getAttribute('src');
      if (!url) return '';
      const label = 'article-image-' + (references.length + 1);
      const alt = converter.escape((image.getAttribute('alt') ?? '').replace(/\s*\n\s*/g, ' '));
      const title = (image.getAttribute('title') ?? '').replace(/\s*\n\s*/g, ' ').replace(/[\\"]/g, '\\$&');
      references.push('[' + label + ']: <' + url + '>' + (title ? ' "' + title + '"' : ''));
      return '![' + alt + '][' + label + ']';
    },
  });
  const body = converter.turndown(html);
  return references.length ? body + '\n\n' + references.join('\n') : body;
}

const slugPattern = /^[a-z0-9][a-z0-9-]*$/;
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const canonicalMarkdown = value => String(value).replace(/\r\n?/g, '\n').trim();
const limits = { cnblogs: 100, devto: 128, csdn: 100, juejin: 100 };
const accountPattern = { cnblogs: /^[\w-]{1,64}$/, devto: /^[\w-]{1,64}$/, csdn: /^[\w-]{1,64}$/, juejin: /^[1-9]\d{3,30}$/ };

export function safeUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url : null;
  } catch { return null; }
}

export function publishedAddress(config, address) {
  const url = safeUrl(address);
  if (!url || url.search || url.hash) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  const id = parts.at(-1);
  if (config.platform === 'cnblogs') return url.hostname === 'www.cnblogs.com' && parts.length === 3 && parts[0] === config.author && ['p', 'articles'].includes(parts[1]) && /^[1-9]\d*(?:\.html)?$/.test(id) ? url.href : null;
  if (config.platform === 'devto') return url.hostname === 'dev.to' && parts.length === 2 && parts[0].toLowerCase() === config.author.toLowerCase() && /^[a-z0-9][a-z0-9-]*$/i.test(id) ? url.href : null;
  if (config.platform === 'csdn') return url.hostname === 'blog.csdn.net' && parts.length === 4 && parts[0].toLowerCase() === config.author.toLowerCase() && parts[1] === 'article' && parts[2] === 'details' && /^[1-9]\d*$/.test(id) ? url.href : null;
  return url.hostname === 'juejin.cn' && parts.length === 2 && parts[0] === 'post' && /^[1-9]\d*$/.test(id) ? url.href : null;
}

export function editorAddress(platform, address) {
  const url = safeUrl(address);
  if (!url || url.hash) return null;
  if (platform === 'csdn' && url.origin === 'https://editor.csdn.net' && /^\/md\/?$/.test(url.pathname)
      && /^[1-9]\d{0,30}$/.test(url.searchParams.get('articleId') ?? '')) {
    return 'https://editor.csdn.net/md/?articleId=' + url.searchParams.get('articleId');
  }
  if (platform === 'juejin' && url.origin === 'https://juejin.cn' && /^\/editor\/drafts\/[1-9]\d{3,30}$/.test(url.pathname)) return url.origin + url.pathname;
  return null;
}

export function pilotConfig(raw, platform, author = '', login = '') {
  sourceSettings(raw);
  const origin = safeUrl(raw.blogUrl);
  if (raw.version !== 1 || !pilotPlatforms.has(platform) || !origin || origin.href !== origin.origin + '/'
      || !/^dev\/[a-z0-9-]+$/.test(raw.stateBranch ?? '') || typeof raw.allowPublish !== 'boolean'
      || (author && !accountPattern[platform].test(author)) || (login && !/^[\w@.+-]{1,120}$/.test(login))) {
    fail('CONFIG_INVALID', 'Invalid publication platform, source or account setting.');
  }
  const config = { ...raw, platform, author, login, blogUrl: origin.origin, newArticles: { stateBranch: raw.stateBranch, stateFile: platform + '-sync-state.json' } };
  config.mappings = raw.mappings?.[platform] ?? {};
  if (typeof config.mappings !== 'object' || Array.isArray(config.mappings)) fail('CONFIG_INVALID', 'Article mappings must be an object.');
  for (const [slug, binding] of Object.entries(config.mappings)) {
    if (!slugPattern.test(slug) || !binding || typeof binding !== 'object' || Array.isArray(binding)
        || binding.id !== undefined && !/^[1-9]\d{0,30}$/.test(binding.id)
        || binding.publicUrl !== undefined && (!author ? !safeUrl(binding.publicUrl) : !publishedAddress(config, binding.publicUrl))
        || binding.editorUrl !== undefined && !editorAddress(platform, binding.editorUrl)) fail('CONFIG_INVALID', 'An article mapping is invalid.');
  }
  if (!Array.isArray(config.assetHosts) || !config.assetHosts.every(host => typeof host === 'string' && /^[a-z0-9.-]+$/.test(host))) fail('CONFIG_INVALID', 'Image hosts must be explicit.');
  return config;
}

export const emptyPilotRegistry = config => ({ version: 1, platform: config.platform, author: config.author, blogUrl: config.blogUrl, articles: {} });
export function validatePilotRegistry(raw, config) {
  if (raw?.version !== 1 || raw.platform !== config.platform || raw.author !== config.author || raw.blogUrl !== config.blogUrl
      || typeof raw.articles !== 'object' || !raw.articles || Array.isArray(raw.articles)) fail('REGISTRY_INVALID', 'Publication state has a different account or schema.');
  const ids = new Set(), addresses = new Set();
  for (const [slug, row] of Object.entries(raw.articles)) {
    if (!slugPattern.test(slug) || !row || !['allocating', 'draft', 'submitting', 'review_pending', 'published'].includes(row.stage)
        || row.sourceUrl !== publicSourceUrl(config, slug)
        || (row.stage === 'allocating' ? row.id !== null : typeof row.id !== 'string' || !/^[1-9]\d{0,30}$/.test(row.id))
        || (row.publicUrl !== undefined && !publishedAddress(config, row.publicUrl))
        || (row.editorUrl !== undefined && !editorAddress(config.platform, row.editorUrl))
        || (row.stage === 'published' && !row.publicUrl)
        || (row.payloadHash !== undefined && !validHash(row.payloadHash))
        || (['submitting', 'review_pending'].includes(row.stage) && !row.pending)
        || (row.pending && (!['submitting', 'review_pending'].includes(row.stage) || typeof row.pending.title !== 'string'
          || typeof row.pending.markdown !== 'string' || typeof row.pending.publish !== 'boolean' || row.payloadHash !== payloadHash(row.pending)))) fail('REGISTRY_INVALID', 'Invalid article publication state.');
    if ((row.id && ids.has(row.id)) || (row.publicUrl && addresses.has(row.publicUrl))) fail('REGISTRY_CONFLICT', 'An article is assigned to more than one source.');
    if (row.id) ids.add(row.id);
    if (row.publicUrl) addresses.add(row.publicUrl);
  }
  return raw;
}

export const eligible = (article, platform) => !article.data.draft && article.data[platform] !== false;
export const payloadHash = prepared => sha256(JSON.stringify([prepared.title, canonicalMarkdown(prepared.markdown), prepared.series ?? null]));

function assetAddress(reference, config, article) {
  let url;
  if (reference.startsWith('/') && !reference.startsWith('//')) url = safeUrl(new URL(reference, config.blogUrl).href);
  else if (/^https:\/\//i.test(reference)) url = safeUrl(reference);
  else fail('ASSET_PUBLIC_URL_REQUIRED', 'Reference the deployed image or an approved public image domain.');
  if (!url || url.search || url.hash || !config.assetHosts.includes(url.hostname)) fail('ASSET_PUBLIC_URL_REQUIRED', 'The image needs a stable public address on an approved domain.');
  return url.href;
}

export function preparePilotArticle(article, config, articles, registry) {
  const sourceUrl = publicSourceUrl(config, article.slug);
  const binding = { ...config, articles: { [article.slug]: { enabled: true, sourceUrl } }, columns: {} };
  const link = (reference) => {
    if (reference?.startsWith('#')) return new URL(reference, sourceUrl).href;
    try {
      const url = new URL(reference, sourceUrl);
      if (!['https:', 'http:', 'mailto:'].includes(url.protocol) || url.username || url.password) fail('UNSAFE_LINK', 'The article contains an unsupported link.');
      if (url.origin === config.blogUrl && !url.search && !url.hash) {
        const prefix = sourceSettings(config).articlePath;
        const slug = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length).replace(/\/$/, '') : '';
        const row = slugPattern.test(slug) && Object.hasOwn(registry.articles, slug) && registry.articles[slug];
        if (row?.stage === 'published') return row.publicUrl;
      }
      return url.href;
    } catch (error) { if (error.code) throw error; fail('UNSAFE_LINK', 'The article contains an invalid link.'); }
  };
  const navigation = ($, current) => {
    const [prev, next] = bilibiliSeriesNeighbors(current, articles);
    const links = [];
    for (const [neighbor, label] of [[prev, '上一篇'], [next, '下一篇']]) {
      if (!neighbor || !eligible(neighbor, config.platform)) continue;
      const row = registry.articles[neighbor.slug];
      const url = row?.stage === 'published' ? row.publicUrl : publicSourceUrl(config, neighbor.slug);
      if (!$('a[href]').toArray().some(a => $(a).attr('href') === url && $(a).text().trim().startsWith(label))) {
        links.push('<a href="' + escapeHtml(url) + '">' + label + '：' + escapeHtml(displayTitle(neighbor.data, config)) + '</a>');
      }
    }
    if (links.length) $.root().append('<hr><p>' + links.join('<br>') + '</p>');
  };
  const prepared = renderArticle(article, binding, articles, { allowNew: true, target: {
    titleLimit: limits[config.platform], rewriteLink: link, appendNavigation: navigation,
  } });
  const $ = load(prepared.html, null, false);
  const assets = prepared.assets.map(asset => ({ ...asset, url: assetAddress(asset.source, config, article) }));
  for (const asset of assets) $('img[src="https://asset.invalid/' + asset.key + '"]').attr('src', asset.url);
  const body = canonicalMarkdown(config.platform === 'csdn' ? csdnMarkdown($.html()) : converter.turndown($.html()));
  const html = markdown.render(body);
  const parity = describeHtml(html);
  const source = describeHtml($.html());
  if (JSON.stringify(parity.links) !== JSON.stringify(source.links)
      || JSON.stringify(parity.images) !== JSON.stringify(source.images)
      || JSON.stringify(parity.code) !== JSON.stringify(source.code)) fail('FORMAT_MISMATCH', 'Markdown conversion changed links, images or code.');
  return {
    slug: article.slug, title: prepared.title, markdown: body, html, assets, sourceUrl,
    sourceHash: article.sourceHash, ...(article.data.series && { series: article.data.series }),
    ...(config.platform === 'csdn' && Array.isArray(article.data.tags) && { tags: article.data.tags.filter(tag => typeof tag === 'string' && tag.trim()).map(tag => tag.trim()) }),
  };
}

export function samePilotBody(expected, actual) {
  if (actual.title !== expected.title) return false;
  if (typeof actual.markdown === 'string') return canonicalMarkdown(actual.markdown) === canonicalMarkdown(expected.markdown);
  if (typeof actual.html !== 'string') return false;
  if (canonicalMarkdown(actual.html) === canonicalMarkdown(expected.markdown)) return true;
  const a = describeHtml(markdown.render(expected.markdown)), b = describeHtml(actual.html);
  return ['text', 'headings', 'code', 'links', 'images', 'lists', 'formats'].every(key => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

export const csdnMediaHosts = [
  'img-blog.csdnimg.cn', 'img-blog.csdn.net', 'i-blog.csdnimg.cn', 'imgconvert.csdnimg.cn', 'img-service.csdnimg.cn',
  'csdn-img-blog.oss-cn-beijing.aliyuncs.com', 'csdn-img-blog.obs.cn-north-4.myhuaweicloud.com',
];

export async function sameCsdnMedia(expected, actual, config, fetchImpl = fetch) {
  if (actual.title !== expected.title || typeof actual.markdown !== 'string') return false;
  const original = load(markdown.render(expected.markdown), null, false);
  const posted = load(markdown.render(actual.markdown), null, false);
  const sources = original('img').toArray();
  const destinations = posted('img').toArray();
  if (!sources.length || sources.length !== destinations.length) return false;
  const mirrors = [];
  for (const [index, source] of sources.entries()) {
    const destination = posted(destinations[index]);
    const input = original(source);
    if (input.attr('alt') !== destination.attr('alt') || input.attr('title') !== destination.attr('title')) return false;
    const from = safeUrl(input.attr('src'));
    const to = safeUrl(destination.attr('src'));
    if (!from || !to) return false;
    if (from.href === to.href) continue;
    if (!config.assetHosts.includes(from.hostname) || !csdnMediaHosts.includes(to.hostname)) return false;
    mirrors.push({ from: from.href, to: to.href });
    destination.attr('src', input.attr('src'));
  }
  if (!mirrors.length) return false;
  const expectedContent = describeHtml(original.html());
  const postedContent = describeHtml(posted.html());
  if (JSON.stringify(expectedContent) !== JSON.stringify(postedContent)) return false;

  // The editor can move images to CSDN while saving the same article.
  // Accept the move only when the downloaded content also matches.
  const deadline = AbortSignal.timeout(20_000);
  const fetchWithDeadline = (url, options) => fetchImpl(url, { ...options, signal: deadline });
  try {
    for (const { from, to } of mirrors) {
      const [left, right] = await Promise.all([
        downloadImage(from, config, fetchWithDeadline),
        downloadImage(to, { assetHosts: csdnMediaHosts }, fetchWithDeadline),
      ]);
      const isBmp = left.extension === '.bmp' || left.bytes.subarray(0, 2).toString('ascii') === 'BM';
      const leftBytes = isBmp ? await bmpToPng(left.bytes) : left.bytes;
      const a = sharp(leftBytes, { limitInputPixels: 20_000_000 });
      const aInfo = await a.metadata();
      if (!['jpeg', 'png', 'gif', 'webp'].includes(aInfo.format)) return false;
      if (leftBytes.equals(right.bytes)) continue;
      const b = sharp(right.bytes, { limitInputPixels: 20_000_000 });
      const bInfo = await b.metadata();
      if (!['jpeg', 'png', 'gif', 'webp'].includes(bInfo.format) || (aInfo.pages ?? 1) > 1 || (bInfo.pages ?? 1) > 1 ||
          aInfo.width !== bInfo.width || aInfo.height !== bInfo.height) return false;
      const [aPixels, bPixels] = await Promise.all([a.ensureAlpha().raw().toBuffer(), b.ensureAlpha().raw().toBuffer()]);
      if (!aPixels.equals(bPixels)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function samePilotOrCsdnMedia(config, expected, actual, fetchImpl = fetch) {
  return samePilotBody(expected, actual) || (config.platform === 'csdn' && await sameCsdnMedia(expected, actual, config, fetchImpl));
}

export async function confirmPublicImages(prepared, config, fetchImpl = fetch) {
  await Promise.all(prepared.assets.map(async ({ url }) => {
    let response;
    try { response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(12000) }); }
    catch { fail('ASSET_PUBLIC_READ_FAILED', 'A public image request did not complete.'); }
    const type = response.headers.get('content-type') ?? '';
    await response.body?.cancel();
    if (!response.ok || !/^image\//i.test(type)) fail('ASSET_PUBLIC_READ_FAILED', 'A deployed image is not publicly available.');
  }));
}
