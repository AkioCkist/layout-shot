// Part of the service worker: saves the current state of a tab as one HTML file.

let savingPage = false;

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.contextMenus.removeAll(); // also runs after updates
  chrome.contextMenus.create({
    id: 'save-page',
    title: 'Lưu trang này thành một file HTML',
    contexts: ['page', 'frame', 'selection', 'link', 'editable', 'image', 'video', 'audio'],
    documentUrlPatterns: ['http://*/*', 'https://*/*', 'file:///*'],
  });
});

chrome.contextMenus.onClicked.addListener(async ({ menuItemId }, tab) => {
  if (menuItemId !== 'save-page') return;
  try {
    await savePage(tab);
  } catch (error) {
    console.warn('Akio Chrome Extension:', error);
    await explainFailure(tab, { pageFailed: failureReason(error) });
  }
});

function failureReason(error) {
  return error.message === 'busy' ? 'busy' : 'failed';
}

async function savePage({ id: tabId }) {
  if (savingPage) throw new Error('busy');
  savingPage = true;
  const badge = (text) => chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ tabId, color: '#f2b53a' });
  await badge('…');
  try {
    await chrome.offscreen.closeDocument().catch(() => {}); // left over if the last save was cut short
    await chrome.offscreen.createDocument({
      url: 'page-build.html',
      reasons: ['BLOBS', 'DOM_PARSER'],
      justification: 'Joins the page and its files into one HTML file',
    });
    const target = { tabId, allFrames: true };
    await chrome.scripting.executeScript({ target, files: ['page-files.js', 'page-snapshot.js'] });
    const recorded = await chrome.scripting.executeScript({
      target, func: () => globalThis.__akioSnapshot?.().catch(console.error),
    });
    // Holds the images exactly as the page received them, even if the server is gone by now.
    const archive = await chrome.pageCapture.saveAsMHTML({ tabId }).catch(() => null);
    const channel = new BroadcastChannel('akio-page');
    channel.postMessage(archive);

    // One frame at a time: each may need the window to itself to photograph a canvas.
    for (const { frameId, result } of recorded) {
      if (!result) continue;
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] }, func: () => globalThis.__akioSend().catch(console.error),
      }).catch(() => {}); // the frame is gone
    }

    const page = await chrome.runtime.sendMessage({ type: 'page:build', tabId });
    channel.close();
    if (page.error) throw new Error(page.error);

    const { pageFolder, pageAskWhere } = await loadSettings();
    const { name } = await finishDownload(
      await startDownload(page.url, pageName(page.title), pageFolder, pageAskWhere),
    );
    await badge('✓');
    setTimeout(badge, 2500, '');
    return { name, size: page.size, missing: page.missing };
  } catch (error) {
    await badge('');
    if (/cancel/i.test(error.message)) return { canceled: true }; // in the "Save as" dialog
    throw error;
  } finally {
    savingPage = false;
    chrome.offscreen.closeDocument().catch(() => {});
  }

  function pageName(title) {
    const clean = title.replace(/[<>:"/\\|?*~\p{C}]/gu, ' ').replace(/\s+/g, ' ').slice(0, 80);
    return `${clean.replace(/^[\s.]+|[\s.]+$/g, '') || 'page'}_${timestamp()}.html`;
  }
}

// Requests from page-snapshot.js and page-build.js while a page is being saved.
const pageHandlers = {
  'page:shoot': async (_message, { tab }) => {
    const shoot = async () => {
      if (!(await chrome.tabs.get(tab.id)).active) return null;
      return chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    };
    // Chrome allows two captures per second.
    return shoot().catch(async () => {
      await new Promise((later) => setTimeout(later, 1000));
      return shoot();
    });
  },
  'page:fetch': ({ url, tabId, frameId }) => (
    chrome.tabs.sendMessage(tabId, { type: 'page:fetch', url }, { frameId })
  ),
};

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const handler = pageHandlers[message.type];
  if (!handler) return;
  handler(message, sender).then(respond, () => respond(null));
  return true;
});
