const form = document.getElementById('settings');
const captureError = document.getElementById('capture-error');
const savePageButton = document.getElementById('save-page');
const pageStatus = document.getElementById('page-status');
const pageError = document.getElementById('page-error');
const tools = document.querySelectorAll('.tool');
const toolButtons = document.querySelectorAll('nav [data-tool]');

// Reopens on the tool used last. localStorage is synchronous, so the menu does not flicker.
showTool(localStorage.getItem('tool'));
for (const button of toolButtons) {
  button.addEventListener('click', () => {
    showTool(button.dataset.tool);
    localStorage.setItem('tool', button.dataset.tool);
  });
}
document.getElementById('version').textContent = chrome.runtime.getManifest().version;

init();

function showTool(id) {
  const current = document.querySelector(`.tool[id="${id}"]`) ?? tools[0];
  for (const tool of tools) tool.hidden = tool !== current;
  for (const button of toolButtons) {
    if (button.dataset.tool === current.id) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
  form.scrollTop = 0;
}

async function init() {
  const settings = await loadSettings();
  for (const [name, value] of Object.entries(settings)) {
    const field = form.elements[name];
    if (field.type === 'checkbox') field.checked = value;
    else field.value = value;
  }
  refresh();

  // Set by the service worker when the shortcut or the context menu was used and failed.
  const { captureFailed, pageFailed } = await chrome.storage.session.get(['captureFailed', 'pageFailed']);
  chrome.storage.session.remove(['captureFailed', 'pageFailed']);
  if (captureFailed) showCaptureError();
  if (pageFailed) showPageError(pageFailed);

  const commands = await chrome.commands.getAll();
  const shortcut = commands.find((command) => command.name === 'capture')?.shortcut;
  document.getElementById('shortcut').textContent = shortcut || 'chưa có phím tắt';
}

// Shows only the rows that matter for the current choices, and which tools are on.
function refresh() {
  const { output, format, askWhere, pageAskWhere, quality, dim } = form.elements;
  const visible = {
    clipboard: output.value !== 'file',
    file: output.value !== 'clipboard',
    lossy: output.value !== 'clipboard' && format.value !== 'png',
    'fixed-folder': output.value !== 'clipboard' && !askWhere.checked,
    'fixed-page-folder': !pageAskWhere.checked,
  };
  for (const row of document.querySelectorAll('[data-when]')) row.hidden = !visible[row.dataset.when];
  for (const slider of [quality, dim]) slider.nextElementSibling.value = `${slider.value}%`;
  for (const badge of document.querySelectorAll('[data-state]')) {
    const on = form.elements[badge.dataset.state].checked;
    badge.textContent = on ? 'Bật' : 'Tắt';
    badge.classList.toggle('on', on);
  }
}

form.addEventListener('submit', (event) => event.preventDefault());

form.addEventListener('input', ({ target }) => {
  refresh();
  if (target.type === 'text') {
    // Saved while typing: the popup closes without a change event when it loses focus.
    const folder = cleanFolder(target.value);
    target.closest('.row').querySelector('.bad').hidden = folder !== null;
    if (folder !== null) chrome.storage.local.set({ [target.name]: folder });
    return;
  }
  const value = target.type === 'checkbox' ? target.checked
    : target.type === 'range' ? target.valueAsNumber
      : target.value;
  chrome.storage.local.set({ [target.name]: value });
});

async function capture() {
  const [{ id, windowId }] = await chrome.tabs.query({ active: true, currentWindow: true });
  const reply = await chrome.runtime.sendMessage({ type: 'layout-shot:capture', tab: { id, windowId } });
  if (reply.ok) return window.close();
  showCaptureError();
}

function showCaptureError() {
  showTool('screenshot');
  captureError.textContent =
    'Chrome không cho extension chụp trang này. Hãy thử ở một trang web thường (http, https).';
  captureError.hidden = false;
}

document.getElementById('capture').addEventListener('click', capture);

savePageButton.addEventListener('click', async () => {
  const [{ id }] = await chrome.tabs.query({ active: true, currentWindow: true });
  savePageButton.disabled = true;
  pageError.hidden = true;
  pageStatus.hidden = false;
  pageStatus.textContent = 'Đang lưu… Có thể đóng menu này, file vẫn được lưu.';
  const reply = await chrome.runtime.sendMessage({ type: 'page:save', tab: { id } });
  savePageButton.disabled = false;
  if (!reply.ok) return showPageError(reply.error);
  pageStatus.hidden = !!reply.canceled;
  if (reply.canceled) return;
  const size = (reply.size / 1e6).toLocaleString('vi', { maximumFractionDigits: 1 });
  pageStatus.textContent = `Đã lưu ${reply.name} (${size} MB).` +
    (reply.missing ? ` Có ${reply.missing} phần không lấy được nên sẽ trống.` : '');
});

function showPageError(reason) {
  showTool('page');
  pageStatus.hidden = true;
  pageError.textContent = reason === 'busy'
    ? 'Đang lưu một trang khác. Hãy đợi trang đó xong rồi thử lại.'
    : 'Không lưu được trang này. Chrome chặn extension ở trang chrome:// và Chrome Web Store; ở trang khác, hãy tải lại trang rồi thử lại.';
  pageError.hidden = false;
}

// Chrome opens this popup, instead of sending the "capture" command, when the shortcut is
// bound to "Activate the extension" (as version 1.0.0 did). A key released here that was
// never pressed here was already held down, so the shortcut opened us: capture right away.
const pressedHere = new Set(['Enter', 'NumpadEnter', 'Space']); // these can press the toolbar icon
addEventListener('keydown', (event) => {
  if (!event.repeat) pressedHere.add(event.code);
});
addEventListener('keyup', function onRelease(event) {
  if (pressedHere.has(event.code)) return;
  removeEventListener('keyup', onRelease);
  capture();
});

document.getElementById('change-shortcut').addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});
