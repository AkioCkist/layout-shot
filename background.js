importScripts('settings.js', 'page-save.js');

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'capture') return;
  try {
    await capture(tab);
  } catch (error) {
    console.warn('Akio Chrome Extension:', error);
    await explainFailure(tab, { captureFailed: true });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  const handler = {
    'layout-shot:capture': () => capture(message.tab), // from the popup
    'layout-shot:save': () => save(message), // from content.js
    'page:save': () => savePage(message.tab), // from the popup
  }[message.type];
  if (!handler) return;
  handler().then(
    (result) => respond({ ok: true, ...result }),
    (error) => respond({ ok: false, error: error.message }),
  );
  return true;
});

async function capture(tab) {
  // content.js records the layout and returns "ready", or returns "closed" when an
  // overlay was already open and has now been dismissed.
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ['pixels.js', 'content.js'],
  });
  if (result !== 'ready') return;

  // PNG is lossless and comes back at the screen's physical resolution.
  const image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  const settings = await loadSettings();
  await chrome.tabs.sendMessage(tab.id, { type: 'layout-shot:image', image, settings }, { frameId: 0 });
}

async function save({ image, site, extension }) {
  const { folder, askWhere } = await loadSettings();
  const id = await startDownload(image, `${site || 'page'}_${timestamp()}.${extension}`, folder, askWhere);
  // With a "Save as" dialog the user already sees where the file goes, or cancels.
  return askWhere ? { asked: true } : finishDownload(id);
}

function startDownload(url, name, folder, askWhere) {
  return chrome.downloads.download({
    url,
    filename: folder && !askWhere ? `${folder}/${name}` : name,
    saveAs: askWhere,
    conflictAction: 'uniquify',
  });
}

async function finishDownload(id) {
  const item = await downloadEnd(id);
  if (item?.state !== 'complete') throw new Error(item?.error ?? 'Download removed');
  return { name: item.filename.split(/[\\/]/).pop() };
}

function downloadEnd(id) {
  return new Promise((resolve) => {
    async function check() {
      const [item] = await chrome.downloads.search({ id });
      if (item?.state === 'in_progress') return;
      chrome.downloads.onChanged.removeListener(check);
      resolve(item);
    }
    chrome.downloads.onChanged.addListener(check);
    check();
  });
}

// Local time as 2026-12-28_14-03-22.
function timestamp() {
  const now = new Date();
  const two = (value) => String(value).padStart(2, '0');
  const date = [now.getFullYear(), two(now.getMonth() + 1), two(now.getDate())].join('-');
  return `${date}_${[now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join('-')}`;
}

// Chrome keeps extensions out of chrome:// pages, the Web Store and the PDF viewer, so the
// explanation has to go in the popup. The badge covers the case where it cannot open.
async function explainFailure(tab, reason) {
  await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#d93025' });
  await chrome.action.setBadgeText({ tabId: tab.id, text: '✕' });
  setTimeout(() => chrome.action.setBadgeText({ tabId: tab.id, text: '' }).catch(() => {}), 2000);
  await chrome.storage.session.set(reason);
  await chrome.action.openPopup({ windowId: tab.windowId });
}
