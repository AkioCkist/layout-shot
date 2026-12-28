// Runs in every frame of a page that is being saved. It records what the frame shows right
// now as a list of parts: finished HTML text, and references to files that page-build.js
// turns into text later. The walk is synchronous, so the page cannot change halfway.
(() => {
  if (globalThis.__akioSnapshot) return;

  const HTML = 'http://www.w3.org/1999/xhtml';
  const VOID = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr',
  ]);
  // Replaced below, pointless in a saved file, or able to make it contact a server.
  const DROPPED = new Set([
    'srcset', 'sizes', 'imagesrcset', 'imagesizes', 'loading', 'nonce', 'integrity', 'crossorigin', 'ping',
    'autofocus', 'autoplay', 'srcdoc', 'sandbox', 'allow',
  ]);
  const IMAGE_PROPERTIES = [
    'background-image', 'mask-image', 'border-image-source', 'list-style-image', 'content',
    'cursor', 'filter', 'clip-path', 'shape-outside',
  ];
  // The HTML parser rearranges some trees that scripts can build, such as a link inside a link or
  // a <div> inside a <p>. Elements it would move are written as <akio-tag> and restored on opening.
  const CLOSES_P = new Set(('address article aside blockquote center details dialog dir div dl fieldset figcaption ' +
    'figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li dd dt listing main menu nav ol p plaintext pre search ' +
    'section summary table ul xmp').split(' '));
  const SCOPES = new Set(['button', 'table', 'td', 'th', 'caption', 'object', 'marquee', 'template', 'html']);
  const HEADING = /^h[1-6]$/;
  const TABLE_CHILDREN = {
    table: ['caption', 'colgroup', 'thead', 'tbody', 'tfoot'],
    thead: ['tr'],
    tbody: ['tr'],
    tfoot: ['tr'],
    tr: ['td', 'th'],
    colgroup: ['col'],
  };
  const TABLE_PARTS = new Set([...Object.values(TABLE_CHILDREN).flat()]);
  const CHUNK = 8e6; // characters; a single extension message may hold 64 MB

  let recorded = null;
  let place = null; // where this frame is in the window: { left, top, width of the window }
  let placed = null; // called once that is known

  // A parent frame sends its child a token, so the extension learns which frame that is, and the
  // child's position, which it cannot find out itself.
  addEventListener('message', ({ data, source }) => {
    if (source !== parent || !data?.akioFrame) return;
    chrome.runtime.sendMessage({ type: 'page:frame', token: String(data.akioFrame) });
    place = data.akioPlace;
    placed?.();
  });

  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message.type !== 'page:fetch') return;
    fetchFile(message.url).then(respond, () => respond(null));
    return true;
  });

  // Returns whether the frame has pictures that must be photographed; frames do that one by one.
  globalThis.__akioSnapshot = async () => {
    // A WebGL canvas can only be read in the frame it was drawn in. Callbacks run in the order
    // they were requested, so this one comes after the page's own drawing. Hidden frames get none.
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
      setTimeout(resolve, 300);
    });
    recorded = recordDocument();
    if (window === top) place = { left: 0, top: 0, width: innerWidth };
    else if (!place) await Promise.race([new Promise((done) => { placed = done; }), new Promise((late) => setTimeout(late, 1000))]);
    for (const { frame, token } of recorded.children) {
      const box = contentBox(frame);
      frame.contentWindow?.postMessage({
        akioFrame: token,
        akioPlace: place && { left: place.left + box.left, top: place.top + box.top, width: place.width },
      }, '*');
    }
    return true;
  };

  globalThis.__akioSend = async () => {
    const { unread, children, ...record } = recorded;
    recorded = null;
    const lost = await photograph(unread, record.parts);
    const text = JSON.stringify({ ...record, lost });
    for (let start = 0; start < text.length; start += CHUNK) {
      await chrome.runtime.sendMessage({ type: 'page:record', text: text.slice(start, start + CHUNK) });
    }
    place = null;
  };

  // --------------------------------------------------------------- record

  function recordDocument() {
    const parts = [];
    const used = new Set(); // image files the current styles refer to
    const unread = []; // canvases and videos whose pixels the page may not read
    const pageUrl = location.href.split('#')[0];
    const children = []; // iframes
    const open = []; // names of the elements being written, outermost first
    let symbolId = null; // stands in for the external file of the <use> being written

    if (document.doctype) parts.push(new XMLSerializer().serializeToString(document.doctype));
    walk(document.documentElement);

    return {
      url: location.href,
      title: document.title,
      parts,
      unread,
      children,
      used: [...used],
      fonts: [...document.fonts].filter((font) => font.status === 'loaded').map((font) => (
        [font.family, font.style, font.weight, font.unicodeRange]
      )),
    };

    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) parts.push(escapeText(node.data));
      else if (node.nodeType === Node.ELEMENT_NODE) walkElement(node);
    }

    function walkElement(element) {
      if (element.id === 'akio-panel-toggle') return;
      const html = element.namespaceURI === HTML;
      const name = html ? element.localName : element.nodeName;
      const misplaced = html && isMisplaced(element, name);
      const tag = misplaced ? 'akio-tag' : name;
      if (html && name === 'base') return;
      if (html && name === 'meta' && (element.httpEquiv || element.hasAttribute('charset'))) return;
      if (html && name === 'link') return walkLink(element);

      collectImages(element);
      if (!html && name === 'use') {
        // <use> cannot load another file offline, so the shape it points at is copied next to it.
        const url = resolve(element.getAttribute('href') ?? element.getAttribute('xlink:href') ?? '');
        symbolId = isExternal(url) ? `akio-symbol-${parts.length}` : null;
        if (symbolId) parts.push({ symbol: url, id: symbolId });
      }

      parts.push(`<${tag}`);
      if (misplaced) attribute('data-akio-tag', name);
      for (const { name: key, value } of element.attributes) {
        if (!/^[^\s"'<>/=]+$/.test(key) || /^on/i.test(key) || DROPPED.has(key)) continue;
        writeAttribute(element, name, html, key, value);
      }
      if (html) writeState(element, name);
      if (element.scrollTop || element.scrollLeft) {
        attribute('data-akio-scroll', `${element.scrollLeft},${element.scrollTop}`);
      }
      parts.push('>');
      if (html && VOID.has(name) && !misplaced) return;
      open.push(html ? tag : `svg:${name}`);

      if (html && name === 'head') parts.push({ head: true });
      const shadow = html && chrome.dom.openOrClosedShadowRoot(element);
      if (shadow) {
        open.push('template');
        parts.push('<template shadowrootmode="open">');
        shadow.childNodes.forEach(walk);
        adoptedStyles(shadow);
        parts.push('</template>');
        open.pop();
      }
      writeContent(element, name, html);
      if (html && name === 'head') adoptedStyles(document);
      parts.push(`</${tag}>`);
      open.pop();
    }

    function isMisplaced(element, name) {
      const parent = open.at(-1) ?? '';
      if (parent.startsWith('svg:')) return !/^svg:(foreignObject|desc|title|annotation-xml|m[ionst]|mtext)$/.test(parent);
      if (name in TABLE_CHILDREN && !isRegularTable(element, name)) return true;
      if (TABLE_PARTS.has(name)) return !TABLE_CHILDREN[parent]?.includes(name);
      if (['html', 'head', 'body'].includes(name)) return open.length > 1;
      if (HEADING.test(name) && HEADING.test(parent)) return true;
      if (name === 'form' && open.includes('form')) return true;
      if (['a', 'nobr'].includes(name) && within(name, (tag) => tag !== 'button' && SCOPES.has(tag))) return true;
      if (name === 'button' && within(name, (tag) => tag !== 'button' && SCOPES.has(tag))) return true;
      if (['li', 'dd', 'dt'].includes(name)) {
        const list = (tag) => ['ul', 'ol', 'dl', 'menu'].includes(tag) || SCOPES.has(tag);
        if (within('li', list) && name === 'li') return true;
        if (name !== 'li' && (within('dd', list) || within('dt', list))) return true;
      }
      return CLOSES_P.has(name) && within('p', (tag) => SCOPES.has(tag));
    }

    // Whether an open element has this name, not counting those beyond a boundary.
    function within(name, isBoundary) {
      for (let i = open.length - 1; i >= 0; i--) {
        if (open[i] === name) return true;
        if (open[i] === 'svg:foreignObject' || isBoundary(open[i])) return false;
      }
      return false;
    }

    // Anything else directly inside a table would be moved in front of it.
    function isRegularTable(element, name) {
      return [...element.childNodes].every((child) => {
        if (child.nodeType === Node.TEXT_NODE) return !child.data.trim();
        if (child.nodeType !== Node.ELEMENT_NODE) return true;
        const { localName } = child;
        if (['script', 'style', 'template'].includes(localName)) return true;
        return TABLE_CHILDREN[name].includes(localName) &&
          (!(localName in TABLE_CHILDREN) || isRegularTable(child, localName));
      });
    }

    function writeContent(element, name, html) {
      if (html) {
        // Kept empty, so that selectors like :nth-child still count them.
        if (['template', 'noscript', 'iframe', 'canvas', 'object'].includes(name)) return;
        if (name === 'style') return void parts.push({ css: styleText(element), base: document.baseURI });
        if (name === 'script') {
          return void parts.push(element.src ? { script: element.src } : { code: element.textContent });
        }
        if (name === 'textarea') return void parts.push('\n', escapeText(element.value));
        if (name === 'pre' && element.textContent.startsWith('\n')) parts.push('\n');
      } else if (name === 'style') {
        // In SVG the parser treats the content of <style> as ordinary, escaped text.
        return void parts.push({ css: element.textContent, base: document.baseURI, escape: true });
      }
      element.childNodes.forEach(walk);
    }

    function writeAttribute(element, name, html, key, value) {
      if (key === 'style') {
        if (name !== 'canvas') parts.push(' style="', { css: value, base: document.baseURI, escape: true }, '"');
        return;
      }
      if (html) {
        if (key === 'src' || key === 'poster') return; // writeState() adds what is needed
        if (key === 'data' && name === 'object') return;
        if (key === 'background') return void parts.push(' background="', { file: resolve(value) }, '"');
        if (key === 'type' && name === 'script') return;
        if (key === 'value' && name === 'input') return;
        if (key === 'checked' || key === 'selected') return;
        if (['href', 'action', 'formaction', 'cite'].includes(key)) value = absolute(value);
      } else if (key === 'href' || key === 'xlink:href') {
        if (name === 'image' || name === 'feImage') {
          return void parts.push(` ${key}="`, { file: resolve(value) }, '"');
        }
        value = name === 'use' && symbolId ? `#${symbolId}` : absolute(value);
      } else if (value.includes('url(')) {
        value = value.replaceAll(`${pageUrl}#`, '#');
      }
      attribute(key, value);
    }

    // What the page's scripts changed without touching the attributes.
    function writeState(element, name) {
      switch (name) {
        case 'script':
          attribute('type', 'text/plain'); // kept for reference, never run
          attribute('data-akio-type', element.type || 'text/javascript');
          if (element.src) attribute('data-akio-src', element.src);
          break;
        case 'input':
          if (element.type === 'image') parts.push(' src="', { file: element.src }, '"');
          else if (element.type === 'checkbox' || element.type === 'radio') {
            attribute('value', element.value);
            if (element.checked) attribute('checked', '');
          } else if (!['password', 'hidden', 'file'].includes(element.type)) attribute('value', element.value);
          break;
        case 'option':
          if (element.selected) attribute('selected', '');
          break;
        case 'img': {
          const url = element.currentSrc || element.src;
          // srcset images are shown smaller than their pixel size; the builder keeps that.
          const responsive = element.srcset || element.parentElement?.localName === 'picture';
          // An empty address resolves to the page itself.
          if (url && (url.split('#')[0] !== pageUrl || document.contentType.startsWith('image/'))) parts.push({ img: url, width: responsive ? element.naturalWidth : 0 });
          break;
        }
        case 'canvas':
          writeCanvas(element);
          break;
        case 'video':
          writeVideo(element);
          break;
        case 'iframe':
          if (element.offsetWidth > 1 && element.offsetHeight > 1) {
            const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
            children.push({ frame: element, token });
            parts.push({ frame: token });
          }
          break;
        case 'dialog':
          if (element.matches(':modal')) attribute('data-akio-open', 'modal');
          break;
      }
      if (element.popover && element.matches(':popover-open')) attribute('data-akio-open', 'popover');
      if (!element.matches(':defined')) attribute('data-akio-undefined', '');
    }

    // The element stays a canvas, so the page's styles keep matching; its picture becomes the background.
    function writeCanvas(canvas) {
      parts.push(' style="', { css: canvas.getAttribute('style') ?? '', base: document.baseURI, escape: true });
      if (canvas.width && canvas.height) {
        parts.push(';background-image:url(', '', ')!important;background-size:100% 100%!important;' +
          'background-origin:content-box!important;background-position:0 0!important;background-repeat:no-repeat!important');
        const index = parts.length - 2;
        try {
          parts[index] = canvas.toDataURL();
        } catch { /* holds images from another site, or is drawn by a worker */ }
        // Empty either because nothing was drawn or because WebGL has already discarded it.
        if (!parts[index] || parts[index] === blankImage(canvas.width, canvas.height)) {
          unread.push({ element: canvas, index });
        }
      }
      parts.push('"');
    }

    function writeVideo(video) {
      if (video.readyState < 2 || !video.videoWidth) {
        if (video.poster) parts.push(' poster="', { file: video.poster }, '"');
        return;
      }
      parts.push(' poster="', '', '"');
      const index = parts.length - 2;
      try {
        const frame = newCanvas(video.videoWidth, video.videoHeight);
        frame.getContext('2d').drawImage(video, 0, 0);
        parts[index] = frame.toDataURL('image/jpeg', 0.92);
      } catch {
        unread.push({ element: video, index });
      }
    }

    function walkLink(link) {
      if (link.relList.contains('stylesheet')) {
        if (!link.sheet || link.sheet.disabled) return;
        parts.push('<style');
        if (link.media) attribute('media', link.media);
        parts.push('>', { sheet: link.href }, '</style>');
      } else if (link.relList.contains('icon')) {
        parts.push('<link rel="icon" href="', { file: link.href }, '">');
      }
    }

    function adoptedStyles(root) {
      for (const sheet of root.adoptedStyleSheets) {
        if (sheet.disabled) continue;
        parts.push('<style');
        if (sheet.media.mediaText) attribute('media', sheet.media.mediaText);
        parts.push('>', { css: rulesText(sheet) ?? '', base: document.baseURI }, '</style>');
      }
    }

    function collectImages(element) {
      for (const pseudo of [null, '::before', '::after']) {
        const style = getComputedStyle(element, pseudo);
        if (pseudo && style.content === 'none') continue;
        for (const property of IMAGE_PROPERTIES) {
          const value = style.getPropertyValue(property);
          if (!value.includes('url(')) continue;
          for (const [, url] of value.matchAll(/url\("((?:\\.|[^"\\])*)"\)/g)) {
            if (!url.startsWith('data:')) used.add(url.replace(/\\(.)/g, '$1').split('#')[0]);
          }
        }
      }
    }

    function attribute(key, value) {
      parts.push(` ${key}="${escapeAttribute(value)}"`);
    }

    function resolve(url) {
      try {
        return new URL(url, document.baseURI).href;
      } catch {
        return url;
      }
    }

    // Links keep working when there is a connection; links within the page stay within the file.
    function absolute(url) {
      if (!url || url.startsWith('#')) return url;
      const target = resolve(url);
      return target.startsWith(`${pageUrl}#`) ? target.slice(pageUrl.length) : target;
    }

    function isExternal(url) {
      return /^(https?|file|blob):/.test(url) && url.includes('#') && !absolute(url).startsWith('#');
    }
  }

  // Scripts can add rules that never appear in the element's text, as many CSS-in-JS libraries
  // do. The text is better when both agree: Chrome loses some shorthands when it writes rules out.
  function styleText(style) {
    if (!style.sheet) return style.textContent;
    if (style.sheet.disabled) return '';
    const original = new CSSStyleSheet();
    original.replaceSync(style.textContent);
    const live = rulesText(style.sheet);
    return rulesText(original) === live.replace(/@import [^\n]*\n/g, '') ? style.textContent : live;
  }

  function rulesText(sheet) {
    return [...sheet.cssRules].map((rule) => `${rule.cssText}\n`).join('');
  }

  function escapeText(text) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function escapeAttribute(text) {
    return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  }

  // --------------------------------------------------------------- pixels

  function newCanvas(width, height) {
    return Object.assign(document.createElement('canvas'), { width, height });
  }

  function blankImage(width, height) {
    return newCanvas(width, height).toDataURL();
  }

  // Reads pictures the page itself may not read from a screenshot instead. Everything else is
  // hidden for a moment, and the picture is taken on black and on white: comparing the two gives
  // its transparency. Returns how many pictures could not be read.
  async function photograph(items, parts) {
    const visible = items.filter(({ element }) => {
      const { top, left, right, bottom, width, height } = element.getBoundingClientRect();
      return width && height && right > 0 && bottom > 0 && left < innerWidth && top < innerHeight &&
        element.checkVisibility({ visibilityProperty: true });
    });
    if (!visible.length || !place) return visible.length;

    let lost = 0;
    const style = document.createElement('style');
    document.documentElement.append(style);
    try {
      // Overlapping pictures take turns.
      for (const group of separate(visible)) {
        const saved = group.map(({ element }) => element.getAttribute('style'));
        for (const { element } of group) {
          element.style.setProperty('visibility', 'visible', 'important');
          element.style.setProperty('background', 'none', 'important');
        }
        try {
          const black = await shoot('#000');
          const white = black && await shoot('#fff');
          for (const { element, index } of group) {
            if (white) parts[index] = cut(element, black, white);
            else lost++;
          }
        } finally {
          group.forEach(({ element }, i) => {
            element.setAttribute('style', saved[i] ?? '');
            if (saved[i] === null) element.removeAttribute('style');
          });
        }
      }
    } finally {
      style.remove();
    }
    return lost;

    async function shoot(color) {
      style.textContent = `*, *::before, *::after, *::backdrop { visibility: hidden !important; transition: none !important }
        html { background: ${color} !important }`;
      await new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted)));
      const image = await chrome.runtime.sendMessage({ type: 'page:shoot' });
      if (!image) return null;
      return createImageBitmap(await (await fetch(image)).blob());
    }
  }

  function separate(items) {
    const groups = [];
    for (const item of items) {
      const box = item.element.getBoundingClientRect();
      const free = groups.find((group) => group.every(({ element }) => {
        const other = element.getBoundingClientRect();
        return box.left >= other.right || box.right <= other.left || box.top >= other.bottom || box.bottom <= other.top;
      }));
      if (free) free.push(item);
      else groups.push([item]);
    }
    return groups;
  }

  // The area inside the border and padding, relative to the frame.
  function contentBox(element) {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const zoom = box.width / element.offsetWidth; // CSS transforms
    const inset = (side) => (parseFloat(style[`padding${side}`]) + parseFloat(style[`border${side}Width`])) * zoom;
    const left = box.left + inset('Left');
    const top = box.top + inset('Top');
    return { left, top, width: box.right - inset('Right') - left, height: box.bottom - inset('Bottom') - top };
  }

  function cut(element, black, white) {
    const box = contentBox(element);
    const density = black.width / place.width;
    const left = place.left + box.left;
    const top = place.top + box.top;
    const width = Math.max(1, Math.round(box.width * density));
    const height = Math.max(1, Math.round(box.height * density));

    const canvas = newCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const [onBlack, onWhite] = [black, white].map((shot) => {
      context.clearRect(0, 0, width, height);
      context.drawImage(shot, -left * density, -top * density);
      return context.getImageData(0, 0, width, height);
    });
    const from = onBlack.data;
    const to = onWhite.data;
    for (let i = 0; i < from.length; i += 4) {
      if (!from[i + 3]) continue; // outside the window
      const alpha = 255 - Math.max(0, to[i + 1] - from[i + 1]);
      for (let c = 0; c < 3; c++) from[i + c] = alpha && (from[i + c] * 255) / alpha;
      from[i + 3] = alpha;
    }
    context.putImageData(onBlack, 0, 0);
    return canvas.toDataURL();
  }
})();
