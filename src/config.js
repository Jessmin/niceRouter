import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { desktopInstall } from './desktop-installs.js';
import { configuredQoderToken, discoverQoderDesktopSessions, QODER_OPENAPI_ORIGINS } from './qoder-desktop-session.js';
import { fillTraeDesktopHeaders, TRAE_CHAT_BASE, TRAE_PAY_BASE } from './trae-desktop-metadata.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL_PROGRAMS = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs');
const QODER_CN_DESKTOP = desktopInstall('qoder');
const QODER_INTL_DESKTOP = desktopInstall('qoder-intl');
const QODER_CN_INSTALL = QODER_CN_DESKTOP?.installDir || join(LOCAL_PROGRAMS, 'Qoder CN');
const QODER_INTL_INSTALL = QODER_INTL_DESKTOP?.installDir || join(LOCAL_PROGRAMS, 'Qoder');
const QODER_CN_UMID = process.env.QODER_UMID || join(homedir(), '.qoder-cn', 'umid-cache.json');

function readJson(relPath) {
  return JSON.parse(readFileSync(join(ROOT, relPath), 'utf8'));
}

function tryReadJson(relPath) {
  try {
    return readJson(relPath);
  } catch {
    return null;
  }
}

/** 读 Qoder 的 umid 机器指纹缓存（绝对路径，不相对 ROOT） */
function readUmid(file) {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    return j.info || null;
  } catch {
    return null;
  }
}

const requestedAdapter = process.env.ADAPTER || 'workbuddy';

// Only standalone legacy adapter tools need these settings.
let legacyTrae;
function loadLegacyTrae() {
  const session = tryReadJson('config/trae-session.json') || {};
  const base = process.env.TRAE_BASE || session.base || TRAE_CHAT_BASE;
  const payBase = process.env.TRAE_PAY_BASE || TRAE_PAY_BASE;
  const headers = Object.fromEntries([
    ...Object.entries(session.headers || {}),
    ...Object.entries(JSON.parse(process.env.TRAE_HEADERS || '{}')),
  ].map(([key, value]) => [key.toLowerCase(), value]));
  const stripScheme = (value) => typeof value === 'string' ? value.trim().replace(/^(?:Cloud-IDE-JWT|Bearer)\s+/i, '') : '';
  const token = stripScheme(process.env.TRAE_TOKEN);
  if (token) {
    headers.authorization = `Cloud-IDE-JWT ${token}`;
    headers['x-ide-token'] = token;
  }
  const device = String(process.env.TRAE_DEVICE_ID || '').trim();
  if (device) headers['x-device-id'] = device;
  fillTraeDesktopHeaders(headers, { base, payBase });
  return {
    base, payBase, headers,
    token: token || stripScheme(headers.authorization),
    deviceId: String(headers['x-device-id'] || session.deviceId || '').trim(),
    chatPath: process.env.TRAE_CHAT_PATH || session.chatPath || '/api/ide/v1/chat',
    modelListPath: session.modelListPath || '/api/ide/v1/model_list?type=chat',
    intent: process.env.TRAE_INTENT || session.intent || 'general_qa_intent',
    payloadTemplate: readFileSync(join(ROOT, 'config/trae-payload.json'), 'utf8'),
    timeoutMs: Number(process.env.TRAE_TIMEOUT_MS || 180000),
    capture: process.env.TRAE_CAPTURE === '1',
  };
}

export const config = {
  port: Number(process.env.PORT || 8787),
  // 默认监听所有 IPv4 接口，服务端只接受本机和内网来源。
  host: process.env.HOST || '0.0.0.0',
  // 已部署的旧 GATEWAY_KEY 可继续作为显式 API 密钥。
  gatewayKey: process.env.GATEWAY_KEY || '',

  // Migrate existing installations that explicitly selected a retired provider.
  adapter: ['trae', 'solo'].includes(requestedAdapter) ? 'workbuddy' : requestedAdapter,

  // ADAPTER=openai 时用：换厂商只要改 base 和 key
  upstream: {
    baseUrl: process.env.UPSTREAM_BASE || '',
    apiKey: process.env.UPSTREAM_KEY || '',
    headers: JSON.parse(process.env.UPSTREAM_HEADERS || '{}'),
  },

  get trae() { return legacyTrae ??= loadLegacyTrae(); },
  set trae(value) { legacyTrae = value; },

  // solo_agent 通道：/api/agent/v3/llm_utils_chat（明文可用，能调 110 个真实模型）
  // 代价是排队，免费档实测要等 2~3 分钟，所以超时给到 10 分钟
  solo: {
    chatPath: process.env.SOLO_CHAT_PATH || '/api/agent/v3/llm_utils_chat',
    // 服务端注册的路由键，写错会返回 2001 no function config found
    function: process.env.SOLO_FUNCTION || 'solo_agent',
    timeoutMs: Number(process.env.SOLO_TIMEOUT_MS || 600000),
  },
  get soloModels() { return tryReadJson('config/models.solo.json')?.models || []; },

  // Qoder CN —— 复用官方 CLI（签名在 WASM 里，直连必 403，详见 config/intel-qoder-cn.md）
  qoder: {
    provider: 'qoder',
    cliName: 'qoderclicn',
    // 积分 / 权益 / 活动接口全在 openapi 域名，且都是明文 Bearer（不需要签名）
    openapiBase: process.env.QODER_OPENAPI || QODER_OPENAPI_ORIGINS.qoder,
    // 关键：/sash/api/v1/me/campaigns 不带这个头会返回空列表（实测二进制搜索得出）
    clientType: Number(process.env.QODER_CLIENT_TYPE || 10),
    clientVersion: process.env.QODER_CLIENT_VERSION || '0.4.8',
    // 机器指纹：CLI 从 umid 缓存里取，缺了活动接口会返回 showCampaign:false
    machineFile: QODER_CN_UMID,
    // Electron 主程序当 node 用
    exePath: process.env.QODER_EXE || QODER_CN_DESKTOP?.exePath || join(QODER_CN_INSTALL, 'Qoder CN.exe'),
    // 这个 .obf.mjs 本身就是完整 CLI（qoderclicn）
    workerPath:
      process.env.QODER_WORKER ||
      QODER_CN_DESKTOP?.workerPath ||
      join(QODER_CN_INSTALL, 'resources', 'app.asar.unpacked', 'node_modules', '@qoder-ai', 'qoder-cn-agent-sdk', 'dist', '_worker', 'qoder-worker-runtime.obf.mjs'),
    cwd: process.env.QODER_CWD || ROOT,
    // 冷启动约 1.5~2s，正常回答 2~10s，给足余量
    timeoutMs: Number(process.env.QODER_TIMEOUT_MS || 300000),
    maxConcurrency: Number(process.env.QODER_MAX_CONCURRENCY || 4),
    // 手工令牌和未过期的配置优先。服务启动时用当前用户的桌面会话补齐空值。
    token: configuredQoderToken(process.env.QODER_TOKEN, tryReadJson('config/qoder-session.json')),
    // 机器指纹（umid 缓存），活动/权益接口按它判定"这台机器能领什么"
    machine: readUmid(QODER_CN_UMID) || {},
  },
  qoderModels: (tryReadJson('config/models.qoder.json') || {}).models || [],

  // International Qoder has its own CLI, account, machine cache and model catalogue.
  qoderIntl: {
    provider: 'qoder-intl',
    cliName: 'qodercli',
    sdkHostToken: true,
    openapiBase: process.env.QODER_INTL_OPENAPI || QODER_OPENAPI_ORIGINS['qoder-intl'],
    clientType: Number(process.env.QODER_INTL_CLIENT_TYPE || 10),
    clientVersion: process.env.QODER_INTL_CLIENT_VERSION || '0.4.8',
    machineFile: process.env.QODER_INTL_UMID || join(homedir(), '.qoder', 'umid-cache.json'),
    // The international desktop executable is a GUI launcher; Node runs its worker directly.
    exePath: process.env.QODER_INTL_EXE || process.execPath,
    workerPath: process.env.QODER_INTL_WORKER || QODER_INTL_DESKTOP?.workerPath
      || join(QODER_INTL_INSTALL, 'resources', 'app.asar.unpacked', 'node_modules', '@qoder-ai', 'qoder-agent-sdk', 'dist', '_worker', 'qoder-worker-runtime.obf.mjs'),
    configDir: process.env.QODER_INTL_CONFIG_DIR || join(homedir(), '.qoder'),
    cwd: process.env.QODER_INTL_CWD || ROOT,
    timeoutMs: Number(process.env.QODER_INTL_TIMEOUT_MS || 300000),
    maxConcurrency: Number(process.env.QODER_INTL_MAX_CONCURRENCY || 4),
    token: configuredQoderToken(process.env.QODER_INTL_TOKEN, tryReadJson('config/qoder-intl-session.json')),
    machine: readUmid(process.env.QODER_INTL_UMID || join(homedir(), '.qoder', 'umid-cache.json')) || {},
  },
  qoderIntlModels: (tryReadJson('config/models.qoder-intl.json') || {}).models || [],

  // 换厂商时模型 ID 不一样，用 MODELS_FILE 指向另一份清单即可
  models: readJson(process.env.MODELS_FILE || 'config/models.json').models,
  rootDir: ROOT,
};

export function hydrateQoderDesktopSessions() {
  discoverQoderDesktopSessions(config);
}
