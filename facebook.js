// Hides the reactions and comments next to an open Facebook photo, and adds a button
// beside the zoom controls that brings them back.
(() => {
  // /photo/?fbid=…, /photo.php?fbid=… and /<page>/photos/…/<id>, but not a profile's photo tab.
  const PHOTO_PATH = /^\/photo(\.php)?\/?$|^\/[^/]+\/photos\/(.+\/)?\d+\/?$/;
  const root = document.documentElement;

  let enabled = false; // the switch in the extension's menu
  let panelOpen = false; // reopened with the button; lasts until the page is reloaded
  let queued = false;
  let moved = null; // the element avoidHeader() has shifted

  const button = document.createElement('button');
  button.id = 'akio-panel-toggle';
  button.type = 'button';
  button.innerHTML = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 4 6 6-6 6M10 4l6 6-6 6"/></svg>`;
  button.addEventListener('click', (event) => {
    event.stopPropagation(); // Facebook would take it as a click on the photo
    panelOpen = !panelOpen;
    update();
  });

  // Facebook is a single-page app: photos open, change and close without a page load.
  const observer = new MutationObserver(update);

  loadSettings().then((settings) => setEnabled(settings.hideFacebookPanel));
  chrome.storage.onChanged.addListener(({ hideFacebookPanel }) => {
    if (hideFacebookPanel) setEnabled(hideFacebookPanel.newValue);
  });

  function setEnabled(value) {
    enabled = value;
    panelOpen = false;
    if (enabled) observer.observe(root, { childList: true, subtree: true });
    else observer.disconnect();
    update();
  }

  function update() {
    // Right away, so the panel never flashes. The button can wait for the next frame.
    const active = enabled && PHOTO_PATH.test(location.pathname);
    root.toggleAttribute('data-akio-hide-panel', active && !panelOpen);
    if (queued || (!active && !button.isConnected)) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      placeButton();
    });
  }

  function placeButton() {
    const active = enabled && PHOTO_PATH.test(location.pathname);
    // Facebook's own full-screen mode removes the panel, which leaves nothing to toggle.
    const controls = active && document.querySelector('[role="complementary"]') && findControls();
    if (moved) moved.style.translate = '';
    moved = null;
    if (!controls) return button.remove();

    const label = panelOpen ? 'Ẩn bình luận' : 'Hiện bình luận';
    if (button.title !== label) {
      button.title = label;
      button.setAttribute('aria-label', label);
    }
    if (button.parentElement !== controls) controls.prepend(button);
    avoidHeader(controls);
  }

  // The row with zoom in, zoom out and full screen. Class names are generated and labels are
  // translated, so it is recognized as a small group of buttons at the top of the photo.
  function findControls() {
    for (const main of document.querySelectorAll('[role="main"]')) {
      const { top, right } = main.getBoundingClientRect();
      for (const control of main.querySelectorAll('[role="button"]')) {
        let group = control.parentElement;
        while (group !== main && group.querySelectorAll('[role="button"]').length < 2) group = group.parentElement;
        if (group === main || group.querySelectorAll('[role="button"]').length > 4) continue;
        const box = group.getBoundingClientRect();
        // The top is loose because avoidHeader() may have moved the row down.
        if (box.height > 0 && box.height < 90 && box.top - top < 150 && Math.abs(right - box.right) < 60) return group;
      }
    }
    return null;
  }

  // Without the panel the row reaches the corner where Facebook keeps the menu, Messenger
  // and notification buttons. Move it below them.
  function avoidHeader(controls) {
    const row = button.getBoundingClientRect();
    const { right } = controls.getBoundingClientRect();
    let shift = 0;
    for (const item of document.querySelectorAll('[role="banner"] :is([role="button"], a, svg)')) {
      const box = item.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      if (box.left < right && box.right > row.left && box.top < row.bottom && box.bottom > row.top) {
        shift = Math.max(shift, box.bottom + 8 - row.top);
      }
    }
    if (!shift) return;
    moved = controls.parentElement; // it clips the row, so it has to move along
    moved.style.translate = `0 ${shift}px`;
  }

  addEventListener('resize', update);
})();
