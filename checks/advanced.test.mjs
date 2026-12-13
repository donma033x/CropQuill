// Node unit tests for app/advanced.js — no browser needed.
// Run: node checks/advanced.test.mjs
import {
  DISCLOSURE_VERSION, canonicalizeEndpoint, loadSettings, saveSettings,
  clearSettings, loadDisclosure, saveDisclosure, clearDisclosure,
  disclosureSuppressed,
} from '../app/advanced.js';

let failures = 0;
function check(name, condition, detail = '') {
  console.log(`[${condition ? 'PASS' : 'FAIL'}] ${name}${condition || !detail ? '' : ' — ' + detail}`);
  if (!condition) failures++;
}
function memStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
  };
}

// --- canonicalization ---
let r = canonicalizeEndpoint('https://ocr.intranet.example');
check('bare https origin', r.ok && r.origin === 'https://ocr.intranet.example'
  && r.canonical === 'https://ocr.intranet.example/v1/ocr');
r = canonicalizeEndpoint('OCR.Intranet.Example');
check('bare host gets https + lowercase', r.ok && r.origin === 'https://ocr.intranet.example');
r = canonicalizeEndpoint('https://ocr.intranet.example:443/');
check('default port dropped', r.ok && r.origin === 'https://ocr.intranet.example');
r = canonicalizeEndpoint('https://ocr.intranet.example:8443');
check('non-default port kept', r.ok && r.origin === 'https://ocr.intranet.example:8443'
  && r.canonical === 'https://ocr.intranet.example:8443/v1/ocr');
r = canonicalizeEndpoint('http://10.0.0.5');
check('plain intranet http rejected', !r.ok);
r = canonicalizeEndpoint('http://127.0.0.1:9000');
check('loopback http allowed for testing', r.ok && r.loopback
  && r.canonical === 'http://127.0.0.1:9000/v1/ocr');
r = canonicalizeEndpoint('http://localhost:9000/');
check('localhost http allowed', r.ok && r.loopback);
r = canonicalizeEndpoint('https://user:pass@ocr.intranet.example');
check('credentials in URL rejected', !r.ok);
r = canonicalizeEndpoint('https://ocr.intranet.example/ocr?x=1');
check('path+query rejected', !r.ok);
r = canonicalizeEndpoint('https://ocr.intranet.example/some/path');
check('path rejected (client pins /v1/ocr)', !r.ok);
r = canonicalizeEndpoint('');
check('empty rejected', !r.ok);
r = canonicalizeEndpoint('ftp://ocr.intranet.example');
check('other scheme rejected', !r.ok);

// --- settings round-trip ---
let store = memStorage();
check('no settings initially', loadSettings(store) === null);
saveSettings({endpoint: 'https://ocr.intranet.example:8443', recipient: '信息科 OCR 服务'}, store);
let s = loadSettings(store);
check('settings round-trip', s?.endpoint === 'https://ocr.intranet.example:8443'
  && s?.recipient === '信息科 OCR 服务');
clearSettings(store);
check('settings cleared', loadSettings(store) === null);

// --- disclosure scoping ---
store = memStorage();
const canonical = 'https://ocr.intranet.example/v1/ocr';
check('not suppressed before save', !disclosureSuppressed(canonical, '信息科', store));
saveDisclosure({canonical, recipient: '信息科', version: DISCLOSURE_VERSION}, store);
check('suppressed for same destination+recipient+version',
  disclosureSuppressed(canonical, '信息科', store));
check('destination change re-prompts',
  !disclosureSuppressed('https://other.intranet.example/v1/ocr', '信息科', store));
check('recipient change re-prompts', !disclosureSuppressed(canonical, '别的科室', store));
const saved = loadDisclosure(store);
check('suppression stores only canonical/recipient/version',
  saved && Object.keys(saved).sort().join(',') === 'canonical,recipient,version');
clearDisclosure(store);
check('reset re-prompts', !disclosureSuppressed(canonical, '信息科', store));

console.log(failures ? `\n${failures} FAILURES` : '\nall advanced.js tests passed');
process.exit(failures ? 1 : 0);
