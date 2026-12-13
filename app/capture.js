// MV3: capture only after an explicit toolbar click or browser command.
// The snapshot lives in this worker's RAM until the matching workspace claims it.
const pending = new Map();
const busy = new Set();
const activation = new Map();
const navigation = new Map();
chrome.tabs.onActivated.addListener(({windowId}) => activation.set(windowId, (activation.get(windowId) || 0) + 1));
chrome.windows.onRemoved.addListener(id => activation.delete(id));
chrome.tabs.onUpdated.addListener((id, change) => {
  if ((change.status === 'loading' || change.url) && navigation.has(id)) {
    navigation.set(id, navigation.get(id) + 1);
  }
});
chrome.tabs.onRemoved.addListener(id => {
  pending.delete(id);
  navigation.delete(id);
});

async function openError(windowId, code) {
  try { await chrome.tabs.create({windowId, url: chrome.runtime.getURL(`index.html?capture=${code}`)}); }
  catch { /* The source window may already have been closed. */ }
}

// Runs only in the top frame's isolated world, after an activeTab gesture.
// The webpage receives no captured pixels, no messages and no network access from us.
function chooseViewport() {
  return new Promise(resolve => {
    const vv = window.visualViewport;
    const geometry = () => [innerWidth, innerHeight, scrollX, scrollY, devicePixelRatio,
      vv?.width, vv?.height, vv?.offsetLeft, vv?.offsetTop, vv?.scale];
    const before = geometry();
    const savedFocus = document.activeElement;
    const host = document.createElement('div');
    const shadow = host.attachShadow({mode: 'closed'});
    const style = new CSSStyleSheet();
    style.replaceSync(`:host{all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;display:block!important;pointer-events:auto!important;isolation:isolate!important}
      .surface{position:absolute;inset:0;background:#001f3059;cursor:crosshair;touch-action:none;user-select:none}
      .bar{position:absolute;top:14px;left:50%;transform:translateX(-50%);display:flex;align-items:center;justify-content:center;gap:8px;max-width:94%;box-sizing:border-box;flex-wrap:wrap;background:#102b25;color:#fff;padding:9px 12px;border-radius:9px;font:14px system-ui,sans-serif;box-shadow:0 1px 8px #0008;cursor:default}
      button{border:1px solid #7ab8aa;border-radius:6px;padding:6px 10px;background:#effcf8;color:#102b25;font:inherit;cursor:pointer;white-space:nowrap}
      button:focus-visible{outline:3px solid #86ebd3;outline-offset:2px}
      .rect{position:absolute;pointer-events:none;box-sizing:border-box;border:2px solid #79ffe1;background:#95ffe622;box-shadow:0 0 0 1px #064b3e}
      [hidden]{display:none!important}`);
    shadow.adoptedStyleSheets=[style];
    const surface = document.createElement('div');
    surface.className = 'surface';
    const rect = document.createElement('div'); rect.className = 'rect'; rect.hidden = true;
    const bar = document.createElement('div'); bar.className = 'bar'; bar.setAttribute('role', 'dialog');
    bar.setAttribute('aria-label', '内网 OCR 截图');
    const instruction = document.createElement('span'); instruction.textContent = '拖动框选网页区域';
    const full = document.createElement('button'); full.textContent = '截取整个可见页';
    const cancel = document.createElement('button'); cancel.textContent = '取消（Esc）';
    bar.append(instruction, full, cancel); surface.append(rect, bar); shadow.append(surface);
    let drag = null, done = false, timer;
    function finish(box) {
      if (done) return; done = true;
      if (!host.isConnected) box=null;
      clearTimeout(timer);
      window.removeEventListener('scroll', abort, true);
      window.removeEventListener('resize', abort, true);
      window.removeEventListener('pagehide', abort, true);
      window.removeEventListener('blur', abort, true);
      document.removeEventListener('visibilitychange', onVisibility, true);
      vv?.removeEventListener('resize', abort);
      vv?.removeEventListener('scroll', abort);
      host.remove();
      try { savedFocus?.focus({preventScroll:true}); } catch {}
      if (!box) { resolve(null); return; }
      // Allow the overlay removal and any focus styling to composite before capture.
      const fallback = setTimeout(() => resolve(null), 700);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        clearTimeout(fallback);
        resolve(before.every((x,i)=>x===geometry()[i]) ? {box, geometry:before} : null);
      }));
    }
    const abort = () => finish(null);
    const onVisibility = () => { if (document.hidden) abort(); };
    const point = e => ({x:Math.max(0, Math.min(before[0],e.clientX)), y:Math.max(0,Math.min(before[1],e.clientY))});
    const bounds = (a,b) => ({x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),w:Math.abs(a.x-b.x),h:Math.abs(a.y-b.y)});
    const show = box => {
      Object.assign(rect.style,{left:`${box.x}px`,top:`${box.y}px`,width:`${box.w}px`,height:`${box.h}px`});
      rect.hidden=false;
    };
    surface.addEventListener('pointerdown',e=>{
      if(!e.isTrusted||e.target!==surface||e.button!==0||drag)return;
      e.preventDefault();e.stopPropagation();drag={id:e.pointerId,start:point(e)};
      surface.setPointerCapture(e.pointerId);
    });
    surface.addEventListener('pointermove',e=>{if(e.isTrusted&&drag?.id===e.pointerId)show(bounds(drag.start,point(e)));});
    surface.addEventListener('pointerup',e=>{
      if(!e.isTrusted||drag?.id!==e.pointerId)return;
      e.preventDefault();e.stopPropagation();const box=bounds(drag.start,point(e));drag=null;
      if(box.w>=6&&box.h>=6) finish(box);
      else {rect.hidden=true;instruction.textContent='选区太小，请重新框选';}
    });
    surface.addEventListener('pointercancel',abort);
    surface.addEventListener('wheel', e=>{e.preventDefault();e.stopPropagation();},{passive:false});
    shadow.addEventListener('keydown',e=>{
      e.stopPropagation();
      if(e.key==='Escape'){e.preventDefault();abort();}
      else if(e.key==='Tab'){e.preventDefault();(shadow.activeElement===full?cancel:full).focus();}
    });
    full.onclick=e=>{if(e.isTrusted)finish({full:true});};cancel.onclick=abort;
    window.addEventListener('scroll',abort,true);window.addEventListener('resize',abort,true);
    window.addEventListener('pagehide',abort,true);window.addEventListener('blur',abort,true);
    document.addEventListener('visibilitychange',onVisibility,true);
    vv?.addEventListener('resize',abort);vv?.addEventListener('scroll',abort);
    timer=setTimeout(abort,45000);
    document.documentElement.append(host);
    const b=host.getBoundingClientRect();
    if(Math.abs(b.left)>1||Math.abs(b.top)>1||Math.abs(b.width-document.documentElement.clientWidth)>1||Math.abs(b.height-document.documentElement.clientHeight)>1||(vv&&vv.scale!==1)){abort();return;}
    full.focus({preventScroll:true});
  });
}
function viewportGeometry(){
  const v=window.visualViewport;
  return [innerWidth, innerHeight, scrollX, scrollY, devicePixelRatio,v?.width,v?.height,v?.offsetLeft,v?.offsetTop,v?.scale];
}

async function captureFromTab(tab) {
  // Act only on the tab supplied by the explicit browser gesture. Never guess a different tab.
  if (!Number.isInteger(tab?.id) || !Number.isInteger(tab.windowId)) return;
  const {id, windowId, url} = tab;
  if (busy.has(windowId)) return;
  busy.add(windowId);
  if (!url || !/^https?:\/\//i.test(url) || tab.pendingUrl) {
    try { await openError(windowId, 'restricted'); } finally { busy.delete(windowId); }
    return;
  }
  const generation = activation.get(windowId) || 0;
  navigation.set(id, 0);
  try {
    const stillSource = async () => {
      const [active] = await chrome.tabs.query({windowId, active: true});
      return active?.id === id && active.url === url && !active.pendingUrl &&
        (activation.get(windowId) || 0) === generation && navigation.get(id) === 0;
    };
    if (!await stillSource()) { await openError(windowId, 'changed'); return; }
    const inject = func => chrome.scripting.executeScript({target:{tabId:id},func}).then(rows=>rows[0]?.result);
    let picked;
    try { picked=await inject(chooseViewport); }
    catch { if(await stillSource())await openError(windowId,'restricted');return; }
    if (!picked || !await stillSource()) return;
    const stillGeometry=()=>picked.geometry.every((x,i)=>x===lastGeometry[i]);
    let lastGeometry=await inject(viewportGeometry);
    if(!stillGeometry()||!await stillSource())return;
    const png = await chrome.tabs.captureVisibleTab(windowId, {format: 'png'});
    lastGeometry=await inject(viewportGeometry);
    if(!stillGeometry())return;
    if (!await stillSource()) { await openError(windowId, 'changed'); return; }
    // Create the destination before loading its page, to avoid a handshake race.
    const destination = await chrome.tabs.create({windowId, active: false, url: 'about:blank'});
    const token = crypto.randomUUID();
    pending.set(destination.id, {token, png, box:picked.box, geometry:picked.geometry, expires: Date.now() + 15000});
    setTimeout(() => pending.delete(destination.id), 15000);
    try {
      await chrome.tabs.update(destination.id, {url: chrome.runtime.getURL(`index.html?capture=ready#${token}`), active: true});
    } catch (error) {
      pending.delete(destination.id);
      try { await chrome.tabs.remove(destination.id); } catch { /* Already closed. */ }
      throw error;
    }
  } catch {
    await openError(windowId, 'failed');
  } finally {
    busy.delete(windowId);
    navigation.delete(id);
  }
}

chrome.action.onClicked.addListener(captureFromTab);
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'capture-and-crop') return captureFromTab(tab);
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'claim-capture' || sender.id !== chrome.runtime.id ||
      sender.frameId !== 0 || !sender.url?.startsWith(chrome.runtime.getURL('index.html?capture=ready'))) return;
  const tabId = sender.tab?.id;
  const data = pending.get(tabId);
  if (!data || data.token !== message.token) { respond({ok: false}); return; }
  pending.delete(tabId);
  respond(data.expires > Date.now() ? {ok:true,png:data.png,box:data.box,geometry:data.geometry} : {ok: false});
});
