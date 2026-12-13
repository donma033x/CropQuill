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

async function captureFromTab(tab) {
  // Act only on the tab supplied by the explicit browser gesture. Never guess a different tab.
  if (!Number.isInteger(tab?.id) || !Number.isInteger(tab.windowId)) return;
  const {id, windowId, url} = tab;
  if (busy.has(windowId)) return;
  if (!url || !/^https?:\/\//i.test(url) || tab.pendingUrl) {
    await openError(windowId, 'restricted');
    return;
  }
  busy.add(windowId);
  const generation = activation.get(windowId) || 0;
  navigation.set(id, 0);
  try {
    const stillSource = async () => {
      const [active] = await chrome.tabs.query({windowId, active: true});
      return active?.id === id && active.url === url && !active.pendingUrl &&
        (activation.get(windowId) || 0) === generation && navigation.get(id) === 0;
    };
    if (!await stillSource()) { await openError(windowId, 'changed'); return; }
    const png = await chrome.tabs.captureVisibleTab(windowId, {format: 'png'});
    if (!await stillSource()) { await openError(windowId, 'changed'); return; }
    // Create the destination before loading its page, to avoid a handshake race.
    const destination = await chrome.tabs.create({windowId, active: false, url: 'about:blank'});
    const token = crypto.randomUUID();
    pending.set(destination.id, {token, png, expires: Date.now() + 15000});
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
  respond(data.expires > Date.now() ? {ok: true, png: data.png} : {ok: false});
});
