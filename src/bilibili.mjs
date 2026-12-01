import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { load } from 'cheerio';
import { renderArticle, describeHtml, displayTitle, escapeHtml, sha256, fail } from './core.mjs';
import { sourceSettings, publicSourceUrl } from './source.mjs';
import { prepareAsset } from './assets.mjs';

export const decimalId = value => typeof value === 'string' && /^[1-9]\d{0,29}$/.test(value);
export function publicBilibiliUrl(value) {
  try { const u = new URL(value); return u.origin === 'https://www.bilibili.com' && !u.username && !u.password && /^\/(?:read\/cv[1-9]\d*|opus\/[1-9]\d*)\/?$/.test(u.pathname) && !u.search && !u.hash; } catch { return false; }
}
export function bilibiliImageUrl(value) {
  try {
    const u = new URL(typeof value === 'string' && value.startsWith('//') ? 'https:' + value : value);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.port || !['hdslb.com', 'biliimg.com'].some(host => u.hostname.endsWith('.' + host))) return null;
    const pathname = u.pathname.split('@')[0];
    if (!/^\/bfs\/(article|new_dyn|archive)\/[a-zA-Z0-9/_-]+\.(png|jpe?g|webp|gif)$/i.test(pathname)) return null;
    return `https://${u.hostname}${pathname}`;
  } catch { return null; }
}

export function bilibiliImageIdentity(value) {
  const canonical = bilibiliImageUrl(value);
  if (!canonical) return null;
  const url = new URL(canonical);
  // The public renderer selects a CDN shard independently of the upload URL.
  return /^i[0-2].hdslb.com$/.test(url.hostname) ? 'https://i0.hdslb.com' + url.pathname : canonical;
}

export function validateBilibiliConfig(config) {
  sourceSettings(config);
  if (config.version !== 1 || config.platform !== 'bilibili' || !decimalId(config.authorMid) || !config.articles || Array.isArray(config.articles)) fail('CONFIG_INVALID', 'Bilibili requires a platform, expected authorMid and article mappings.');
  let base;
  try { base = new URL(config.blogUrl); } catch { fail('CONFIG_INVALID', 'blogUrl is invalid.'); }
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) fail('CONFIG_INVALID', 'blogUrl must be an HTTPS origin.');
  if (!Array.isArray(config.assetHosts) || config.assetHosts.some(host => typeof host !== 'string' || !/^[a-z0-9.-]+$/.test(host))) fail('CONFIG_INVALID', 'assetHosts must be an explicit hostname allowlist.');
  if (config.allowPublish !== undefined && typeof config.allowPublish !== 'boolean') fail('CONFIG_INVALID', 'allowPublish must be a boolean.');
  const ids = new Set();
  for (const [slug, entry] of Object.entries(config.articles)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug) || typeof entry.enabled !== 'boolean' || typeof entry.published !== 'boolean') fail('CONFIG_INVALID', 'Article enablement and publication flags must be explicit.');
    if (entry.id !== undefined && !decimalId(entry.id)) fail('CONFIG_INVALID', 'Article IDs must be exact decimal strings.');
    if (entry.id && ids.has(entry.id)) fail('CONFIG_INVALID', 'Two articles cannot share a Bilibili ID.');
    if (entry.id) ids.add(entry.id);
    if (entry.published && (!entry.id || !publicBilibiliUrl(entry.publicUrl))) fail('CONFIG_INVALID', 'Published articles need their verified Bilibili ID and public URL.');
    if (entry.publicUrl !== undefined && !publicBilibiliUrl(entry.publicUrl)) fail('CONFIG_INVALID', 'Invalid Bilibili public URL.');
    if (entry.title !== undefined && (typeof entry.title !== 'string' || !entry.title.trim())) fail('CONFIG_INVALID', 'A title override must be nonempty.');
    if (entry.plainLinks !== undefined && (!Array.isArray(entry.plainLinks) || entry.plainLinks.some(value => {
      if (typeof value !== 'string') return true;
      try {
        const url = new URL(value);
        return !['https:', 'http:'].includes(url.protocol) || Boolean(url.username || url.password);
      } catch { return true; }
    }))) fail('CONFIG_INVALID', 'Plain links must be explicit HTTP addresses without credentials.');
  }
  if (!config.newArticles || typeof config.newArticles.enabled !== 'boolean' || !/^dev\/[a-z0-9-]+$/.test(config.newArticles.stateBranch ?? '') || !/^[a-z][a-z0-9-]*\.json$/.test(config.newArticles.stateFile ?? '')) fail('CONFIG_INVALID', 'A dedicated Bilibili state branch and JSON filename are required.');
  return config;
}

export const emptyBilibiliRegistry = config => ({ version: 1, platform: 'bilibili', blogUrl: config.blogUrl, authorMid: config.authorMid, articles: {} });
export function validateBilibiliRegistry(registry, config) {
  if (registry?.version !== 1 || registry.platform !== 'bilibili' || registry.blogUrl !== config.blogUrl || registry.authorMid !== config.authorMid || !registry.articles || Array.isArray(registry.articles)) fail('REGISTRY_INVALID', 'Bilibili registry owner, platform or schema does not match.');
  const ids = new Set();
  for (const [slug, entry] of Object.entries(registry.articles)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug) || !['allocating', 'draft', 'submitting', 'review_pending', 'published'].includes(entry.stage) || entry.sourceUrl !== publicSourceUrl(config, slug)) fail('REGISTRY_INVALID', 'Invalid Bilibili article record.');
    if (entry.stage === 'allocating' ? entry.id !== null : !decimalId(entry.id)) fail('REGISTRY_INVALID', 'Invalid Bilibili article ID.');
    if (entry.id && ids.has(entry.id)) fail('REGISTRY_CONFLICT', 'Duplicate article ID.');
    if (entry.id) ids.add(entry.id);
    if (entry.publicUrl !== undefined && !publicBilibiliUrl(entry.publicUrl)) fail('REGISTRY_INVALID', 'Invalid public URL.');
    if (entry.stage === 'published' && !entry.publicUrl) fail('REGISTRY_INVALID', 'Published state requires a verified public URL.');
    if (['sourceHash', 'sourceCommit', 'renderHash'].some(key => entry[key] !== undefined && !new RegExp(key === 'sourceCommit' ? '^[a-f0-9]{40}$' : '^[a-f0-9]{64}$').test(entry[key]))) fail('REGISTRY_INVALID', 'Invalid revision or content hash.');
    if (Object.keys(entry).some(key => !['id', 'stage', 'sourceUrl', 'sourceHash', 'sourceCommit', 'renderHash', 'publicUrl', 'images', 'renderedLinks', 'pending'].includes(key))) fail('REGISTRY_INVALID', 'Unexpected registry field.');
    if (entry.pending !== undefined && (!['submitting', 'review_pending'].includes(entry.stage)
      || typeof entry.pending?.title !== 'string' || typeof entry.pending.html !== 'string'
      || !entry.pending.title.trim() || !entry.pending.html.trim() || Object.keys(entry.pending).length !== 2
      || !entry.sourceHash || !entry.renderHash)) fail('REGISTRY_INVALID', 'The pending submission snapshot is invalid.');
    if (entry.renderedLinks !== undefined && (!entry.renderedLinks || typeof entry.renderedLinks !== 'object' || Array.isArray(entry.renderedLinks)
        || Object.entries(entry.renderedLinks).some(([slug, url]) => !/^[a-z0-9][a-z0-9-]*$/.test(slug) || !publicBilibiliUrl(url)))) fail('REGISTRY_INVALID', 'Invalid links from the saved Bilibili rendering.');
    if (entry.images && (typeof entry.images !== 'object' || Array.isArray(entry.images) || Object.entries(entry.images).some(([hash, url]) => !/^[a-f0-9]{64}$/.test(hash) || bilibiliImageUrl(url) !== url))) fail('REGISTRY_INVALID', 'Image records must contain stable Bilibili CDN URLs only.');
    if (config.articles[slug]?.id && config.articles[slug].id !== entry.id) fail('REGISTRY_CONFLICT', 'Configured article ID conflicts with the registry.');
    if (entry.id && Object.entries(config.articles).some(([other, binding]) => other !== slug && binding.id === entry.id)) fail('REGISTRY_CONFLICT', 'An ID is assigned to another source article.');
  }
  return registry;
}

export function effectiveBilibiliConfig(config, registry, articles, renderedLinks) {
  const result = structuredClone(config);
  for (const [slug, entry] of Object.entries(registry.articles)) {
    if (config.articles[slug]?.enabled === false) continue;
    result.articles[slug] = { ...result.articles[slug], id: entry.id ?? undefined, enabled: true, published: entry.stage === 'published', ...(entry.publicUrl ? { publicUrl: entry.publicUrl } : {}) };
  }
  if (config.newArticles.enabled) for (const [slug, article] of articles) {
    if (!result.articles[slug] && !article.data.draft && article.data.bilibili !== false) result.articles[slug] = { enabled: true, published: false };
  }
  if (renderedLinks) for (const [slug, entry] of Object.entries(result.articles)) {
    const url = Object.hasOwn(renderedLinks, slug) ? renderedLinks[slug] : undefined;
    entry.published = Boolean(url);
    if (url) entry.publicUrl = url; else delete entry.publicUrl;
  }
  return result;
}

export function publishedBilibiliLinks(config) {
  return Object.fromEntries(Object.entries(config.articles)
    .filter(([, entry]) => entry.published && entry.publicUrl)
    .map(([slug, entry]) => [slug, entry.publicUrl]));
}

function rewriteBilibiliLink(href, config, articles) {
  if (!href || href.startsWith('#')) fail('UNSUPPORTED_ANCHOR', 'Heading anchors require an explicit Bilibili conversion.');
  const u = new URL(href, config.blogUrl);
  if (!['https:', 'http:', 'mailto:'].includes(u.protocol) || u.username || u.password) fail('UNSAFE_LINK', 'Unsupported article link.');
  const settings = sourceSettings(config);
  if (u.origin === new URL(config.blogUrl).origin && u.pathname.startsWith(settings.articlePath)) {
    const slug = decodeURIComponent(u.pathname.slice(settings.articlePath.length).replace(/\/$/, ''));
    if (articles.get(slug)?.data.draft) fail('MAPPING_REQUIRED', 'A link points to an unpublished blog draft.');
    if (u.hash) fail('UNSUPPORTED_ANCHOR', 'An article anchor needs an explicit conversion.');
    const binding = config.articles[slug];
    if (binding?.published && binding.publicUrl) return binding.publicUrl;
  }
  return u.href;
}

export function bilibiliSeriesNeighbors(article, articles, include = () => true) {
  if (!article.data.series) return [];
  const members = [...articles.values()].filter(item => item.data.series === article.data.series && !item.data.draft && include(item))
    .sort((a, b) => a.data.seriesOrder - b.data.seriesOrder);
  if (new Set(members.map(item => item.data.seriesOrder)).size !== members.length) fail('SOURCE_INVALID', 'Duplicate series order.');
  const index = members.findIndex(item => item.slug === article.slug);
  return [members[index - 1], members[index + 1]];
}

function appendBilibiliNavigation($, article, config, articles, legacyNavigation) {
  const [previous, next] = bilibiliSeriesNeighbors(article, articles,
    item => !legacyNavigation || item.slug === article.slug || config.articles[item.slug]?.published);
  const authored = new Set($('a[href]').toArray().flatMap(link => {
    const direction = /^(上一篇|下一篇)(?:[：:\s]|$)/u.exec($(link).text().trim())?.[1];
    return direction ? [`${direction} ${$(link).attr('href')}`] : [];
  }));
  const links = [[previous, '上一篇'], [next, '下一篇']].flatMap(([item, label]) => {
    const binding = item && config.articles[item.slug];
    const url = binding?.published && binding.publicUrl;
    if (!url || !legacyNavigation && authored.has(`${label} ${url}`)) return [];
    return [`<a href="${escapeHtml(url)}">${label}：${escapeHtml(displayTitle(item.data, config))}</a>`];
  });
  if (links.length) $.root().append(`<hr><p>${links.join('<br>')}</p>`);
}

export function renderBilibiliArticle(article, config, articles, { legacyNavigation = false } = {}) {
  const binding = config.articles[article.slug];
  const appendNavigation = ($, current, settings, posts) => appendBilibiliNavigation($, current, settings, posts, legacyNavigation);
  const prepared = renderArticle(article, { ...config, columns: {}, richTableMode: 'rows' }, articles, { allowNew: true, allowPendingLinks: true, target: { title: binding?.title ?? displayTitle(article.data, config), titleLimit: 40, rewriteLink: rewriteBilibiliLink, appendNavigation } });
  const $ = load(prepared.html, null, false);
  // The native editor has no inline-code mark. Its textStyle mark supports
  // background colors, so retain an explicit visual code distinction there.
  $('code').filter((_, code) => !$(code).closest('pre').length).each((_, code) => {
    $(code).replaceWith(`<span style="background-color: rgb(241, 242, 243)">${escapeHtml($(code).text())}</span>`);
  });
  if ($('span[style]').length) prepared.notices.push('Inline code uses Bilibili-native gray background text; characters remain copyable.');
  $('table').each((_, table) => {
    const rows = $(table).find('tr').toArray();
    const header = $(rows[0]).children('th').toArray().map(cell => $(cell).html());
    const data = header.length ? rows.slice(1) : rows;
    $(table).replaceWith('<ul>' + data.map(row => '<li>' + $(row).children('td,th').toArray().map((cell, i) => `<p>${header[i] ? `<strong>${header[i]}</strong>：` : ''}${$(cell).html()}</p>`).join('') + '</li>').join('') + '</ul>');
    prepared.notices.push('Table expanded into row items for Bilibili.');
  });
  $('ul').each((_, list) => { if ($(list).next().is('ul')) $(list).after('<hr>'); });
  if (!binding?.sourceUrl) $.root().append(`<hr><p>原文：<a href="${escapeHtml(publicSourceUrl(config, article.slug))}">博客原文</a></p>`);
  if (binding?.plainLinks?.length) {
    const plainLinks = new Set(binding.plainLinks);
    $('a[href]').each((_, element) => {
      const link = $(element), href = link.attr('href');
      if (!plainLinks.has(href)) return;
      const address = $('<span>').attr('style', 'background-color: rgb(241, 242, 243)').text(href);
      link.replaceWith($('<span>').append(link.contents()).append('（', address, '）'));
    });
  }
  return { ...prepared, html: $.html(), authorMid: config.authorMid, url: binding?.publicUrl, notices: prepared.notices.map(value => value.replaceAll('Zhihu', 'Bilibili')) };
}

export async function prepareBilibiliAsset(asset, prepared, sourceRoot, config, directory) {
  let result = await prepareAsset(asset, prepared, sourceRoot, config, directory);
  const metadata = await sharp(result.file, { animated: true }).metadata();
  if (metadata.pages > 1) fail('ASSET_FORMAT', 'Animated images need an explicit Bilibili conversion.');
  if (!['png', 'jpeg'].includes(metadata.format)) {
    const bytes = await sharp(result.file).png().toBuffer();
    result = { ...result, hash: sha256(bytes), file: path.join(directory, sha256(bytes) + '.png') };
    await fs.writeFile(result.file, bytes);
  }
  if ((await fs.stat(result.file)).size > 5 * 1024 * 1024) fail('ASSET_SIZE', 'Bilibili images must not exceed 5 MiB.');
  return result;
}

export function materializeBilibiliImages(html, images) {
  const $ = load(html, null, false);
  $('img').each((_, image) => {
    const key = new URL($(image).attr('src')).pathname.slice(1);
    const url = bilibiliImageUrl(images[key]);
    if (!url) fail('ASSET_NOT_UPLOADED', 'Every image must be uploaded to the Bilibili CDN before saving.');
    $(image).attr('src', url);
  });
  return $.html();
}

export function bilibiliClipboardHtml(html, literalEdits = []) {
  const $ = load(html, null, false);
  // Keep literal URLs and .md filenames out of the native paste linkifier.
  // Their ASCII punctuation is restored in the editor before checking the result.
  $('span[style="background-color: rgb(241, 242, 243)"]').each((_, span) => {
    const value = $(span).text();
    const protectedValue = /^https?:\/\/\S+$/i.test(value) ? value.replaceAll('.', '⋅').replaceAll(':', '∶')
      : /^[a-z0-9_-]+\.md$/i.test(value) ? value.replace('.', '⋅') : value;
    if (protectedValue !== value) {
      literalEdits.push({ protectedValue, value });
      $(span).text(protectedValue);
    }
  });
  $('img').each((_, image) => {
    const url = bilibiliImageUrl($(image).attr('src'));
    if (!url) fail('ASSET_NOT_UPLOADED', 'Native clipboard images require a verified Bilibili CDN URL.');
    const caption = $(image).closest('figure').children('figcaption');
    if (caption.length > 1 || caption.children().length || caption.text().length > 100) fail('UNSUPPORTED_CAPTION_FORMAT', 'Native Bilibili captions must be plain text up to 100 characters.');
    // Match the editor's own copy format. Plain HTML images are downloaded and
    // uploaded again by its paste handler, changing their persistent identity.
    $(image).attr({ src: url, 'data-url': url, 'data-eva-image': 'enhanced', 'data-caption': caption.text(), alt: caption.text() || '[图片]' });
  });
  $('figcaption').remove();
  return $.html();
}

export function compareBilibiliArticle(expected, actual) {
  const a = describeHtml(normalizeBilibiliHtml(expected.html)), b = describeHtml(normalizeBilibiliHtml(actual.html));
  const checks = { title: expected.title === actual.title };
  for (const key of ['text', 'headings', 'code', 'links', 'tables', 'subtitles', 'lists', 'formats']) checks[key] = JSON.stringify(a[key]) === JSON.stringify(b[key]);
  const images = value => value.map(bilibiliImageIdentity);
  checks.images = b.images.every(value => bilibiliImageUrl(value)) && JSON.stringify(images(a.images)) === JSON.stringify(images(b.images)) && actual.imagesLoaded !== false;
  return { ok: Object.values(checks).every(Boolean), checks };
}

export function comparePublishedBilibiliArticle(expected, actual) {
  if (!publicBilibiliUrl(actual.publicUrl) || !new URL(actual.publicUrl).pathname.startsWith('/opus/')) return compareBilibiliArticle(expected, actual);
  const opusId = new URL(actual.publicUrl).pathname.split('/')[2];
  const source = load(expected.html, null, false);
  const page = load(actual.html, null, false);
  const httpUrl = value => {
    try {
      const url = new URL(value);
      if (publicBilibiliUrl(url.origin + url.pathname)) url.searchParams.delete('spm_id_from');
      return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
    } catch { return null; }
  };
  page('.code-block-container.opus-para-code').each((_, element) => {
    const code = page(element).find('pre.code-block-code');
    if (code.length === 1) page(element).replaceWith(code);
  });
  page('a.opus-text-rich-hl.link[href]').each((_, element) => {
    let url;
    try { url = new URL(page(element).attr('href'), actual.publicUrl); } catch { return; }
    const redirect = url.searchParams.getAll('redirect_url');
    if (url.origin === 'https://www.bilibili.com' && url.pathname === '/york/link-middle-page' && url.searchParams.get('rid') === opusId && redirect.length === 1 && httpUrl(redirect[0])) {
      page(element).attr('href', redirect[0]);
    }
  });
  page('a[href]').each((_, element) => {
    const href = page(element).attr('href');
    const canonical = httpUrl(href);
    if (canonical && publicBilibiliUrl(canonical)) page(element).attr('href', canonical);
  });
  const wanted = source('a[href]').toArray().map(element => ({ element, url: httpUrl(source(element).attr('href')) }));
  const destinations = new Set(wanted.map(link => link.url).filter(Boolean));
  const shown = page('a[href],span[style="background:;color:;"]').toArray().flatMap(element => {
    const item = page(element);
    if (item.is('a')) return [{ element, url: httpUrl(item.attr('href')) }];
    const text = item.text().trim(), url = httpUrl(text);
    return item.children().length === 0 && destinations.has(url) ? [{ element, url, text }] : [];
  });
  const plainLinks = [];
  if (wanted.length === shown.length && wanted.every((link, i) => link.url && link.url === shown[i].url)) {
    shown.forEach((link, i) => {
      if (link.text === undefined) return;
      source(wanted[i].element).text(link.text);
      page(link.element).replaceWith(page('<a>').attr('href', link.url).text(link.text));
      plainLinks.push(link.url);
    });
  }
  return { ...compareBilibiliArticle({ ...expected, html: source.html() }, { ...actual, html: page.html() }), plainLinks };
}

export function normalizeBilibiliHtml(html) {
  const $ = load(html, null, false);
  $('.eva3-code-block-line-number,svg.eva3-link-icon').remove();
  $('.eva3-image-tools,.eva3-image-caption.is-placeholder,.eva3-image-caption[data-empty="true"]').remove();
  $('.eva3-image-caption').each((_, caption) => $(caption).replaceWith(`<figcaption>${escapeHtml($(caption).text())}</figcaption>`));
  $('img.ProseMirror-separator').filter((_, image) => !$(image).attr('src')).remove();
  $('span[style],strong[style],b[style],em[style],i[style],del[style],s[style]').each((_, span) => {
    const style = $(span).attr('style');
    if (!/(?:^|;)\s*background(?:-color)?\s*:\s*(?:rgb\(\s*241\s*,\s*242\s*,\s*243\s*\)|#f1f2f3|linear-gradient\(\s*transparent\s+50%\s*,\s*var\(--Ga1(?:\s*,\s*#f1f2f3)?\)\s+50%\s*\))\s*(?:;|$)/i.test(style)) return;
    const code = $('<code>');
    if (span.tagName === 'span') $(span).replaceWith(code.attr('style', style).append($(span).contents()));
    else $(span).wrap(code);
  });
  return $.html();
}
