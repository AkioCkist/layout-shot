// Runs in an extension-origin iframe that content.js adds on http:// pages, where
// navigator.clipboard does not exist. Only this extension can reach onMessage.
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message.type !== 'layout-shot:copy') return;
  fetch(message.image)
    .then((response) => response.blob())
    .then((png) => navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]))
    .then(() => respond({ ok: true }), (error) => respond({ ok: false, error: String(error) }));
  return true;
});
