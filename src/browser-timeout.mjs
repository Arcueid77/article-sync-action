import { SyncError } from './core.mjs';

// This timer runs in Node, even when Chromium's renderer cannot run its own timers.
export async function withTimeout(operation, ms, code, phase) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new SyncError(code, phase), { phase, timedOut: true })), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export const logStage = event => console.log(JSON.stringify(event));

export async function closeBrowser(browser, { timeoutMs = 5000, log = logStage } = {}) {
  const phase = 'browser.close';
  const start = performance.now();
  log({ phase, event: 'start' });
  try {
    await withTimeout(browser.close(), timeoutMs, 'BROWSER_CLOSE_FAILED', phase);
    log({ phase, event: 'end', elapsedMs: Math.round(performance.now() - start) });
  } catch (cause) {
    const diagnostic = { phase, elapsedMs: Math.round(performance.now() - start), timedOut: cause.timedOut === true };
    log({ ...diagnostic, event: 'failed', code: 'BROWSER_CLOSE_FAILED' });
    throw Object.assign(new SyncError('BROWSER_CLOSE_FAILED', phase), { diagnostic });
  }
}
