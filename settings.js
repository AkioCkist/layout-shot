// Shared by the service worker, the popup and facebook.js.

const DEFAULT_SETTINGS = {
  output: 'clipboard', // 'clipboard' | 'file' | 'both'
  format: 'png', // file format: 'png' | 'jpeg' | 'webp'
  quality: 92, // percent, for jpeg and webp
  folder: 'Screenshots', // inside the browser's download folder; '' = the folder itself
  askWhere: false,
  dim: 45, // percent
  showHint: true,
  hideFacebookPanel: true,
  pageFolder: 'Pages', // like folder, for saved pages
  pageAskWhere: false,
};

function loadSettings() {
  return chrome.storage.local.get(DEFAULT_SETTINGS);
}

// Chrome only lets extensions save below the download folder. Returns the cleaned
// relative path, or null when the text points somewhere else.
function cleanFolder(text) {
  if (/^\s*([a-z]:|[\\/~])/i.test(text)) return null;
  const parts = text.split(/[\\/]+/).map((part) => part.replace(/[<>:"|?*\x00-\x1f]/g, '').trim());
  if (parts.includes('..')) return null;
  return parts.map((part) => part.replace(/^\.+|\.+$/g, '')).filter(Boolean).join('/');
}
