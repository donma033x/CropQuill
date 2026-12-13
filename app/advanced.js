// 高级识别（内网服务）的设置、目的地址规范化和上传提示状态。
// 本模块不触网：所有网络动作都在 ui.js 里由用户操作显式触发。
// 纯函数 + 可注入存储，checks/advanced.test.mjs 在 Node 下直接测试。

// 说明版本：接收方、目的地址或说明文字有实质变化时递增，使旧确认失效。
export const DISCLOSURE_VERSION = '1';
export const API_INFO_PATH = '/v1/info';
export const API_OCR_PATH = '/v1/ocr';

const SETTINGS_KEY = 'intranet-ocr.advanced.settings.v1';
const DISCLOSURE_KEY = 'intranet-ocr.advanced.disclosure.v1';

function defaultStorage() {
  try {
    if (globalThis.localStorage) return globalThis.localStorage;
  } catch { /* blocked storage */ }
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
  };
}

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
    || hostname === '[::1]';
}

// 把用户输入规范化为唯一确定的 HTTPS 目的地址（固定路径 /v1/ocr）。
// 返回 {ok:true, origin, canonical, infoUrl, ocrUrl, loopback} 或 {ok:false, error}。
export function canonicalizeEndpoint(input) {
  const raw = String(input || '').trim();
  if (!raw) return {ok: false, error: '请填写服务地址。'};
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return {ok: false, error: '服务地址无法解析，请填写主机名或完整 HTTPS 地址。'};
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol === 'http:' && !loopback) {
    return {ok: false, error: '只接受 HTTPS 地址（http:// 仅限 127.0.0.1 / localhost 本机测试）。'};
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return {ok: false, error: '只接受 HTTPS 地址。'};
  }
  if (url.username || url.password) {
    return {ok: false, error: '地址里不要带用户名或密码；访问令牌请单独填写。'};
  }
  if (url.search || url.hash) {
    return {ok: false, error: '地址不要带查询串或 # 片段，只填协议、主机和端口。'};
  }
  if (url.pathname && url.pathname !== '/') {
    return {ok: false, error: '地址不要带路径；客户端固定请求 /v1/ocr。'};
  }
  // URL 已小写主机并去掉默认端口；显式去掉默认端口写法（如 :443）。
  const host = url.hostname;
  const port = url.port && !((url.protocol === 'https:' && url.port === '443')
    || (url.protocol === 'http:' && url.port === '80')) ? `:${url.port}` : '';
  const origin = `${url.protocol}//${host}${port}`;
  return {
    ok: true,
    origin,
    loopback,
    canonical: `${origin}${API_OCR_PATH}`,
    infoUrl: `${origin}${API_INFO_PATH}`,
    ocrUrl: `${origin}${API_OCR_PATH}`,
  };
}

export function loadSettings(storage = defaultStorage()) {
  try {
    const raw = storage.getItem(SETTINGS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.endpoint !== 'string') return null;
    return {endpoint: parsed.endpoint, recipient: String(parsed.recipient || '')};
  } catch {
    return null;
  }
}

export function saveSettings(settings, storage = defaultStorage()) {
  storage.setItem(SETTINGS_KEY, JSON.stringify({
    endpoint: String(settings.endpoint || ''),
    recipient: String(settings.recipient || '').slice(0, 80),
  }));
}

export function clearSettings(storage = defaultStorage()) {
  storage.removeItem(SETTINGS_KEY);
}

// 上传提示的「以后不再提示」只保存规范后的确切目的地址（含固定路径）、
// 接收方标识和说明版本；不保存任何图片、文字或登录资料。
export function loadDisclosure(storage = defaultStorage()) {
  try {
    const raw = storage.getItem(DISCLOSURE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.canonical !== 'string') return null;
    return {
      canonical: parsed.canonical,
      recipient: String(parsed.recipient || ''),
      version: String(parsed.version || ''),
    };
  } catch {
    return null;
  }
}

export function saveDisclosure(entry, storage = defaultStorage()) {
  storage.setItem(DISCLOSURE_KEY, JSON.stringify({
    canonical: entry.canonical,
    recipient: String(entry.recipient || '').slice(0, 80),
    version: entry.version,
  }));
}

export function clearDisclosure(storage = defaultStorage()) {
  storage.removeItem(DISCLOSURE_KEY);
}

// 目的地址、接收方或说明版本任一变化都会让旧确认失效，需要重新提示。
export function disclosureSuppressed(canonical, recipient, storage = defaultStorage()) {
  const saved = loadDisclosure(storage);
  return Boolean(saved && saved.canonical === canonical
    && saved.recipient === recipient && saved.version === DISCLOSURE_VERSION);
}
