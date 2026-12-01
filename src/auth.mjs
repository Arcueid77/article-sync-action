import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { fail } from './core.mjs';
import { CreatorPublisher } from './publishing-browser.mjs';

const { values } = parseArgs({ options: { platform: { type: 'string', default: 'zhihu' }, author: { type: 'string' }, output: { type: 'string' }, 'github-repo': { type: 'string' } } });
const platform = values.platform;
const creator = platform === 'csdn' || platform === 'juejin';
if (!['zhihu', 'bilibili', 'csdn', 'juejin'].includes(platform)) fail('CONFIG_INVALID', 'Invalid browser publisher platform.');
if ((!creator || values.author) && !(['bilibili', 'juejin'].includes(platform) ? /^[1-9]\d{0,29}$/ : /^[a-zA-Z0-9_-]+$/).test(values.author ?? '')) fail('CONFIG_INVALID', '--author must match the selected platform account identifier.');
const domains = { zhihu: 'zhihu.com', bilibili: 'bilibili.com', csdn: 'csdn.net', juejin: 'juejin.cn' };
const domain = domains[platform];
const onlyPlatform = host => host === domain || host.endsWith('.' + domain);
const secretName = platform.toUpperCase() + '_STORAGE_STATE';
const repository = values['github-repo'];
if (repository && !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) fail('CONFIG_INVALID', 'Invalid GitHub repository.');
const stateRoot = process.env.LOCALAPPDATA ?? process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local/state');
const output = (platform === 'bilibili' || creator) && repository && !values.output ? null :
  path.resolve(values.output ?? path.join(stateRoot, `ArticleSyncAction/${platform}/private/storage-state.json`));
if (output) {
  let gitRoot;
  try { gitRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* A project-independent capture is also supported. */ }
  const normalizedOutput = output.toLowerCase();
  const roots = [process.cwd(), gitRoot].filter(Boolean).map(root => path.resolve(root).toLowerCase());
  if (normalizedOutput.includes(path.sep + '.git' + path.sep) || roots.some(root => normalizedOutput === root || normalizedOutput.startsWith(root + path.sep))) fail('AUTH_PATH_INVALID', 'Save authentication state outside the Git repository and working directory.');
  await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
}
const browser = await chromium.launch({ headless: false });
let confirmedAuthor = values.author;
try {
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const loginPages = { zhihu: 'https://www.zhihu.com/signin', bilibili: 'https://member.bilibili.com/platform/upload/text', csdn: 'https://passport.csdn.net/login', juejin: 'https://juejin.cn/' };
  await page.goto(loginPages[platform], { waitUntil: 'domcontentloaded' });
  console.log(`请在打开的专用浏览器中手动登录${({ zhihu: '知乎', bilibili: 'B站', csdn: 'CSDN', juejin: '掘金' })[platform]}。程序等待指定账号，最长 10 分钟；不会自动输入账号、密码或验证码。`);
  if (platform === 'bilibili') {
    let confirmed = false;
    const deadline = Date.now() + 600_000;
    while (Date.now() < deadline) {
      try {
        const response = await context.request.get('https://api.bilibili.com/x/web-interface/nav', { timeout: 10_000 });
        const user = await response.json();
        if (response.ok() && user.code === 0 && user.data?.isLogin && String(user.data.mid) === values.author) { confirmed = true; break; }
      } catch { /* Manual login remains pending. */ }
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
    if (!confirmed) fail('AUTH_REQUIRED', 'The expected Bilibili account did not log in before the timeout.');
  } else if (creator) {
    let confirmed = false;
    const deadline = Date.now() + 600_000;
    const publisher = new CreatorPublisher({ platform, author: values.author }, context);
    while (Date.now() < deadline) {
      const cookies = await context.cookies(loginPages[platform]);
      if (cookies.some(cookie => /^(UserName|sessionid|sessionid_ss|sid_guard)$/.test(cookie.name))) {
        try { confirmedAuthor = await publisher.assertAuthor(); confirmed = true; break; }
        catch (error) { if (error.code === 'AUTHOR_MISMATCH') throw error; }
      }
      await new Promise(resolve => setTimeout(resolve, 3500));
    }
    if (!confirmed) fail('AUTH_REQUIRED', 'The expected creator account could not be verified.');
  } else await page.waitForFunction(async author => {
    try { const response = await fetch('/api/v4/me', { credentials: 'include' }); const user = await response.json(); return response.ok && user.url_token === author; } catch { return false; }
  }, values.author, { polling: 3000, timeout: 600_000 });
  const raw = await context.storageState();
  const state = {
    cookies: raw.cookies.filter(cookie => onlyPlatform(cookie.domain.replace(/^\./, '').toLowerCase())),
    origins: raw.origins.filter(item => { const url = new URL(item.origin); return url.protocol === 'https:' && onlyPlatform(url.hostname); }),
  };
  if (!state.cookies.length) fail('AUTH_STATE_INVALID', 'No selected-platform session was captured.');
  const serialized = JSON.stringify(state);
  if (output) await fs.writeFile(output, serialized, { mode: 0o600 });
  if (repository) {
    const authorVariable = platform.toUpperCase() + '_AUTHOR';
    if (creator) {
      let variables;
      try {
        variables = JSON.parse(execFileSync('gh', ['variable', 'list', '--repo', repository, '--json', 'name,value'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }));
      } catch { fail('AUTH_SECRET_SAVE_FAILED', 'Could not read the configured GitHub account before saving the session.'); }
      const prior = variables.find(variable => variable.name === authorVariable)?.value;
      if (prior && prior !== confirmedAuthor) fail('AUTHOR_MISMATCH', 'The scanned account differs from the account configured in GitHub.');
    }
    await new Promise((resolve, reject) => {
      const child = spawn('gh', ['secret', 'set', secretName, '--repo', repository], { shell: false, stdio: ['pipe', 'ignore', 'pipe'] });
      const rejected = () => reject(Object.assign(new Error('The GitHub secret could not be saved.'), { code: 'AUTH_SECRET_SAVE_FAILED' }));
      child.stderr.resume();
      child.stdin.on('error', rejected);
      child.on('error', rejected);
      child.on('exit', code => code === 0 ? resolve() : rejected());
      child.stdin.end(serialized);
    });
    if (creator) {
      try { execFileSync('gh', ['variable', 'set', authorVariable, '--repo', repository, '--body', confirmedAuthor], { stdio: 'ignore', timeout: 15000 }); }
      catch { fail('AUTH_SECRET_SAVE_FAILED', 'The session was saved, but the GitHub author variable was not recorded.'); }
    }
    console.log(`已安全保存 GitHub Actions Secret：${secretName}。`);
  }
  if (creator) console.log('已核对创作者账号 ' + confirmedAuthor + '。');
  if (output) console.log(`登录态已保存到：${output}（内容不会打印）。`);
} catch (error) {
  console.error(error.code ?? 'AUTH_CAPTURE_FAILED');
  process.exitCode = 1;
} finally { await browser.close(); }
