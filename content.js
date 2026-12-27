(() => {
  // The script is injected on every shortcut press; only the first one per page sets up.
  if (globalThis.__layoutShot) return globalThis.__layoutShot.trigger();

  const DRAG_THRESHOLD = 4;
  // Inline tags that only style part of a sentence.
  const PHRASING = new Set([
    'span', 'b', 'strong', 'i', 'em', 'u', 's', 'small', 'sub', 'sup', 'mark', 'font',
    'time', 'abbr', 'cite', 'q', 'bdi', 'bdo',
  ]);

  const MIN_SIZE = 2;
  const ICON_SIZE = 28;
  const CONTROL_HEIGHT = 64;
  const SOLID = 0.6; // opacity from which a background hides what is below it
  const CONTROLS = 'button, a, summary, label, [role="button"], [role="link"], [role="tab"], ' +
    '[role="menuitem"], [role="option"], [role="switch"], [role="checkbox"], [role="radio"]';
  const TOAST_MS = 2000;

  // Elements picked as a whole; nothing inside them is offered separately.
  const ATOMIC = new Set([
    'svg', 'img', 'video', 'audio', 'canvas', 'iframe', 'object', 'embed',
    'input', 'textarea', 'select', 'progress', 'meter',
  ]);

  let layout = null; // recorded at key press, waiting for its image
  let overlay = null;
  let toast = null;

  async function trigger() {
    if (overlay) {
      overlay.close();
      return 'closed';
    }
    if (toast) {
      toast.remove();
      // Let the page repaint so the old message is not in the new image.
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    }
    layout = recordLayout();
    return 'ready';
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type !== 'layout-shot:image' || !layout) return;
    const recorded = layout;
    layout = null;
    decodePng(message.image).then((bitmap) => {
      overlay?.close();
      overlay = openOverlay(bitmap, recorded, message.settings);
    });
  });

  // ---------------------------------------------------------------- image

  function decodePng(dataUrl) {
    const binary = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    // 'none' keeps the captured pixel values untouched.
    return createImageBitmap(new Blob([bytes], { type: 'image/png' }), {
      colorSpaceConversion: 'none',
    });
  }

  // Physical pixels per CSS pixel. The exact ratio is preferred over dividing by the
  // viewport width, which the browser rounds to whole CSS pixels (off at 125%, 150%…).
  function imageScale(bitmap, view) {
    const measured = bitmap.width / view.width;
    const exact = devicePixelRatio * view.zoom;
    return Math.abs(measured / exact - 1) < 0.01 ? exact : measured;
  }

  // Physical pixel box covered by a CSS rect.
  function toPixels(rect, scale, bitmap) {
    const clamp = (value, max) => Math.min(Math.max(Math.round(value * scale), 0), max);
    const x = clamp(rect.left, bitmap.width);
    const y = clamp(rect.top, bitmap.height);
    return {
      x,
      y,
      width: clamp(rect.right, bitmap.width) - x,
      height: clamp(rect.bottom, bitmap.height) - y,
    };
  }

  function crop(bitmap, px) {
    const canvas = document.createElement('canvas');
    canvas.width = px.width;
    canvas.height = px.height;
    canvas.getContext('2d').drawImage(
      bitmap, px.x, px.y, px.width, px.height, 0, 0, px.width, px.height,
    );
    return canvas;
  }

  // quality (0 to 1) only affects jpeg and webp.
  function encode(canvas, format, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('Empty image'))), `image/${format}`, quality,
      );
    });
  }

  function toDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  // ----------------------------------------------------------------- file

  // Resolves to the saved file's name, or null when a "Save as" dialog took over.
  async function saveImage(canvas, { format, quality }) {
    const reply = await chrome.runtime.sendMessage({
      type: 'layout-shot:save',
      image: await toDataUrl(await encode(canvas, format, quality / 100)),
      site: location.hostname,
      extension: format === 'jpeg' ? 'jpg' : format,
    });
    if (!reply?.ok) throw new Error(reply?.error ?? 'No reply');
    return reply.asked ? null : reply.name;
  }

  // ------------------------------------------------------------ clipboard

  async function copyPng(png, container) {
    if (navigator.clipboard?.write) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
        return;
      } catch (error) {
        console.warn('Akio Chrome Screenshot: trying the extension frame,', error);
      }
    }
    await copyFromExtensionFrame(png, container);
  }

  async function copyFromExtensionFrame(png, container) {
    const frame = document.createElement('iframe');
    frame.allow = 'clipboard-write';
    frame.className = 'clipboard';
    frame.src = chrome.runtime.getURL('clipboard.html');
    try {
      await new Promise((loaded) => {
        frame.onload = loaded;
        container.append(frame);
      });
      frame.focus(); // the clipboard only accepts writes from the focused document
      const image = await toDataUrl(png);
      const reply = await chrome.runtime.sendMessage({ type: 'layout-shot:copy', image });
      if (!reply?.ok) throw new Error(reply?.error ?? 'No reply');
    } finally {
      frame.remove();
    }
  }

  // --------------------------------------------------------------- layout
  //
  // The page keeps running under the frozen image: menus close, carousels move. So the
  // position and paint order of every element is recorded once, at key press, and the
  // pointer is matched against that record instead of the live page.

  function recordLayout() {
    const visual = window.visualViewport;
    const view = {
      left: visual.offsetLeft,
      top: visual.offsetTop,
      width: innerWidth / visual.scale,
      height: innerHeight / visual.scale,
      zoom: visual.scale,
    };
    const screen = { left: 0, top: 0, right: view.width, bottom: view.height };
    const nodes = recordDocument(document, screen, null, (r) => ({
      left: r.left - view.left,
      top: r.top - view.top,
      right: r.right - view.left,
      bottom: r.bottom - view.top,
    }));
    return { view, screen, nodes, surfaces: findSurfaces(nodes, screen) };
  }

  // Canvases with something to recognise in them. `isApp` marks those that hold the whole
  // interface, like Flutter apps: there a part is picked right away. In others, such as
  // charts, the canvas itself comes first and its parts are a turn of the wheel away.
  function findSurfaces(nodes, screen) {
    const surfaces = new Map();
    for (const node of nodes) {
      if (node.hidden || node.el.localName !== 'canvas' || areaOf(node.rect) < 64 * 64) continue;
      const flutter = findAncestor(node, ({ el }) => el.localName === 'flutter-view' || el.localName === 'flt-glass-pane');
      if (flutter) {
        surfaces.set(flutter.el, { node: flutter, rect: flutter.rect, isApp: true, pieces: null });
        continue;
      }
      if (node.el.parentElement?.querySelector('video')) continue; // shows the video
      // Behind an ordinary page a large canvas is only decoration.
      const overlaid = nodes.filter((other) => other.text && !other.hidden && isBigEnough(intersect(other.text, node.rect)));
      const isApp = overlaid.length <= 3 && areaOf(node.rect) >= areaOf(screen) * 0.5;
      if (isApp || !overlaid.length) surfaces.set(node.el, { node, rect: node.rect, isApp, pieces: null });
    }
    return [...surfaces.values()];
  }

  function findAncestor(node, test) {
    for (let next = node.parent; next; next = next.parent) if (test(next)) return next;
    return null;
  }

  // Every visible box of a document, bottom to top. Each node holds:
  //   rect     visible part of the box        parts   line boxes of a wrapped inline
  //   paint    'solid', 'tint' (see-through) or null (draws nothing itself)
  //   media    picture-like: pick it whole, never a container inside it
  //   fades    the tint is a gradient         text    bounds of the element's own text
  //   through  click-through layer lifted out of the flow
  //   kids, blockKids   recorded children, and those that are not inline
  function recordDocument(doc, screen, frame, toView) {
    const root = doc.documentElement;
    const body = doc.body;
    const bodyScrollsViewport = getComputedStyle(root).overflowX === 'visible';
    // Menu libraries set pointer-events: none on <body> while a menu is open.
    const pageIsInert = body && getComputedStyle(body).pointerEvents === 'none';

    const topLayer = [];
    const base = newLayer(0);

    function visit(el, parent, parentDisplay, context, layer, clips, parentOpacity) {
      const cs = getComputedStyle(el);
      const { display, position } = cs;
      const opacity = parentOpacity * cs.opacity;
      if (display === 'none' || opacity < 0.05) return;

      if (display === 'contents') {
        for (const child of childrenOf(el)) {
          visit(child, parent, parentDisplay, context, layer, clips, parentOpacity);
        }
        return;
      }
      if (!el.checkVisibility({ contentVisibilityAuto: true })) return;

      const positioned = position !== 'static';
      const outOfFlow = position === 'absolute' || position === 'fixed';
      const inTopLayer = outOfFlow && el.matches(':modal, :popover-open, :fullscreen');
      if (inTopLayer) clips = { flow: screen, absolute: screen, fixed: screen };

      // Paint order.
      const holdsFixed = isFixedContainer(cs);
      const usesZIndex = positioned || /flex|grid/.test(parentDisplay);
      const zIndex = usesZIndex && cs.zIndex !== 'auto' ? Number(cs.zIndex) : 0;
      if (inTopLayer) {
        context = layer = newLayer(0);
        topLayer.push(layer);
      } else if (el !== root && (holdsFixed || isStackingContext(cs, usesZIndex))) {
        const own = newLayer(zIndex);
        context.children.push(own);
        context = layer = own;
      } else if (positioned && el !== root) {
        // Painted as a unit, but its positioned descendants still sort with ours.
        layer = newLayer(0);
        context.children.push(layer);
      }

      // Visible part of the box.
      const clip = position === 'fixed' ? clips.fixed : position === 'absolute' ? clips.absolute : clips.flow;
      const box = toView(el.getBoundingClientRect());
      const rect = el === root ? screen : intersect(box, clip);
      let node = parent;
      if (isBigEnough(rect)) {
        const inline = display === 'inline';
        node = {
          el, parent, rect, inline,
          parts: null, paint: null, media: false, fades: false, text: null,
          through: outOfFlow && cs.pointerEvents === 'none' && !pageIsInert,
          hidden: cs.visibility !== 'visible',
          kids: 0, blockKids: 0,
        };
        if (inline) {
          const lines = el.getClientRects();
          if (lines.length > 1) node.parts = Array.from(lines, toView);
        }
        if (!node.hidden) describePaint(node, cs, opacity, screen, toView);
        layer.nodes.push(node);
        if (parent) {
          parent.kids++;
          if (!inline && !outOfFlow) parent.blockKids++;
        }
      }

      if (ATOMIC.has(el.localName)) {
        if (node !== parent && !node.hidden) layer.nodes.push(...insideAtomic(node, cs, box, clip));
        return;
      }

      // Clipping passed on to descendants.
      let inner = clip;
      const scrollsViewport = el === root || (el === body && bodyScrollsViewport);
      if (display !== 'inline' && !scrollsViewport) {
        const paintContained = /paint|strict|content/.test(cs.contain);
        const clipX = paintContained || cs.overflowX !== 'visible';
        const clipY = paintContained || cs.overflowY !== 'visible';
        if (clipX || clipY) {
          const pad = paddingBox(el, box);
          inner = intersect(clip, {
            left: clipX ? pad.left : -Infinity,
            right: clipX ? pad.right : Infinity,
            top: clipY ? pad.top : -Infinity,
            bottom: clipY ? pad.bottom : Infinity,
          });
        }
      }
      const childClips = {
        flow: inner,
        absolute: positioned || holdsFixed ? inner : clips.absolute,
        fixed: holdsFixed ? inner : clips.fixed,
      };
      for (const child of childrenOf(el)) {
        visit(child, node, display, context, layer, childClips, opacity);
      }
    }

    visit(root, frame, 'block', base, base, { flow: screen, absolute: screen, fixed: screen }, 1);

    const nodes = flatten(base);
    for (const layer of topLayer) nodes.push(...flatten(layer));
    return nodes;
  }

  function newLayer(z) {
    return { z, nodes: [], children: [] };
  }

  // Bottom to top: own box, negative z-index, content, then z-index 0 and up.
  function flatten(layer) {
    const children = layer.children.sort((a, b) => a.z - b.z); // stable: ties keep page order
    const [own, ...content] = layer.nodes;
    return [
      ...(own ? [own] : []),
      ...children.filter((c) => c.z < 0).flatMap(flatten),
      ...content,
      ...children.filter((c) => c.z >= 0).flatMap(flatten),
    ];
  }

  function childrenOf(el) {
    // Tested by namespace: elements of an iframe are not instances of our HTMLElement.
    const isHtml = el.namespaceURI === 'http://www.w3.org/1999/xhtml';
    const shadow = isHtml && chrome.dom.openOrClosedShadowRoot(el);
    if (shadow) return shadow.children;
    if (el.localName === 'slot') {
      const assigned = el.assignedElements();
      if (assigned.length) return assigned;
    }
    return el.children;
  }

  function isFixedContainer(cs) {
    return cs.transform !== 'none' || cs.translate !== 'none' || cs.scale !== 'none' ||
      cs.rotate !== 'none' || cs.perspective !== 'none' || cs.filter !== 'none' ||
      cs.backdropFilter !== 'none' || /paint|layout|strict|content/.test(cs.contain) ||
      /transform|translate|scale|rotate|perspective|filter/.test(cs.willChange);
  }

  function isStackingContext(cs, usesZIndex) {
    return cs.position === 'fixed' || cs.position === 'sticky' ||
      (usesZIndex && cs.zIndex !== 'auto') || cs.opacity !== '1' ||
      cs.isolation === 'isolate' || cs.mixBlendMode !== 'normal' ||
      cs.clipPath !== 'none' || cs.maskImage !== 'none' || /opacity/.test(cs.willChange);
  }

  // What the element itself puts on screen, children aside.
  function describePaint(node, cs, opacity, screen, toView) {
    const { el } = node;
    if (ATOMIC.has(el.localName)) {
      node.paint = 'solid';
      node.media = true;
      return;
    }

    let hasText = false;
    let text = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    for (const child of el.childNodes) {
      if (child.nodeType !== Node.TEXT_NODE || !/\S/.test(child.data)) continue;
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(child);
      const r = toView(range.getBoundingClientRect());
      hasText = true;
      text = {
        left: Math.min(text.left, r.left),
        top: Math.min(text.top, r.top),
        right: Math.max(text.right, r.right),
        bottom: Math.max(text.bottom, r.bottom),
      };
    }
    if (hasText) node.text = text;

    const image = cs.backgroundImage;
    const alpha = alphaOf(cs.backgroundColor) * opacity;
    if (cs.backgroundClip === 'text') return;
    if (image.includes('url(')) {
      node.paint = 'solid';
      node.media = !fillsScreen(node.rect, screen); // a page-wide picture is just the backdrop
    } else if (alpha >= (fillsScreen(node.rect, screen) ? 0.95 : SOLID) ||
        (alpha > 0.02 && cs.backdropFilter !== 'none' && !fillsScreen(node.rect, screen))) {
      // Dialog backdrops can be very dark and still show the page.
      node.paint = 'solid';
    } else if (image !== 'none') {
      const stops = image.match(/(?:rgba?|hsla?|color|oklab|oklch|lab|lch)\([^()]*\)/g) ?? [];
      node.fades = stops.some((stop) => alphaOf(stop) * opacity < SOLID);
      node.paint = node.fades ? 'tint' : 'solid';
    } else if (alpha > 0.02 || cs.boxShadow !== 'none' || hasBorder(cs)) {
      node.paint = 'tint';
    } else if (!hasText && !el.firstElementChild && drawsPseudo(el)) {
      // Icon fonts draw their glyph in ::before; anything larger is a decoration.
      node.paint = isIconSized(node.rect) ? 'solid' : 'tint';
    }
  }

  function hasBorder(cs) {
    return ['Top', 'Right', 'Bottom', 'Left'].some((side) =>
      cs[`border${side}Style`] !== 'none' && parseFloat(cs[`border${side}Width`]) > 0 &&
      alphaOf(cs[`border${side}Color`]) > 0.02);
  }

  function drawsPseudo(el) {
    return ['::before', '::after'].some((pseudo) => {
      const { content } = getComputedStyle(el, pseudo);
      return content !== 'none' && content !== 'normal';
    });
  }

  // Computed colors: rgb(1, 2, 3), rgba(1, 2, 3, 0.5) or color(srgb 1 1 1 / 0.5).
  function alphaOf(color) {
    const match = /\/\s*([\d.]+)(%?)\s*\)$/.exec(color) ?? /^rgba\(.*,\s*([\d.]+)(%?)\s*\)$/.exec(color);
    if (!match) return color === 'transparent' ? 0 : 1;
    return match[2] ? match[1] / 100 : Number(match[1]);
  }

  // Extra nodes inside replaced elements: the page in an iframe, or the picture itself
  // when object-fit leaves empty bars around it.
  function insideAtomic(node, cs, box, clip) {
    const { el } = node;
    const pad = (side) => parseFloat(cs[`padding${side}`]) + parseFloat(cs[`border${side}Width`]);
    const scaleX = (box.right - box.left) / el.offsetWidth || 1;
    const scaleY = (box.bottom - box.top) / el.offsetHeight || 1;
    const content = {
      left: box.left + pad('Left') * scaleX,
      top: box.top + pad('Top') * scaleY,
      right: box.right - pad('Right') * scaleX,
      bottom: box.bottom - pad('Bottom') * scaleY,
    };

    if (el.localName === 'iframe') {
      const doc = el.contentDocument; // null for another origin
      const visible = intersect(content, clip);
      if (!doc?.documentElement || !isBigEnough(visible)) return [];
      node.media = false;
      return recordDocument(doc, visible, node, (r) => ({
        left: content.left + r.left * scaleX,
        top: content.top + r.top * scaleY,
        right: content.left + r.right * scaleX,
        bottom: content.top + r.bottom * scaleY,
      }));
    }

    const picture = fittedRect(el, cs, content);
    if (!picture) return [];
    const rect = intersect(picture, clip);
    if (!isBigEnough(rect)) return [];
    node.media = false;
    node.paint = alphaOf(cs.backgroundColor) >= SOLID ? 'solid' : null;
    node.kids = 1;
    return [{ ...node, parent: node, rect, paint: 'solid', media: true, kids: 0 }];
  }

  // Where object-fit places the picture, or null when it fills the content box.
  function fittedRect(el, cs, content) {
    const naturalWidth = el.videoWidth || el.naturalWidth || (el.localName === 'canvas' && el.width);
    const naturalHeight = el.videoHeight || el.naturalHeight || (el.localName === 'canvas' && el.height);
    if (!naturalWidth || !naturalHeight || !/contain|scale-down|none/.test(cs.objectFit)) return null;

    const width = content.right - content.left;
    const height = content.bottom - content.top;
    const contain = Math.min(width / naturalWidth, height / naturalHeight);
    const scale = { contain, none: 1, 'scale-down': Math.min(contain, 1) }[cs.objectFit];
    const freeX = width - naturalWidth * scale;
    const freeY = height - naturalHeight * scale;
    if (freeX <= 2 && freeY <= 2) return null;

    const [x, y] = cs.objectPosition.split(' ');
    const offset = (value, free) => {
      const number = parseFloat(value);
      if (Number.isNaN(number)) return free / 2;
      return value.endsWith('%') ? (free * number) / 100 : number;
    };
    const left = content.left + offset(x, freeX);
    const top = content.top + offset(y, freeY);
    return intersect(content, {
      left, top, right: left + naturalWidth * scale, bottom: top + naturalHeight * scale,
    });
  }

  // Box inside borders and scrollbars. Client sizes ignore transforms, so a scaled
  // element falls back to its outer box.
  function paddingBox(el, box) {
    if (Math.abs(box.right - box.left - el.offsetWidth) < 1 &&
        Math.abs(box.bottom - box.top - el.offsetHeight) < 1) {
      const left = box.left + el.clientLeft;
      const top = box.top + el.clientTop;
      return { left, top, right: left + el.clientWidth, bottom: top + el.clientHeight };
    }
    return box;
  }

  // ------------------------------------------------------------ rectangles

  function intersect(a, b) {
    return {
      left: Math.max(a.left, b.left),
      top: Math.max(a.top, b.top),
      right: Math.min(a.right, b.right),
      bottom: Math.min(a.bottom, b.bottom),
    };
  }

  function contains(rect, x, y, margin = 0) {
    return x >= rect.left - margin && x < rect.right + margin &&
      y >= rect.top - margin && y < rect.bottom + margin;
  }

  const widthOf = (rect) => rect.right - rect.left;
  const heightOf = (rect) => rect.bottom - rect.top;
  const areaOf = (rect) => widthOf(rect) * heightOf(rect);
  const isBigEnough = (rect) => widthOf(rect) >= MIN_SIZE && heightOf(rect) >= MIN_SIZE;
  const isIconSized = (rect) => widthOf(rect) <= ICON_SIZE && heightOf(rect) <= ICON_SIZE;
  const fillsScreen = (rect, screen) =>
    widthOf(rect) >= widthOf(screen) * 0.9 && heightOf(rect) >= heightOf(screen) * 0.9;

  // Tight on purpose: among tiny elements, one pixel is a level of its own.
  function looksSame(a, b, margin = 0.5) {
    return ['left', 'top', 'right', 'bottom'].every((side) => Math.abs(a[side] - b[side]) <= margin);
  }

  // --------------------------------------------------------------- picking
  //
  // Picks what the eye sees under the pointer, which is often not the topmost box:
  // players and cards are covered by transparent layers that only catch clicks.

  // Returns the selections available at a point, smallest first, and the index of the
  // best one. The rest are what the wheel steps through.
  function pickAt(recorded, x, y) {
    const picked = pickElement(recorded, x, y);
    const surface = recorded.surfaces?.find(({ rect, pieces }) => pieces && contains(rect, x, y));
    const pieces = surface?.pieces.filter(({ rect }) => contains(rect, x, y));
    if (!pieces?.length) return picked;

    const element = picked.chain[picked.best];
    const piece = surface.isApp && isBackdrop(element, surface, x, y) ? pickPiece(pieces) : null;
    const best = piece ?? element;
    const chain = [best];
    for (const node of [...picked.chain, ...pieces]) {
      if (!chain.some((other) => looksSame(other.rect, node.rect, node.el ? 0.5 : 1.5))) chain.push(node);
    }
    chain.sort((a, b) => areaOf(a.rect) - areaOf(b.rect));
    return { chain, best: chain.indexOf(best) };
  }

  // Whether an element is just what a canvas app is drawn on, rather than a real part of
  // it such as a text field or an embedded video.
  function isBackdrop(node, surface, x, y) {
    if (!node || node === surface.node || node.el.localName === 'canvas' || isInside(surface.node, node)) return true;
    if (areaOf(node.rect) >= areaOf(surface.rect) * 0.5) return true;
    return !node.media && !hasTextAt(node, x, y) && node.kids > 0;
  }

  // Same preferences as for elements: a small control whole, then the text or picture under
  // the pointer, then the card around it.
  function pickPiece(pieces) {
    const bySize = [...pieces].sort((a, b) => areaOf(a.rect) - areaOf(b.rect));
    const box = bySize.find(({ kind }) => kind === 'box');
    if (box?.unit) return box;
    const isWithin = ({ rect }) => !box || areaOf(rect) <= areaOf(box.rect);
    const label = bySize.find(({ kind, unit }) => kind === 'row' && unit);
    if (label && isWithin(label)) return label;
    const text = bySize.findLast(({ kind }) => kind === 'text'); // the paragraph, not the line
    const image = bySize.find(({ kind }) => kind === 'image');
    const [content] = [text, image].filter((piece) => piece && isWithin(piece))
      .sort((a, b) => areaOf(a.rect) - areaOf(b.rect));
    return content ?? box ?? null;
  }

  function pickElement({ nodes, screen }, x, y) {
    const stack = nodes.filter((node) => !node.hidden && contains(node.rect, x, y) &&
      (!node.parts || node.parts.some((part) => contains(part, x, y)))).reverse();
    if (!stack.length) return { chain: [], best: 0 };

    const best = preferUnit(findVisible(stack, x, y, screen), x, y);

    const options = new Set(stack.filter((node) => roleAt(node, x, y, screen)));
    for (let node = best; node; node = node.parent) {
      if (!node.hidden && contains(node.rect, x, y)) options.add(node);
    }
    options.delete(best);
    // Of several boxes with the same outline, keep one that draws something.
    const chain = [best];
    for (const node of [...options].sort((a, b) => Boolean(b.paint) - Boolean(a.paint))) {
      if (!chain.some((other) => looksSame(other.rect, node.rect))) chain.push(node);
    }
    chain.sort((a, b) => areaOf(a.rect) - areaOf(b.rect));
    return { chain, best: chain.indexOf(best) };
  }

  // 'solid' hides what is below, 'tint' lets it show, 'box' is an invisible container,
  // null is not worth offering.
  function roleAt(node, x, y, screen) {
    if (hasTextAt(node, x, y)) return 'solid';
    // Click-through layers are often pure decoration (noise, glows, particles), but
    // pictures can be click-through too: TikTok draws its video on such a canvas.
    if (node.through && (node.paint !== 'solid' || fillsScreen(node.rect, screen))) return null;
    if (node.paint) return node.paint;
    return node.kids || node.text ? 'box' : null;
  }

  function hasTextAt(node, x, y) {
    return node.text !== null && contains(node.text, x, y, 3);
  }

  function findVisible(stack, x, y, screen) {
    const tints = [];
    let seen = null;
    for (const node of stack) {
      const role = roleAt(node, x, y, screen);
      if (role === 'tint') tints.push(node);
      if (role === 'solid') {
        seen = node;
        break;
      }
    }
    seen ??= stack.at(-1);
    seen = tints.find((tint) => !isScrim(tint, seen, screen)) ?? seen;
    if (seen.media || hasTextAt(seen, x, y)) return seen;

    // On an empty spot of a background: the tightest container laid out over it. Going by
    // paint order, not ancestry, because a background is often a separate layer.
    let tightest = seen;
    for (const node of stack.slice(0, stack.indexOf(seen))) {
      if (roleAt(node, x, y, screen) === 'box' && areaOf(node.rect) < areaOf(tightest.rect)) {
        tightest = node;
      }
    }
    return tightest;
  }

  // A see-through layer that shades what is below it, rather than a thing of its own
  // such as a translucent button.
  function isScrim(tint, below, screen) {
    if (fillsScreen(tint.rect, screen)) return true;
    if (fillsScreen(below.rect, screen) && !below.media) return false;
    if (!below.media && isInside(tint, below)) return false;
    const shared = intersect(tint.rect, below.rect);
    return widthOf(shared) >= widthOf(below.rect) * 0.6 &&
      (tint.fades || heightOf(shared) >= heightOf(below.rect) * 0.5);
  }

  function isInside(node, ancestor) {
    for (let next = node.parent; next; next = next.parent) if (next === ancestor) return true;
    return false;
  }

  // Words, icons and padding belong to something: take the whole button or paragraph.
  // Pictures larger than an icon, such as an avatar in a row, stay on their own.
  function preferUnit(node, x, y) {
    const { rect } = node;
    if (node.media && Math.min(widthOf(rect), heightOf(rect)) > ICON_SIZE) return node;
    for (let next = node; next && heightOf(next.rect) <= CONTROL_HEIGHT; next = next.parent) {
      if (!next.inline && next.el.matches(CONTROLS) && contains(next.rect, x, y)) return next;
    }
    let unit = node;
    while (unit.inline && !unit.paint && PHRASING.has(unit.el.localName) && unit.parent?.blockKids === 0) {
      unit = unit.parent;
    }
    return unit;
  }

  const PIECE_NAMES = { box: 'khung', text: 'chữ', image: 'hình', row: 'hàng', group: 'nhóm' };

  function describe({ el, kind }) {
    if (!el) return PIECE_NAMES[kind];
    const id = el.id ? `#${el.id}` : '';
    const classes = Array.from(el.classList).slice(0, 2).map((name) => `.${name}`).join('');
    return el.localName + id + classes;
  }

  // -------------------------------------------------------------- overlay

  const STYLES = `
    dialog {
      position: fixed; inset: 0; box-sizing: border-box;
      width: 100vw; height: 100vh; max-width: none; max-height: none;
      margin: 0; padding: 0; border: 0; outline: 0; overflow: hidden;
      background: none; color: #fff; cursor: crosshair;
      font: 12px/1.4 system-ui, sans-serif;
      user-select: none; touch-action: none;
    }
    dialog::backdrop { background: none; }
    .stage { position: absolute; overflow: hidden; }
    canvas { position: absolute; left: 0; top: 0; display: block; }
    .box {
      position: absolute; pointer-events: none;
      box-shadow: 0 0 0 100vmax rgb(0 0 0 / var(--dim));
      animation: dim .12s ease-out;
    }
    .box.on { outline: 2px solid #4c9ffe; outline-offset: -1px; }
    @keyframes dim { from { box-shadow: 0 0 0 100vmax rgb(0 0 0 / 0); } }
    .label, .hint, .toast {
      padding: 3px 8px; border-radius: 5px; background: #16181d; color: #fff;
      box-shadow: 0 1px 6px rgb(0 0 0 / .35); pointer-events: none; white-space: nowrap;
    }
    .label {
      position: absolute; display: flex; gap: 8px; box-sizing: border-box; max-width: 100%;
    }
    .label[hidden] { display: none; }
    .label .name { overflow: hidden; text-overflow: ellipsis; color: #9cc9ff; }
    .label .size { flex: none; font-variant-numeric: tabular-nums; }
    .hint {
      position: absolute; bottom: 20px; left: 50%; translate: -50%; padding: 6px 12px;
      animation: leave .3s 3.5s forwards;
    }
    @keyframes leave { to { opacity: 0; } }
    .toast {
      position: fixed; inset: auto auto 28px 50%; translate: -50%; margin: 0; border: 0;
      padding: 8px 14px; font: 13px/1.4 system-ui, sans-serif;
      box-sizing: border-box; max-width: 90vw; overflow: hidden; text-overflow: ellipsis;
    }
    .clipboard {
      position: absolute; left: 0; top: 0; width: 1px; height: 1px; border: 0; opacity: 0;
    }
  `;

  function make(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }

  // A closed shadow root keeps page styles and scripts away from our UI.
  function mountHost() {
    const host = document.createElement('div');
    host.style.cssText = 'all: initial !important; position: fixed !important;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(STYLES);
    shadow.adoptedStyleSheets = [sheet];
    document.documentElement.append(host);
    return { host, shadow };
  }

  function showToast(text) {
    toast?.remove();
    const { host, shadow } = mountHost();
    const message = make('div', 'toast', text);
    message.popover = 'manual';
    shadow.append(message);
    message.showPopover();
    const timer = setTimeout(remove, TOAST_MS);
    function remove() {
      clearTimeout(timer);
      host.remove();
      toast = null;
    }
    toast = { remove };
  }

  function openOverlay(bitmap, recorded, settings) {
    const { view, screen } = recorded;
    const scale = imageScale(bitmap, view);
    const { host, shadow } = mountHost();

    // showModal() puts us above everything, including the page's own open dialogs.
    const dialog = make('dialog');
    dialog.style.setProperty('--dim', settings.dim / 100);
    const stage = make('div', 'stage');
    stage.style.cssText =
      `left:${view.left}px; top:${view.top}px; width:${view.width}px; height:${view.height}px`;
    const canvas = make('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.style.width = `${bitmap.width / scale}px`;
    canvas.style.height = `${bitmap.height / scale}px`;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const box = make('div', 'box');
    const label = make('div', 'label');
    const name = make('span', 'name');
    const size = make('span', 'size');
    label.append(name, size);
    stage.append(canvas, box, label);
    if (settings.showHint) {
      stage.append(make('div', 'hint',
        'Click: chụp phần tử  ·  Kéo: chọn vùng  ·  Lăn chuột: rộng ra / hẹp lại  ·  Esc: thoát'));
    }
    dialog.append(stage);
    shadow.append(dialog);

    let chain = []; // selections at the pointer, smallest first
    let level = 0;
    let pinned = null; // rect chosen with the wheel, kept while the pointer stays inside
    let region = null; // set while dragging a free selection
    let press = null;
    let scrolled = 0;
    let busy = false;
    let pointer = null;

    const currentRect = () => region ?? chain[level]?.rect ?? null;

    function render() {
      const rect = currentRect();
      box.classList.toggle('on', Boolean(rect));
      label.hidden = !rect;
      // Snapped to physical pixels, so the bright area is exactly what gets captured.
      const px = rect ? toPixels(rect, scale, bitmap) : { x: 0, y: 0, width: 0, height: 0 };
      box.style.left = `${px.x / scale}px`;
      box.style.top = `${px.y / scale}px`;
      box.style.width = `${px.width / scale}px`;
      box.style.height = `${px.height / scale}px`;
      if (!rect) return;

      name.textContent = region ? '' : describe(chain[level]);
      name.hidden = Boolean(region);
      size.textContent = `${px.width} × ${px.height}`;
      const gap = 6;
      const { offsetWidth: width, offsetHeight: height } = label;
      let top = rect.top - height - gap;
      if (top < 0) top = rect.bottom + gap;
      if (top + height > view.height) top = Math.max(rect.top, 0) + gap;
      label.style.top = `${top}px`;
      label.style.left = `${Math.max(0, Math.min(rect.left, view.width - width))}px`;
    }

    async function recognise(surface) {
      surface.pieces = []; // started
      const px = toPixels(surface.rect, scale, bitmap);
      if (!px.width || !px.height) return;
      const context = crop(bitmap, px).getContext('2d');
      const image = context.getImageData(0, 0, px.width, px.height, { colorSpace: 'srgb' });
      const rest = async () => {
        await new Promise((done) => setTimeout(done));
        if (overlay !== api) throw new DOMException('Closed', 'AbortError');
      };
      const found = await globalThis.__layoutShotPixels.findPieces(image, scale, rest);
      surface.pieces = found.map(({ kind, unit, rect }) => ({ kind, unit, rect: {
        left: (rect.left + px.x) / scale,
        top: (rect.top + px.y) / scale,
        right: (rect.right + px.x) / scale,
        bottom: (rect.bottom + px.y) / scale,
      } }));
      if (pointer && !press && !busy) hover(pointer.x, pointer.y);
    }

    function recogniseIfNeeded(surface) {
      if (surface.pieces) return;
      recognise(surface).catch((error) => {
        if (error.name !== 'AbortError') console.error('Akio Chrome Screenshot:', error);
      });
    }

    function hover(x, y) {
      for (const surface of recorded.surfaces) if (contains(surface.rect, x, y)) recogniseIfNeeded(surface);
      const { chain: options, best } = pickAt(recorded, x, y);
      const kept = pinned ? options.findIndex((node) => looksSame(node.rect, pinned)) : -1;
      if (kept < 0) pinned = null;
      chain = options;
      level = kept < 0 ? best : kept;
      render();
    }

    function widen(step) {
      if (region || !chain.length) return;
      level = Math.min(Math.max(level + step, 0), chain.length - 1);
      pinned = chain[level].rect;
      render();
    }

    async function finish() {
      const rect = currentRect();
      if (!rect || busy) return;
      const px = toPixels(rect, scale, bitmap);
      if (!px.width || !px.height) return;
      busy = true;
      const image = crop(bitmap, px);
      const wantsCopy = settings.output !== 'file';
      const wantsFile = settings.output !== 'clipboard';

      // Copying needs the overlay: it holds the focus the clipboard asks for.
      let copied = false;
      if (wantsCopy) {
        try {
          await copyPng(await encode(image, 'png'), dialog);
          copied = true;
        } catch (error) {
          console.error('Akio Chrome Screenshot:', error);
          if (!wantsFile) {
            showToast('Không chép được ảnh: trang này có thể đang chặn clipboard');
            busy = false;
            region = null;
            render();
            return;
          }
        }
      }
      close();
      if (!wantsFile) return showToast(`Đã chép ảnh ${px.width} × ${px.height} px`);

      try {
        const name = await saveImage(image, settings);
        if (wantsCopy && !copied) showToast('Không chép được vào clipboard, chỉ lưu file');
        else if (name) showToast(`${copied ? 'Đã chép và lưu' : 'Đã lưu'} ${name}`);
        else if (copied) showToast(`Đã chép ảnh ${px.width} × ${px.height} px`);
      } catch (error) {
        console.error('Akio Chrome Screenshot:', error);
        showToast(copied ? 'Đã chép ảnh, nhưng không lưu được file' : 'Không lưu được file');
      }
    }

    function close() {
      if (overlay !== api) return;
      overlay = null;
      dialog.close();
      host.remove();
      bitmap.close();
    }

    const at = (event) => ({ x: event.clientX - view.left, y: event.clientY - view.top });

    function onMove(event) {
      if (busy) return;
      const { x, y } = at(event);
      pointer = { x, y };
      if (!press) return hover(x, y);
      if (!region && Math.hypot(x - press.x, y - press.y) < DRAG_THRESHOLD) return;
      region = intersect(screen, {
        left: Math.min(x, press.x),
        top: Math.min(y, press.y),
        right: Math.max(x, press.x),
        bottom: Math.max(y, press.y),
      });
      render();
    }

    function onKey(event) {
      const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
      // Swallow typing and scroll keys, but leave browser shortcuts working.
      if (plain && !/^F\d+$/.test(event.key)) event.preventDefault();
      if (event.key === 'Escape') close();
      else if (event.key === 'Enter') finish();
      else if (event.key === 'ArrowUp') widen(1);
      else if (event.key === 'ArrowDown') widen(-1);
    }

    dialog.addEventListener('pointerenter', onMove);
    dialog.addEventListener('pointermove', onMove);
    dialog.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || busy) return;
      dialog.setPointerCapture(event.pointerId);
      onMove(event);
      press = at(event);
    });
    dialog.addEventListener('pointerup', (event) => {
      if (event.button !== 0 || !press) return;
      press = null;
      finish();
    });
    dialog.addEventListener('pointercancel', () => {
      press = region = null;
      render();
    });
    dialog.addEventListener('wheel', (event) => {
      event.preventDefault();
      scrolled += event.deltaY;
      if (Math.abs(scrolled) < 50) return; // touchpads send many tiny steps
      widen(scrolled < 0 ? 1 : -1);
      scrolled = 0;
    }, { passive: false });
    dialog.addEventListener('keydown', onKey);
    dialog.addEventListener('contextmenu', (event) => event.preventDefault());
    dialog.addEventListener('close', close);

    // Keep the page's own handlers from reacting to what happens in the overlay.
    for (const type of ['pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup',
      'mousemove', 'click', 'dblclick', 'contextmenu', 'wheel', 'keydown', 'keyup', 'keypress']) {
      dialog.addEventListener(type, (event) => event.stopPropagation());
    }

    const api = { close };
    render();
    dialog.showModal();
    // After this function returns and the overlay is registered.
    setTimeout(() => recorded.surfaces.filter(({ isApp }) => isApp).forEach(recogniseIfNeeded));
    return api;
  }

  globalThis.__layoutShot = { trigger };
  return trigger();
})();
