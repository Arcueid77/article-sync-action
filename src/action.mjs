import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { fail } from './errors.mjs';

const pilotPlatforms = ['cnblogs', 'devto', 'csdn', 'juejin'];

export function actionInputs(env = process.env) {
  const platform = env.SYNC_PLATFORM || 'zhihu';
  if (!['zhihu', 'bilibili', ...pilotPlatforms].includes(platform)) fail('ARGUMENT_INVALID', 'Unsupported synchronization platform.');
  const mode = env.SYNC_MODE || 'plan';
  if (!['plan', 'verify', 'apply', ...(platform === 'bilibili' ? ['draft', 'inspect', 'reconcile'] : pilotPlatforms.includes(platform) ? ['draft'] : [])].includes(mode)) fail('ARGUMENT_INVALID', 'Unsupported synchronization mode.');
  const article = env.SYNC_ARTICLE || 'all';
  const slugs = platform === 'zhihu' ? [article] : article.split(',');
  if (!slugs.every(slug => /^[a-z0-9][a-z0-9-]*$/.test(slug)) || slugs.length > 1 && (new Set(slugs).size !== slugs.length || slugs.includes('all'))) fail('ARGUMENT_INVALID', 'Invalid article selection.');
  const sourceRoot = path.resolve(env.GITHUB_WORKSPACE || process.cwd(), env.SYNC_SOURCE_ROOT || '.');
  const config = path.resolve(sourceRoot, env.SYNC_CONFIG || 'article-sync.json');
  if ([sourceRoot, config].some(value => /[\r\n\0]/.test(value))) fail('ARGUMENT_INVALID', 'Invalid path.');
  const expectedSha = env.SYNC_EXPECTED_SHA || '';
  if (expectedSha && !/^[a-f0-9]{40}$/.test(expectedSha)) fail('ARGUMENT_INVALID', 'expected-sha must be a full commit SHA.');
  const changedOnly = env.SYNC_ZHIHU_CHANGED_ONLY === 'true';
  if (changedOnly && (platform !== 'zhihu' || mode !== 'apply')) fail('ARGUMENT_INVALID', 'Changed-only synchronization requires Zhihu apply mode.');
  return { platform, mode, article, sourceRoot, config, expectedSha, changedOnly };
}

export function assertTrustedEvent(env, event, mode) {
  if (mode === 'plan' || env.GITHUB_ACTIONS !== 'true') return;
  const branch = event.repository?.default_branch;
  if (!branch || event.repository?.full_name !== env.GITHUB_REPOSITORY || env.GITHUB_REF !== `refs/heads/${branch}` || !['push', 'workflow_dispatch', 'workflow_run', 'schedule'].includes(env.GITHUB_EVENT_NAME)) fail('UNTRUSTED_EVENT', 'Online synchronization only runs from the owning repository default branch.');
  if (env.GITHUB_EVENT_NAME === 'workflow_run' && (event.workflow_run?.conclusion !== 'success' || event.workflow_run?.head_branch !== branch || event.workflow_run?.head_repository?.full_name !== env.GITHUB_REPOSITORY)) fail('UNTRUSTED_EVENT', 'The upstream workflow must be a successful default-branch run in this repository.');
}

export async function isLatestDeployment(env, event, fetchImpl = fetch) {
  const workflowRun = env.GITHUB_EVENT_NAME === 'workflow_run';
  const monitored = env.SYNC_DEPLOYMENT_WORKFLOW;
  if (env.GITHUB_ACTIONS !== 'true' || !workflowRun && !(env.GITHUB_EVENT_NAME === 'schedule' && monitored)) return true;
  const id = workflowRun ? event.workflow_run?.workflow_id : monitored;
  const validWorkflow = workflowRun ? Number.isSafeInteger(id) : /^[\w.-]+\.ya?ml$/.test(id);
  if (!env.GITHUB_TOKEN || !validWorkflow) fail('DEPLOYMENT_STATE_UNAVAILABLE', 'A token with actions read permission and a deployment workflow are required.');
  const params = new URLSearchParams({ branch: event.repository.default_branch, status: 'success', per_page: '1', ...(monitored && { event: 'push' }) });
  const url = new URL('/repos/' + env.GITHUB_REPOSITORY + '/actions/workflows/' + id + '/runs?' + params, 'https://api.github.com');
  let data;
  try {
    const response = await fetchImpl(url.href, { headers: { Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (!response.ok) fail('DEPLOYMENT_STATE_UNAVAILABLE', 'Cannot verify the newest successful deployment.');
    data = await response.json();
  } catch { fail('DEPLOYMENT_STATE_UNAVAILABLE', 'Cannot verify the newest successful deployment.'); }
  const latest = data.workflow_runs?.[0];
  if (!latest) fail('DEPLOYMENT_STATE_UNAVAILABLE', 'No successful deployment was returned.');
  if (monitored && (latest.head_repository?.full_name !== env.GITHUB_REPOSITORY || latest.head_sha !== env.SYNC_EXPECTED_SHA || latest.event !== 'push')) return false;
  return !workflowRun || latest.id === event.workflow_run.id;
}

export async function runAction(env = process.env) {
  const inputs = actionInputs(env);
  const event = env.GITHUB_ACTIONS === 'true' ? JSON.parse(await fs.readFile(env.GITHUB_EVENT_PATH, 'utf8')) : {};
  assertTrustedEvent(env, event, inputs.mode);
  const directory = await fs.mkdtemp(path.join(env.RUNNER_TEMP || os.tmpdir(), 'article-sync-'));
  const output = path.join(directory, 'output');
  if (env.GITHUB_OUTPUT) await fs.appendFile(env.GITHUB_OUTPUT, 'output-directory=' + output + '\nreport=' + path.join(output, 'report.json') + '\n');
  if (inputs.mode !== 'plan' && !await isLatestDeployment(env, event)) {
    await fs.mkdir(output, { recursive: true });
    await fs.writeFile(path.join(output, 'report.json'), JSON.stringify({ version: 1, status: 'skipped', code: 'STALE_DEPLOYMENT', articles: [] }, null, 2) + '\n');
    console.log('A newer deployment succeeded during setup; the old source was skipped.');
    return 0;
  }
  const pilot = pilotPlatforms.includes(inputs.platform);
  const script = pilot ? './publishing-cli.mjs' : inputs.platform === 'bilibili' ? './bilibili-cli.mjs' : './cli.mjs';
  const args = [fileURLToPath(new URL(script, import.meta.url)), '--mode', inputs.mode, '--article', inputs.article, '--source-root', inputs.sourceRoot, '--config', inputs.config, '--output', output, '--cache', path.join(directory, 'images.json')];
  if (inputs.expectedSha) args.push('--expected-sha', inputs.expectedSha);
  if (inputs.changedOnly) args.push('--changed-only');
  if (pilot) args.push('--platform', inputs.platform);
  const childEnv = { ...env };
  delete childEnv.SYNC_INSTALL_CHROMIUM_ON_DEMAND;
  if (inputs.changedOnly && env.GITHUB_ACTIONS === 'true') childEnv.SYNC_INSTALL_CHROMIUM_ON_DEMAND = 'true';
  delete childEnv.ZHIHU_STORAGE_STATE_FILE;
  delete childEnv.BILIBILI_STORAGE_STATE_FILE;
  if (inputs.mode === 'plan' || inputs.platform !== 'zhihu') delete childEnv.ZHIHU_STORAGE_STATE;
  if (inputs.mode === 'plan' || inputs.platform !== 'bilibili') delete childEnv.BILIBILI_STORAGE_STATE;
  if (!pilot || inputs.mode === 'plan') delete childEnv.PILOT_CREDENTIAL;
  if (inputs.mode === 'plan') delete childEnv.GITHUB_TOKEN;
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: childEnv, stdio: 'inherit', shell: false });
    child.on('error', reject);
    child.on('exit', code => resolve(code ?? 1));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await runAction(); }
  catch (error) { console.error(error.code ?? 'ACTION_FAILED'); process.exitCode = 1; }
}
