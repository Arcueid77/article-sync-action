import { load } from 'cheerio';
import { escapeHtml, fail } from './core.mjs';
import { publishedAddress } from './publishing-source.mjs';

const numericId = raw => (typeof raw === 'number' && Number.isSafeInteger(raw) || typeof raw === 'string') && /^[1-9]\d{0,30}$/.test(String(raw)) ? String(raw) : null;
const hardReadFailure = (response, write) => {
  if ([401, 403].includes(response.status)) fail('AUTH_REQUIRED', 'The publishing credential was refused.');
  if ([412, 429].includes(response.status)) fail('WEBSITE_ACCESS_RESTRICTED', 'Publication traffic was restricted.');
  if (!response.ok) fail(write ? 'WRITE_OUTCOME_UNKNOWN' : 'PLATFORM_READ_FAILED', 'The publishing service returned HTTP ' + response.status + '.');
};
async function request(fetchImpl, url, options, write) {
  try { return await fetchImpl(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(25000) }); }
  catch { fail(write ? 'WRITE_OUTCOME_UNKNOWN' : 'PLATFORM_READ_FAILED', 'The publishing service did not respond.'); }
}

export class DevPublisher {
  constructor(config, token, fetchImpl = fetch) { this.config = config; this.token = token; this.fetch = fetchImpl; }
  async call(endpoint, method = 'GET', article) {
    const response = await request(this.fetch, 'https://dev.to/api' + endpoint, {
      method, headers: { 'api-key': this.token, Accept: 'application/vnd.forem.api-v1+json', 'Content-Type': 'application/json' },
      body: article && JSON.stringify({ article }),
    }, method !== 'GET');
    hardReadFailure(response, method !== 'GET');
    try { return await response.json(); }
    catch { fail(method === 'GET' ? 'PLATFORM_READ_FAILED' : 'WRITE_OUTCOME_UNKNOWN', 'DEV did not return a readable receipt.'); }
  }
  async assertAuthor() {
    const user = await this.call('/users/me');
    if (user?.username?.toLowerCase() !== this.config.author.toLowerCase() || !numericId(user.id)) fail('AUTHOR_MISMATCH', 'The DEV token belongs to a different account.');
  }
  normalize(item) {
    const id = numericId(item?.id);
    if (!id || typeof item.title !== 'string' || item.user?.username?.toLowerCase() !== this.config.author.toLowerCase()) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'DEV returned an unconfirmed author or article.');
    const publicUrl = publishedAddress(this.config, item.url);
    return {
      id, title: item.title, markdown: item.body_markdown, html: item.body_html,
      canonical: item.canonical_url, published: Boolean(item.published ?? item.published_at),
      ...(publicUrl && { publicUrl }),
    };
  }
  async inventory() {
    const items = [];
    for (let page = 1; page <= 100; page++) {
      const rows = await this.call('/articles/me/all?per_page=50&page=' + page);
      if (!Array.isArray(rows)) fail('INVENTORY_UNCONFIRMED', 'DEV did not return the owned articles and drafts.');
      items.push(...rows.map(row => this.normalize(row)));
      if (rows.length < 50) return items;
    }
    fail('INVENTORY_UNCONFIRMED', 'The secure DEV inventory limit was reached.');
  }
  async read(entry) {
    const items = (await this.inventory()).filter(item => item.id === entry.id);
    if (items.length !== 1) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'DEV does not show this ID in the owned article list.');
    return items[0];
  }
  async write(prepared, entry, { publish }) {
    const body = {
      title: prepared.title, body_markdown: prepared.markdown, canonical_url: prepared.sourceUrl,
      published: publish, ...(prepared.series && { series: prepared.series }),
    };
    const row = this.normalize(await this.call(entry?.id ? '/articles/' + entry.id : '/articles', entry?.id ? 'PUT' : 'POST', body));
    if (entry?.id && entry.id !== row.id) fail('REGISTRY_CONFLICT', 'DEV returned a different article ID.');
    return row;
  }
}

function rpcValue(value) {
  if (typeof value === 'boolean') return '<value><boolean>' + Number(value) + '</boolean></value>';
  if (typeof value === 'number' && Number.isSafeInteger(value)) return '<value><int>' + value + '</int></value>';
  if (Array.isArray(value)) return '<value><array><data>' + value.map(rpcValue).join('') + '</data></array></value>';
  if (value && typeof value === 'object') return '<value><struct>' + Object.entries(value).map(([key, member]) => '<member><name>' + escapeHtml(key) + '</name>' + rpcValue(member) + '</member>').join('') + '</struct></value>';
  return '<value><string>' + escapeHtml(value ?? '') + '</string></value>';
}
function decodeRpc($, value) {
  const kind = value.children().first();
  switch (kind[0]?.tagName) {
    case 'struct': return Object.fromEntries(kind.children('member').toArray().map(element => [$(element).children('name').text(), decodeRpc($, $(element).children('value'))]));
    case 'array': return kind.children('data').children('value').toArray().map(element => decodeRpc($, $(element)));
    case 'boolean': return kind.text() === '1';
    default: return value.text();
  }
}

export class CnblogsPublisher {
  constructor(config, token, fetchImpl = fetch) { this.config = config; this.token = token; this.fetch = fetchImpl; }
  async rpc(method, params, write = false) {
    const payload = '<?xml version="1.0" encoding="UTF-8"?><methodCall><methodName>' + method + '</methodName><params>'
      + params.map(value => '<param>' + rpcValue(value) + '</param>').join('') + '</params></methodCall>';
    const response = await request(this.fetch, 'https://rpc.cnblogs.com/metaweblog/' + encodeURIComponent(this.config.author), {
      method: 'POST', headers: { 'Content-Type': 'text/xml; charset=UTF-8' }, body: payload,
    }, write);
    hardReadFailure(response, write);
    const text = await response.text();
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) fail('PLATFORM_READ_FAILED', 'The MetaWeblog response is not supported.');
    const $ = load(text, { xml: true });
    const fault = $('methodResponse > fault > value').first();
    if (fault.length) {
      const data = decodeRpc($, fault);
      if (['401', '403'].includes(String(data.faultCode))) fail('AUTH_REQUIRED', 'The MetaWeblog token was refused.');
      fail(write ? 'WRITE_OUTCOME_UNKNOWN' : 'PLATFORM_READ_FAILED', 'The MetaWeblog request was rejected.');
    }
    const value = $('methodResponse > params > param > value');
    if (value.length !== 1) fail(write ? 'WRITE_OUTCOME_UNKNOWN' : 'PLATFORM_READ_FAILED', 'The MetaWeblog receipt is incomplete.');
    return decodeRpc($, value);
  }
  get login() { return [this.config.login || this.config.author, this.token]; }
  async assertAuthor() {
    const blogs = await this.rpc('blogger.getUsersBlogs', ['', ...this.login]);
    const blog = Array.isArray(blogs) && blogs.find(item => {
      try { const url = new URL(item.url); return url.host === 'www.cnblogs.com' && url.pathname.replace(/\/$/, '') === '/' + this.config.author; }
      catch { return false; }
    });
    if (!blog || blog.blogid === undefined || blog.blogid === null) fail('AUTHOR_MISMATCH', 'MetaWeblog does not identify the configured 博客园 blog.');
    this.blogId = String(blog.blogid);
  }
  normalize(item, id) {
    const actual = numericId(item?.postid);
    if (!actual || (id && actual !== id) || typeof item.title !== 'string') fail('ARTICLE_IDENTITY_UNCONFIRMED', 'MetaWeblog returned a different article.');
    const permalink = item.permaLink ?? item.link;
    const publicUrl = publishedAddress(this.config, typeof permalink === 'string' && permalink.startsWith('http://www.cnblogs.com/') ? permalink.replace(/^http:/, 'https:') : permalink);
    const explicitStatus = [item.post_status, item.wp_status].find(value => typeof value === 'string');
    return {
      id: actual, title: item.title, html: item.description,
      ...(explicitStatus && { published: explicitStatus === 'publish' }),
      ...(publicUrl && { publicUrl }),
      metadata: item,
    };
  }
  async inventory() {
    const items = await this.rpc('metaWeblog.getRecentPosts', [this.blogId, ...this.login, 100]);
    if (!Array.isArray(items) || items.length >= 100) fail('INVENTORY_UNCONFIRMED', '博客园 did not return a complete recent article list.');
    return items.map(item => this.normalize(item));
  }
  async read(entry) {
    return this.normalize(await this.rpc('metaWeblog.getPost', [entry.id, ...this.login]), entry.id);
  }
  async write(prepared, entry, { publish, current }) {
    const previous = current?.metadata ?? {};
    const fields = ['mt_allow_comments', 'mt_allow_pings', 'mt_excerpt', 'mt_keywords', 'mt_basename'];
    const categories = ['[Markdown]', ...(Array.isArray(previous.categories) ? previous.categories.filter(value => value !== '[Markdown]') : [])];
    if (prepared.series && !categories.includes(prepared.series)) categories.push(prepared.series);
    const input = {
      ...Object.fromEntries(fields.filter(key => Object.hasOwn(previous, key)).map(key => [key, previous[key]])),
      title: prepared.title, description: prepared.markdown, categories,
    };
    if (entry?.id) {
      const ok = await this.rpc('metaWeblog.editPost', [entry.id, ...this.login, input, publish], true);
      if (ok !== true && ok !== '1') fail('WRITE_OUTCOME_UNKNOWN', '博客园 has not confirmed the edit.');
      return { id: entry.id, ...(entry.publicUrl && { publicUrl: entry.publicUrl }) };
    }
    const id = numericId(await this.rpc('metaWeblog.newPost', [this.blogId, ...this.login, input, publish], true));
    if (!id) fail('WRITE_OUTCOME_UNKNOWN', '博客园 has not confirmed the new article ID.');
    return { id };
  }
}
