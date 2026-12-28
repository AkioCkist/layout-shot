// Runs in an offscreen document while a page is being saved. It joins what page-snapshot.js
// recorded in each frame with the files those frames use into one HTML file.

const frames = new Map(); // frame id -> JSON text of its record
const frameIds = new Map(); // token -> frame id
const archive = new Map(); // URL -> { type, data }, the files Chrome had in memory
const files = new Map(); // URL -> promise of { type, data } or null
const nonce = crypto.randomUUID();
let tabId = null;
let missing = 0;

// Transferring a Blob needs a channel; extension messages only carry JSON.
const archiveReady = new Promise((resolve) => {
  new BroadcastChannel('akio-page').onmessage = async ({ data: blob }) => {
    if (blob) readArchive(await blob.text());
    resolve();
  };
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type === 'page:record') {
    frames.set(sender.frameId, (frames.get(sender.frameId) ?? '') + message.text);
    respond(true);
  } else if (message.type === 'page:frame') {
    frameIds.set(message.token, sender.frameId);
  } else if (message.type === 'page:build') {
    tabId = message.tabId;
    build().then(respond, (error) => respond({ error: String(error) }));
    return true;
  }
});

async function build() {
  // Chrome stops an idle service worker after 30 seconds, and it is waiting for this answer.
  const alive = setInterval(() => chrome.runtime.sendMessage({ type: 'page:alive' }).catch(() => {}), 10000);
  try {
    await archiveReady;
    if (!frames.has(0)) throw new Error('The page could not be read');
    const { html, title } = await buildFrame(0);
    const blob = new Blob([html], { type: 'text/html' });
    return { url: URL.createObjectURL(blob), size: blob.size, title, missing };
  } finally {
    clearInterval(alive);
  }
}

// ---------------------------------------------------------------- frames

async function buildFrame(frameId) {
  const record = JSON.parse(frames.get(frameId));
  frames.delete(frameId);
  missing += record.lost;

  const used = new Set(record.used);
  const fonts = new Set(record.fonts.map((font) => fontKey(...font)));
  // Images in styles are defined once, as variables, however often the styles repeat them.
  const variables = new Map(); // URL -> promise of its CSS value
  const definitions = [];

  const texts = await Promise.all(record.parts.map((part) => (typeof part === 'string' ? part : render(part))));
  const head = record.parts.findIndex((part) => part.head);
  if (head >= 0) texts[head] = headStart(record, definitions);
  return { html: texts.join(''), title: record.title };

  async function render(part) {
    if (part.css !== undefined) {
      const text = await styles(part.css, part.base);
      return part.escape ? escapeMarkup(text) : text;
    }
    if (part.sheet) return sheet(part.sheet);
    if (part.file) {
      if (part.file.startsWith('data:')) return escapeMarkup(part.file);
      return dataUrl(await load(part.file)) ?? miss(escapeMarkup(part.file));
    }
    if (part.img) return image(part);
    if (part.symbol) return symbol(part);
    if (part.frame) return frame(part.frame);
    if (part.script) return escapeScript(decode(await load(part.script, 'text')) ?? '');
    if (part.code !== undefined) return escapeScript(part.code);
    return '';
  }

  async function image({ img, width }) {
    const url = img.startsWith('data:') ? img.replaceAll('"', '&quot;') : dataUrl(await load(img));
    if (!url) return miss(` src="${escapeMarkup(img)}"`);
    if (width) {
      const bitmap = await createImageBitmap(await (await fetch(url)).blob()).catch(() => null);
      const density = bitmap ? bitmap.width / width : 1;
      if (Math.abs(density - 1) > 0.01) return ` srcset="${url} ${density.toFixed(4)}x"`;
    }
    return ` src="${url}"`;
  }

  async function symbol({ symbol: url, id }) {
    const text = decode(await load(url));
    const shape = text && new DOMParser().parseFromString(text, 'image/svg+xml')
      .getElementById(decodeURIComponent(url.split('#')[1]));
    if (!shape) return miss('');
    shape.id = id;
    return `<defs>${new XMLSerializer().serializeToString(shape)}</defs>`;
  }

  async function frame(token) {
    for (let i = 0; i < 20 && !frameIds.has(token); i++) await new Promise((next) => setTimeout(next, 50));
    const id = frameIds.get(token);
    if (!frames.has(id)) return miss('');
    return ` srcdoc="${escapeMarkup((await buildFrame(id)).html)}"`;
  }

  async function sheet(url, seen = []) {
    // The original text first: the archive's copy is rewritten by Chrome and loses some shorthands.
    const file = await load(url, 'text');
    if (!file) return miss('');
    return styles(decode(file), url, seen);
  }

  // ---------------------------------------------------------------- CSS

  async function styles(css, base, seen = []) {
    const TOKEN = new RegExp([
      String.raw`\/\*[^]*?\*\/`,
      String.raw`@import\s+(?:url\(\s*)?("[^"\n]*"|'[^'\n]*'|[^"'\s);]+)\s*\)?([^;]*);?`,
      String.raw`@font-face\s*\{[^}]*\}`,
      String.raw`url\(\s*("[^"\\\n]*(?:\\[^][^"\\\n]*)*"|'[^'\\\n]*(?:\\[^][^'\\\n]*)*'|[^"'\\()\s]*(?:\\[^][^"'\\()\s]*)*)\s*\)`,
      String.raw`"[^"\\\n]*(?:\\[^][^"\\\n]*)*"`,
      String.raw`'[^'\\\n]*(?:\\[^][^'\\\n]*)*'`,
      String.raw`:defined\b`,
    ].join('|'), 'gi');

    let end = 0;
    const output = [];
    for (const match of css.matchAll(TOKEN)) {
      output.push(css.slice(end, match.index), token(match));
      end = match.index + match[0].length;
    }
    output.push(css.slice(end));
    return (await Promise.all(output)).join('').replace(/<\/style/gi, '<\\/style');

    function token([text, imported, conditions, url]) {
      if (text.startsWith('/*')) return '/**/';
      if (imported !== undefined) return importSheet(resolve(unquote(imported)), conditions.trim());
      if (/^@font-face/i.test(text)) return fontFace(text);
      // Without scripts no custom element is ever defined, so the snapshot marks those that were not.
      if (/^:defined/i.test(text)) return ':not([data-akio-undefined])';
      if (url === undefined) return text;
      const target = unquote(url);
      if (!target || /^(#|data:|about:)/i.test(target)) return text;
      return styleImage(resolve(target));
    }

    function resolve(url) {
      try {
        return new URL(url, base).href;
      } catch {
        return url;
      }
    }

    async function importSheet(url, conditions) {
      if (seen.includes(url)) return '';
      let text = await sheet(url, [...seen, url]);
      const [, layer, supports, media] = conditions
        .match(/^(layer(?:\([^)]*\))?)?\s*(supports\((?:[^()]|\([^()]*\))*\))?\s*([^]*)$/i);
      if (media) text = `@media ${media}{${text}}`;
      if (supports) text = `@supports ${supports.slice(8)}{${text}}`;
      if (layer) text = `@layer ${layer.slice(6, -1)}{${text}}`;
      return text;
    }

    // Pages often list hundreds of font files, for every alphabet. Only the ones in use are kept.
    async function fontFace(text) {
      const parsed = new CSSStyleSheet();
      parsed.replaceSync(text);
      const rule = parsed.cssRules[0]?.style;
      const value = (name, fallback) => rule?.getPropertyValue(name) || fallback;
      const source = value('src');
      if (!source) return '';
      const normal = new FontFace(value('font-family', '').replace(/^["']|["']$/g, ''), 'local(x)', {
        style: value('font-style', 'normal'),
        weight: value('font-weight', 'normal'),
        unicodeRange: value('unicode-range', 'U+0-10FFFF'),
      });
      if (!fonts.has(fontKey(normal.family, normal.style, normal.weight, normal.unicodeRange))) return '';

      const kept = source.match(/local\([^)]*\)/g) ?? [];
      for (const [, url] of source.matchAll(/url\("((?:\\.|[^"\\])*)"\)/g)) {
        const data = url.startsWith('data:') ? url : dataUrl(await load(resolve(url)));
        if (!data) continue;
        kept.push(`url("${data}")`);
        break;
      }
      if (!kept.some((item) => item.startsWith('url'))) miss();
      rule.removeProperty('src');
      return `@font-face{${rule.cssText};src:${kept.join(',')}}`;
    }
  }

  function styleImage(url) {
    const file = url.split('#')[0];
    // Images for other states of the page were never loaded, and are not needed to show this one.
    if (!archive.has(file) && !used.has(file)) return `url("${url}")`;
    if (!variables.has(url)) {
      variables.set(url, load(file).then((loaded) => {
        const data = dataUrl(loaded);
        if (!data) return miss(`url("${url}")`);
        const value = `url("${data}${url.slice(file.length)}")`;
        if (data.length > 5e5) return value; // Chrome limits how much a variable may hold
        const name = `--akio-${definitions.length}`;
        definitions.push(`${name}:${value}`);
        return `var(${name})`;
      }));
    }
    return variables.get(url);
  }

  // ------------------------------------------------------------- files

  function load(url, kind) {
    const key = url.split('#')[0];
    if (!files.has(key)) files.set(key, find(key, kind));
    return files.get(key);
  }

  async function find(url, kind) {
    if (url.startsWith('data:')) return fetchFile(url).catch(() => null);
    const archived = archive.get(url);
    if (archived && kind !== 'text') return archived;
    const fits = (file) => file && (kind === 'text' || !/^text\/html/i.test(file.type));
    const fromPage = await chrome.runtime.sendMessage({ type: 'page:fetch', url, tabId, frameId }).catch(() => null);
    if (fits(fromPage)) return fromPage;
    if (/^(https?|file):/.test(url)) {
      const direct = await fetchFile(url, { credentials: 'include' }).catch(() => null);
      if (fits(direct)) return direct;
    }
    return archived ?? null;
  }
}

function miss(replacement) {
  missing++;
  return replacement;
}

// The policy keeps the file from running the page's scripts or contacting any server.
function headStart({ url }, definitions) {
  return `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; ` +
    `img-src data:; media-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">` +
    `<meta name="akio-saved-from" content="${escapeMarkup(url)}">` +
    `<meta name="akio-saved-at" content="${new Date().toISOString()}">` +
    (definitions.length ? `<style>:root{${definitions.join(';')}}</style>` : '') +
    `<script nonce="${nonce}">(${restore})()</script>`;
}

// Runs in the saved file: brings back what HTML alone cannot express.
function restore() {
  function each(root, visit) {
    for (const element of root.querySelectorAll('*')) {
      visit(element);
      if (element.shadowRoot) each(element.shadowRoot, visit);
    }
  }
  // Elements in places where the HTML parser would not have left them.
  function restoreTags(root) {
    for (const stand of root.querySelectorAll('akio-tag')) {
      const element = document.createElement(stand.getAttribute('data-akio-tag'));
      for (const { name, value } of stand.attributes) if (name !== 'data-akio-tag') element.setAttribute(name, value);
      if (stand.shadowRoot) element.attachShadow({ mode: 'open' }).append(...stand.shadowRoot.childNodes);
      element.append(...stand.childNodes);
      stand.replaceWith(element);
    }
    for (const element of root.querySelectorAll('*')) if (element.shadowRoot) restoreTags(element.shadowRoot);
  }
  function scroll() {
    each(document, (element) => {
      const [left, top] = (element.getAttribute('data-akio-scroll') || '').split(',');
      if (top) element.scrollTo({ left: +left, top: +top, behavior: 'instant' });
    });
  }
  addEventListener('DOMContentLoaded', () => {
    restoreTags(document);
    each(document, (element) => {
      const kind = element.getAttribute('data-akio-open');
      if (kind === 'popover') element.showPopover();
      if (kind === 'modal') {
        element.open = false;
        element.showModal();
      }
    });
    scroll();
  });
  addEventListener('load', scroll);
}

// --------------------------------------------------------------- archive

// Chrome's own "single file" format (MHTML) is a list of files with mail-style headers.
function readArchive(text) {
  const boundary = text.match(/boundary="([^"]+)"/)?.[1];
  if (!boundary) return;
  for (const section of text.split(`--${boundary}`).slice(1)) {
    const split = section.indexOf('\r\n\r\n');
    if (split < 0) continue;
    const headers = section.slice(0, split).replace(/\r\n[ \t]+/g, '');
    const header = (name) => headers.match(new RegExp(`^${name}: *(.*)$`, 'im'))?.[1].trim();
    const url = header('Content-Location');
    const type = header('Content-Type') ?? '';
    if (!url || type.startsWith('text/html')) continue;
    const body = section.slice(split + 4);
    const base64 = /base64/i.test(header('Content-Transfer-Encoding') ?? '');
    archive.set(url.split('#')[0], { type, data: base64 ? body.replace(/\s+/g, '') : btoa(unquotePrintable(body)) });
  }
}

function unquotePrintable(text) {
  return text.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

// ------------------------------------------------------------------ text

function dataUrl(file) {
  if (!file) return null;
  let type = file.type.split(';')[0].trim();
  // Browsers recognize every image format by its content, except SVG.
  if (!/^(image|font)\//.test(type)) {
    const xml = /^(PD94|PHN2|77u\/P)/.test(file.data); // "<?xm", "<sv", or either after a byte order mark
    type = xml ? 'image/svg+xml' : 'application/octet-stream';
  }
  return `data:${type};base64,${file.data}`;
}

function decode(file) {
  if (!file) return null;
  const bytes = Uint8Array.from(atob(file.data), (character) => character.charCodeAt(0));
  const charset = file.type.match(/charset="?([^\s;"]+)/i)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

function unquote(url) {
  return url.replace(/^["']|["']$/g, '').replace(/\\([^])/g, '$1');
}

function fontKey(family, style, weight, range) {
  return [family.replace(/^["']|["']$/g, ''), style, weight, range].join('|');
}

function escapeMarkup(text) {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function escapeScript(text) {
  return text.replace(/<(\/script|script|!--)/gi, '\\x3C$1');
}
