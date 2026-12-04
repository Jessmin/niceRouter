/** Isolated routing regression. Synthetic accounts and localhost upstream only. */
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const source = fileURLToPath(new URL('..', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'provider-routing-'));
const children = [];
const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(ADAPTER$|HOST$|PORT$|AUTO_CHECKIN_|AUTO_DISCOVER_DESKTOP_AUTH$|TRAE_|SOLO_|QODER_|WORKBUDDY_|MINIMAX_|DOUBAO_|UPSTREAM_|GATEWAY_|MODELS_FILE$|USERPROFILE$|APPDATA$|LOCALAPPDATA$)/i.test(key)));
const env = { ...inherited, HOST: '127.0.0.1', AUTO_CHECKIN_ENABLED: '0',
  USERPROFILE: join(temporary, 'profile'), APPDATA: join(temporary, 'profile', 'Roaming'),
  LOCALAPPDATA: join(temporary, 'profile', 'Local'), AUTO_DISCOVER_DESKTOP_AUTH: '0',
  QODER_WORKER: join(temporary, 'disabled'), QODER_INTL_WORKER: join(temporary, 'disabled'),
  WORKBUDDY_ENABLED: '0', MINIMAX_CODE_ENABLED: '0', DOUBAO_ENABLED: '0', UPSTREAM_KEY: '' };
let upstreamRequests = 0;
let apiHeaders = {};
const upstream = http.createServer(async (req, res) => {
  assert.equal(req.url, '/v1/chat/completions');
  const pieces = []; for await (const piece of req) pieces.push(piece);
  assert.equal(JSON.parse(Buffer.concat(pieces).toString()).model, 'fixture');
  upstreamRequests++;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end('data: {"choices":[{"delta":{"content":"ROUTE_FIXTURE_OK"},"finish_reason":null}]}\n\n'
    + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});
async function launch(overrides = {}, ready = true) {
  const reserve = http.createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const child = spawn(process.execPath, ['src/server.js'], { cwd: temporary, windowsHide: true,
    env: { ...env, PORT: String(port), ...overrides }, stdio: ['ignore', 'ignore', 'pipe'] });
  children.push(child);
  let stderr = ''; child.stderr.on('data', (piece) => { stderr += piece; });
  if (!ready) {
    const [code] = await once(child, 'exit');
    assert.equal(code, 1); assert.match(stderr, /未知 ADAPTER=/);
    return;
  }
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) assert.fail(stderr);
    try { if ((await fetch(base + '/health', { signal: AbortSignal.timeout(200) })).ok) return base; } catch {}
    await delay(30);
  }
  assert.fail(stderr || 'Fixture gateway did not start');
}
const post = (base, body) => fetch(base + '/v1/chat/completions', { method: 'POST',
  headers: { 'content-type': 'application/json', ...apiHeaders }, body: JSON.stringify({ messages: [{ role: 'user', content: 'fixture' }], ...body }),
  signal: AbortSignal.timeout(3000) });
try {
  await cp(join(source, 'src'), join(temporary, 'src'), { recursive: true });
  await mkdir(join(temporary, 'config'), { recursive: true });
  await mkdir(join(temporary, 'profile', 'Roaming'), { recursive: true });
  await mkdir(join(temporary, 'profile', 'Local'), { recursive: true });
  await writeFile(join(temporary, 'package.json'), '{"type":"module"}');
  await writeFile(join(temporary, 'config', 'models.json'), '{"models":[{"id":"fixture"}]}');
  const empty = await launch();
  const health = await (await fetch(empty + '/health')).json();
  assert.equal(health.apiKeyRequired, true);
  assert.equal(health.canManageApiKeys, true);
  assert.equal((await fetch(empty + '/v1/status')).status, 401);
  assert.equal((await fetch(empty + '/v1/models', { headers: { authorization: 'Bearer arbitrary' } })).status, 401);
  assert.equal((await post(empty, { model: 'fixture' })).status, 401);
  const adminPath = empty + '/admin/api-keys';
  const createKey = (origin) => fetch(adminPath, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(origin && { origin }) }, body: JSON.stringify({ name: 'Harness fixture' }) });
  assert.equal((await createKey()).status, 403);
  assert.equal((await createKey('http://unrelated.invalid')).status, 403);
  const created = await createKey(empty);
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const { key, entry } = await created.json();
  apiHeaders = { authorization: `Bearer ${key}` };
  const listed = await (await fetch(adminPath)).json();
  assert.deepEqual(listed.keys, [entry]);
  assert.ok(!JSON.stringify(listed).includes(key));
  assert.ok(!(await readFile(join(temporary, 'config', 'api-keys.json'), 'utf8')).includes(key));
  const emptyStatus = await (await fetch(empty + '/v1/status', { headers: apiHeaders })).json();
  assert.equal(emptyStatus.defaultProvider, 'workbuddy');
  assert.deepEqual(emptyStatus.providers, []);
  assert.equal(emptyStatus.clients.length, 5);
  assert.equal(emptyStatus.clients.find(({ name }) => name === 'doubao').state, 'disabled');
  const windows = process.platform === 'win32';
  assert.deepEqual(emptyStatus.desktopSetup, { canPickFolder: windows, restartRequired: false });
  const pick = (body, headers = {}) => fetch(empty + '/v1/desktop-folder', { method: 'POST',
    headers: { 'content-type': 'application/json', origin: empty, ...apiHeaders, ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
  assert.equal((await pick({ provider: 'qoder' }, { origin: 'http://unrelated.invalid' })).status, 403);
  assert.equal((await pick({ provider: 'qoder' }, { host: 'unrelated.invalid', origin: 'http://unrelated.invalid' })).status, 403);
  assert.equal((await pick({ provider: 'qoder', directory: 'C:\\arbitrary' })).status, windows ? 400 : 403);
  assert.equal((await pick({ provider: 'trae' })).status, windows ? 400 : 403);
  assert.equal((await pick({ provider: 'constructor' })).status, windows ? 400 : 403);
  assert.equal((await pick({ provider: 'doubao' })).status, windows ? 409 : 403);
  assert.deepEqual((await (await fetch(empty + '/v1/models', { headers: apiHeaders })).json()).data, []);
  assert.equal((await post(empty, {})).status, 503);
  assert.equal((await post(empty, { model: 'fixture' })).status, 400);
  assert.equal((await post(empty, { model: 'mock::fixture' })).status, 404);
  assert.equal((await post(empty, { model: 'constructor::fixture' })).status, 404);
  for (const adapter of ['mock', 'not-a-provider', 'constructor']) await launch({ ADAPTER: adapter }, false);

  // Two model providers can be listed while their account features still need setup.
  const worker = join(temporary, 'qoder-worker.mjs');
  await writeFile(worker, '// This fixture is only checked for presence.');
  const traeInstall = join(env.LOCALAPPDATA, 'Programs', 'Trae CN');
  await mkdir(traeInstall, { recursive: true });
  await writeFile(join(traeInstall, 'Trae CN.exe'), 'Fixture path only');
  const dataDir = join(temporary, 'minimax');
  const authHome = join(dataDir, 'auth');
  const authDir = join(authHome, 'prod', 'cn', 'mcode-public');
  const account = createHash('sha256').update(`${authHome}\0mcode-public`).digest('base64url');
  const authKey = `com.minimax.mcode.oauth.prod.cn\0${account}`;
  await mkdir(authDir, { recursive: true });
  await writeFile(join(authDir, 'auth.json'), JSON.stringify({ schemaVersion: 1, records: {
    [authKey]: { schemaVersion: 1, clientId: 'mcode-public', tokenType: 'Bearer', audience: 'agent-backend',
      scopes: ['agent.default'], expiresAtMs: Date.now() + 60_000, accessToken: 'fixture-auth-not-public' },
  } }));
  // An existing Trae install, unexpired local test token, and old ADAPTER must not re-enable removed routes.
  const token = ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url'), 'fixture'].join('.');
  const two = await launch({ ADAPTER: 'trae', TRAE_TOKEN: token, QODER_EXE: process.execPath, QODER_WORKER: worker, MINIMAX_CODE_ENABLED: '1',
    MINIMAX_CODE_REGION: 'cn', MINIMAX_CODE_DATA_DIR: dataDir,
    MINIMAX_CODE_INSTALL_DIR: join(temporary, 'missing-minimax-install') });
  const twoStatus = await (await fetch(two + '/v1/status', { headers: apiHeaders })).json();
  assert.equal(twoStatus.defaultProvider, 'workbuddy');
  assert.equal(Object.hasOwn(twoStatus, 'hasToken'), false);
  assert.equal(Object.hasOwn(twoStatus, 'traeAuthorizationExpired'), false);
  assert.deepEqual(twoStatus.providers.map(({ name }) => name), ['qoder', 'minimax-code']);
  const clients = Object.fromEntries(twoStatus.clients.map((client) => [client.name, client]));
  assert.equal(clients.qoder.state, 'setup_required');
  assert.match(clients.qoder.message, /桌面授权自动读取已关闭/);
  assert.equal(clients.trae, undefined);
  for (const model of ['trae::deepseek-V3', 'solo::deepseek-v4.1-flash__max']) {
    assert.equal((await post(two, { model })).status, 404);
  }
  const tokenResponse = await fetch(two + '/v1/token', { method: 'POST', headers: {
    origin: two, ...apiHeaders, 'content-type': 'application/json',
  }, body: JSON.stringify({ token }) });
  assert.equal(tokenResponse.status, 404);
  for (const provider of ['trae', 'solo']) {
    for (const endpoint of ['quota', 'checkin']) {
      const result = await (await fetch(two + '/v1/' + endpoint + '?provider=' + provider, { headers: apiHeaders })).json();
      assert.deepEqual(result.providers, {});
    }
    const checkin = await fetch(two + '/v1/checkin', { method: 'POST', headers: { ...apiHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ provider }) });
    assert.equal(checkin.status, 404);
  }
  assert.equal(clients['minimax-code'].state, 'setup_required');
  assert.match(clients['minimax-code'].message, /客户端版本/);
  assert.ok(!JSON.stringify(twoStatus.clients).includes('fixture-auth-not-public'));
  assert.ok(!JSON.stringify(twoStatus.clients).includes(temporary));
  const activeModels = (await (await fetch(two + '/v1/models', { headers: apiHeaders })).json()).data;
  assert.deepEqual([...new Set(activeModels.map(({ id }) => id.split('::')[0]))], ['qoder', 'minimax-code']);
  for (const [model, context] of [['MiniMax-M3.1-Flash', 512000], ['MiniMax-M3', 512000], ['MiniMax-M4', 400000]]) {
    const entry = activeModels.find(({ id }) => id === `minimax-code::${model}`);
    assert.equal(entry?.context_window, context, `Incorrect MiniMax Code listing for ${model}`);
  }

  const workbuddyDir = join(temporary, 'workbuddy');
  const archive = join(workbuddyDir, 'resources', 'app.asar');
  const product = join(workbuddyDir, 'product.json');
  const retiredDeepSeek = ['deepseek-v3', 'deepseek-v3-2-volc', 'deepseek-v3.1', 'deepseek-r1', 'deepseek-r1-0528-lkeap'];
  const ids = ['default', 'auto', 'glm-fixture', ...retiredDeepSeek, 'deepseek-v4.1-flash', 'minimax-m4'];
  await mkdir(dirname(archive), { recursive: true });
  await writeFile(archive, 'Fixture path only');
  await writeFile(product, JSON.stringify({ models: ids.map(id => ({ id, maxInputTokens: 96000, maxOutputTokens: 8192 })) }));
  const workbuddy = await launch({ ADAPTER: 'solo', WORKBUDDY_ENABLED: '1', WORKBUDDY_INSTALL_DIR: workbuddyDir,
    WORKBUDDY_EXE: process.execPath, WORKBUDDY_CLI_PATH: worker, WORKBUDDY_AUTH_FILE: archive, WORKBUDDY_PRODUCT_CONFIG: product });
  assert.equal((await (await fetch(workbuddy + '/v1/status', { headers: apiHeaders })).json()).defaultProvider, 'workbuddy');
  const workbuddyModels = (await (await fetch(workbuddy + '/v1/models', { headers: apiHeaders })).json()).data;
  assert.deepEqual(workbuddyModels.map(({ id }) => id), ['workbuddy::deepseek-v4.1-flash', 'workbuddy::minimax-m4']);
  for (const model of ['workbuddy::default', 'workbuddy::glm-fixture', 'auto', 'deepseek-unlisted', ...retiredDeepSeek.map(id => `workbuddy::${id}`)]) {
    assert.equal((await post(workbuddy, { model })).status, 404, `WorkBuddy should reject ${model}`);
  }

  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const upstreamEnv = { UPSTREAM_BASE: `http://127.0.0.1:${upstream.address().port}/v1`, UPSTREAM_KEY: 'fixture-only' };
  const alternate = await launch(upstreamEnv);
  const alternateStatus = await (await fetch(alternate + '/v1/status', { headers: apiHeaders })).json();
  assert.equal(alternateStatus.defaultProvider, 'workbuddy');
  assert.deepEqual(alternateStatus.providers.map(({ name }) => name), ['openai']);
  const prefixed = await (await post(alternate, { model: 'openai::fixture' })).json();
  assert.equal(prefixed.choices[0].message.content, 'ROUTE_FIXTURE_OK');
  assert.equal((await post(alternate, { model: 'fixture' })).status, 400);

  const configured = await launch({ ...upstreamEnv, ADAPTER: 'openai' });
  const bare = await (await post(configured, { model: 'fixture' })).json();
  assert.equal(bare.choices[0].message.content, 'ROUTE_FIXTURE_OK');
  assert.equal((await post(configured, { model: 'mock::fixture' })).status, 404);
  assert.equal(upstreamRequests, 2);
  const revoke = await fetch(adminPath + '/' + entry.id, { method: 'DELETE', headers: { origin: empty } });
  assert.equal(revoke.status, 200);
  assert.equal((await fetch(configured + '/v1/models', { headers: apiHeaders })).status, 401);
  console.log('PASS provider routing and desktop setup status with only two active providers');
} finally {
  for (const child of children) if (child.exitCode === null) {
    const exited = once(child, 'exit'); child.kill(); await Promise.race([exited, delay(2000)]);
  }
  if (upstream.listening) { upstream.closeAllConnections(); await new Promise((resolve) => upstream.close(resolve)); }
  const target = resolve(temporary);
  assert.equal(dirname(target), resolve(tmpdir())); assert.ok(basename(target).startsWith('provider-routing-'));
  await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
