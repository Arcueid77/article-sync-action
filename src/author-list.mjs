import { fail, SyncError } from './core.mjs';
import { logStage, withTimeout } from './browser-timeout.mjs';

const authPath = /^\/(?:account\/(?:unhuman|verify|captcha)|signin|signup|login|captcha|challenge|unhuman|verify|security\/verify|cdn-cgi\/challenge-platform)(?:\/|$)/i;

function checkResponse(result, expected) {
  const url = new URL(result.url);
  if (result.status === 401 || result.status === 403 || result.blocked || authPath.test(url.pathname) ||
      url.origin !== expected.origin || url.pathname !== expected.pathname) {
    fail('AUTH_REQUIRED', 'Zhihu requires an authenticated, unchallenged author session.');
  }
  if (result.status === 429) fail('WEBSITE_RATE_LIMITED', 'Zhihu rate-limited the author lookup.');
  if (result.status !== undefined && result.status !== 200) fail('AUTHOR_LIST_UNAVAILABLE', 'The author lookup did not succeed.');
}

// Runs in the profile document. Return only the fields needed to prove ownership
// and title uniqueness. A challenge or redirect is never followed by another route.
async function readApi({ pathname, query, origin, profilePath, identity }) {
  if (location.origin !== origin || location.pathname !== profilePath) return { url: location.href, blocked: true };
  const response = await fetch(pathname + query, { credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(20_000) });
  const result = { status: response.status, url: response.url };
  if (response.status !== 200) return result;
  if (response.headers.get('content-type')?.includes('text/html')) {
    // An API response replaced by an interstitial cannot authorize a write.
    return { ...result, blocked: true };
  }
  let json;
  try { json = await response.json(); } catch { return { ...result, invalidBody: true }; }
  if (identity) return { ...result, author: json?.url_token };
  return { ...result, end: json?.paging?.is_end, articles: Array.isArray(json?.data)
    ? json.data.map(item => ({ id: item?.id, title: item?.title, author: item?.author?.url_token })) : null };
}

export async function readOwnArticles(context, author, profileUrl, {
  totalMs = 65_000, navigationMs = 40_000, requestMs = 22_000, closeMs = 5000, log = logStage,
} = {}) {
  const profile = new URL(profileUrl);
  const deadline = performance.now() + totalMs;
  const me = new URL('/api/v4/me', profile);
  const list = new URL('/api/v4/members/' + author + '/articles', profile);
  const knownPaths = new Set([profile.pathname, me.pathname, list.pathname]);
  let deny;
  const denied = new Promise((_, reject) => { deny = reject; });
  denied.catch(() => {}); // A document can redirect between two awaited steps.
  const locationLabel = raw => {
    const url = new URL(raw);
    const path = knownPaths.has(url.pathname) ? url.pathname : url.pathname.match(authPath)?.[0] ?? '/[redacted]';
    return url.hostname + path;
  };
  async function step(phase, limit, operation, { target, offset, validate, cleanup } = {}) {
    const start = performance.now();
    const details = { phase, ...(target && { location: locationLabel(target) }), ...(offset !== undefined && { offset }) };
    log({ ...details, event: 'start' });
    try {
      const ms = cleanup ? limit : Math.min(limit, deadline - start);
      if (ms <= 0) throw Object.assign(new SyncError('AUTHOR_LIST_UNAVAILABLE', phase), { timedOut: true });
      const pending = cleanup ? operation() : Promise.race([operation(), denied]);
      const result = await withTimeout(pending, ms, 'AUTHOR_LIST_UNAVAILABLE', phase);
      if (typeof result?.url === 'string') details.location = locationLabel(result.url);
      if (Number.isInteger(result?.status)) details.httpStatus = result.status;
      validate?.(result);
      log({ ...details, event: 'end', elapsedMs: Math.round(performance.now() - start) });
      return result;
    } catch (cause) {
      const code = cause instanceof SyncError ? cause.code : 'AUTHOR_LIST_UNAVAILABLE';
      const diagnostic = { ...details, ...cause.responseDetails, elapsedMs: Math.round(performance.now() - start), timedOut: cause.timedOut === true || cause.name === 'TimeoutError' };
      log({ ...diagnostic, event: 'failed', code });
      throw Object.assign(new SyncError(code, phase), { diagnostic });
    }
  }

  let page;
  let failed = false;
  try {
    page = await step('author.page.open', requestMs, () => context.newPage());
    page.on('response', response => {
      const url = new URL(response.url());
      const request = response.request();
      // The frame for a navigation response may not yet exist in Playwright.
      let isDocument = false;
      if (request.isNavigationRequest()) {
        try { isDocument = request.frame() === page.mainFrame(); } catch { /* goto also checks its final response. */ }
      }
      if (!isDocument && !(url.origin === profile.origin && [me.pathname, list.pathname].includes(url.pathname))) return;
      const httpStatus = response.status();
      const responseDetails = { location: locationLabel(url), httpStatus };
      log({ phase: 'author.http', event: 'headers', ...responseDetails });
      if (httpStatus === 401 || httpStatus === 403 || (isDocument && authPath.test(url.pathname))) {
        deny(Object.assign(new SyncError('AUTH_REQUIRED', 'The author session was refused.'), { responseDetails }));
      } else if (httpStatus === 429) {
        deny(Object.assign(new SyncError('WEBSITE_RATE_LIMITED', 'The author lookup was rate limited.'), { responseDetails }));
      }
    });
    // Separate the response headers from DOM readiness so a failed document can
    // be classified even when its scripts prevent DOMContentLoaded from firing.
    await step('author.goto', navigationMs, async () => {
      const response = await page.goto(profile.href, { waitUntil: 'commit', timeout: navigationMs });
      return { url: response?.url() ?? page.url(), status: response?.status() ?? 0 };
    }, { target: profile, validate: result => checkResponse(result, profile) });
    await step('author.dom', navigationMs, async () => {
      await page.waitForLoadState('domcontentloaded', { timeout: navigationMs });
      return { url: page.url() };
    }, { target: profile, validate: result => checkResponse(result, profile) });
    await step('author.challenge', requestMs, () => page.evaluate(() => {
      const visible = el => el.getClientRects().length > 0;
      const dialog = [...document.querySelectorAll('[role="dialog"],.Modal')].filter(visible).map(el => el.innerText).join(' ');
      const blocked = /安全验证|安全中心|验证码|登录知乎|登录.{0,4}知乎|captcha|just a moment/i.test(document.title) ||
        /请.{0,5}登录|登录知乎|人机验证|安全验证|完成验证|验证码/.test(dialog) ||
        /当前.{0,8}(?:网络|请求).{0,12}异常.{0,80}验证|请完成.{0,8}(?:安全|人机)验证/s.test(document.body?.innerText.slice(0, 600) ?? '') ||
        [...document.querySelectorAll('iframe[src*="captcha"],iframe[src*="challenge"],form[action*="signin"]')].some(visible);
      return { url: location.href, blocked };
    }), { target: profile, validate: result => checkResponse(result, profile) });

    const api = (target, query, identity) => page.evaluate(readApi, { pathname: target.pathname, query, origin: profile.origin, profilePath: profile.pathname, identity });
    await step('author.me', requestMs, () => api(me, '', true), { target: me, validate(result) {
      checkResponse(result, me);
      if (result.invalidBody) fail('AUTHOR_LIST_UNAVAILABLE', 'The identity response could not be read.');
      if (!result.author) fail('AUTH_REQUIRED', 'The signed-in author could not be confirmed.');
      if (result.author !== author) fail('AUTHOR_MISMATCH', 'The authenticated account is not the configured author.');
    } });
    const articles = [];
    const seen = new Set();
    for (let index = 0; index < 50; index++) {
      const offset = articles.length;
      const result = await step('author.articles', requestMs, () => api(list, '?offset=' + offset + '&limit=20', false), { target: list, offset, validate(result) {
        checkResponse(result, list);
        if (!Array.isArray(result.articles) || result.articles.length > 20 || typeof result.end !== 'boolean' || (!result.end && (!result.articles.length || index === 49))) {
          fail('AUTHOR_LIST_UNAVAILABLE', 'The complete owned article list could not be confirmed.');
        }
        for (const item of result.articles) {
          if (item.author && item.author !== author) fail('AUTHOR_MISMATCH', 'The list includes an article from another author.');
          if (typeof item.id !== 'string' || !/^\d{5,30}$/.test(item.id) || typeof item.title !== 'string' || item.author !== author || seen.has(item.id)) {
            fail('AUTHOR_LIST_UNAVAILABLE', 'The article list contains ambiguous identities.');
          }
          seen.add(item.id);
          articles.push({ id: item.id, title: item.title });
        }
      } });
      if (result.end) return articles;
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (page) {
      try { await step('author.page.close', closeMs, () => page.close(), { cleanup: true }); }
      catch (error) { if (!failed) throw error; } // Keep an observed auth refusal even if cleanup also fails.
    }
  }
}
