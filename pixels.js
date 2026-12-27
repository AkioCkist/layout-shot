// Finds the parts of an interface that is drawn on a <canvas>, such as a Flutter app.
// There are no elements to ask there, so cards, buttons, text and icons are recognised
// in the frozen image itself.
(() => {
  if (globalThis.__layoutShotPixels) return;

  // Largest channel difference between neighbouring pixels (0 to 255).
  const FLAT = 2; // still the same surface; lets gradients through
  const EDGE = 7; // side of a card, however faint
  const INK = 26; // outline of a letter or an icon

  // image: ImageData. scale: its pixels per CSS pixel. rest: awaited between steps so the
  // overlay stays responsive. Resolves to { kind, rect, unit } with rect in image pixels:
  //   box    card, button, field, panel     text   line or paragraph
  //   image  icon or illustration           row    things side by side on one line
  //   group  lines that belong together
  // unit: best taken whole, such as a button with its label or an icon with its text.
  async function findPieces(image, scale, rest = () => {}) {
    const { width, height } = image;
    const css = (length) => length * scale;
    const { across, down } = differences(image);
    await rest();

    const fills = components(width, height, flatRuns(across, width), (y, from, to) => {
      const row = (y - 1) * width;
      for (let x = from; x < to; x++) if (down[row + x] <= FLAT) return true;
      return false;
    });
    await rest();
    const lines = lineCounter(across, down, width, height);
    await rest();

    const minSide = css(14);
    const candidates = [];
    const small = []; // buttons and badges, or letters of a large title
    for (const fill of fills) {
      const w = fill.right - fill.left;
      const h = fill.bottom - fill.top;
      if (w < minSide || h < minSide || (w > width * 0.98 && h > height * 0.98)) continue;
      if (!isShape(fill, css)) continue;
      const box = withBorder(fill, lines, css(2));
      if (h > css(64)) candidates.push(box);
      else small.push({ ...box, share: fill.area / (w * h) });
    }
    candidates.push(...framedBoxes(down, lines, width, height, css));
    await rest();
    candidates.push(...panels(lines, width, height, css));
    await rest();

    let marks = inkMarks(across, down, width, height, css);
    await rest();
    const words = findWords(marks.filter((mark) => !isContour(mark, css)), css);
    candidates.push(...small.filter((box) => !isLetter(box, words, marks, css)));
    let boxes = distinct(candidates, css(2.5));
    marks = marks.filter((mark) => !boxes.some((box) => holds(box, mark, 3) && holds(mark, box, css(4))));
    await rest();

    const { pieces: content, texts } = groupContent(marks, boxes, lines, image, css);
    // Small empty rectangles with detail all around are part of a picture.
    boxes = boxes.filter((box) => Math.min(widthOf(box), heightOf(box)) >= css(80) ||
      content.some(({ rect }) => holds(box, rect, 0)) || isQuiet(lines, box, css));
    const isUnit = (box) => heightOf(box) <= css(64) && (texts.get(box) ?? 0) <= 1;
    return [...boxes.map((rect) => ({ kind: 'box', rect, unit: isUnit(rect) })), ...content];
  }

  // ---------------------------------------------------------- measurements

  // across[i]: difference with the pixel to the right; down[i]: with the one below.
  function differences({ data, width, height }) {
    const across = new Uint8Array(width * height);
    const down = new Uint8Array(width * height);
    const stride = width * 4;
    for (let y = 0, i = 0, p = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++, p += 4) {
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];
        if (x + 1 < width) {
          const dr = Math.abs(r - data[p + 4]);
          const dg = Math.abs(g - data[p + 5]);
          const db = Math.abs(b - data[p + 6]);
          across[i] = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
        }
        if (y + 1 < height) {
          const q = p + stride;
          const dr = Math.abs(r - data[q]);
          const dg = Math.abs(g - data[q + 1]);
          const db = Math.abs(b - data[q + 2]);
          down[i] = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
        }
      }
    }
    return { across, down };
  }

  // How much of a straight line between two pixels is an edge, from running totals.
  // vertical(x, ...) is the line right of column x, horizontal(y, ...) the one below row y.
  // The rim of the image counts as an edge.
  function lineCounter(across, down, width, height) {
    const columns = new Uint16Array(width * (height + 1));
    const rows = new Uint16Array((width + 1) * height);
    for (let y = 0, i = 0; y < height; y++) {
      let total = 0;
      const row = y * (width + 1);
      for (let x = 0; x < width; x++, i++) {
        columns[i + width] = columns[i] + (across[i] >= EDGE ? 1 : 0);
        total += down[i] >= EDGE ? 1 : 0;
        rows[row + x + 1] = total;
      }
    }
    return {
      width,
      height,
      vertical(x, top, bottom) {
        if (x < 0 || x >= width - 1) return 1;
        return bottom > top ? (columns[bottom * width + x] - columns[top * width + x]) / (bottom - top) : 0;
      },
      horizontal(y, left, right) {
        if (y < 0 || y >= height - 1) return 1;
        const row = y * (width + 1);
        return right > left ? (rows[row + right] - rows[row + left]) / (right - left) : 0;
      },
    };
  }

  // Connected areas, built from horizontal runs. runsOf(y, emit) lists the runs of a row;
  // touches(y, from, to) tells whether a run connects to the one above between two columns.
  function components(width, height, runsOf, touches) {
    let parents = new Int32Array(1 << 16);
    let left = new Int32Array(1 << 16);
    let right = new Int32Array(1 << 16);
    const rowStart = new Int32Array(height + 1);
    let count = 0;
    const grow = (array) => {
      const larger = new Int32Array(array.length * 2);
      larger.set(array);
      return larger;
    };
    const find = (i) => {
      while (parents[i] !== i) i = parents[i] = parents[parents[i]];
      return i;
    };
    const emit = (from, to) => {
      if (count === parents.length) {
        parents = grow(parents);
        left = grow(left);
        right = grow(right);
      }
      parents[count] = count;
      left[count] = from;
      right[count++] = to;
    };

    for (let y = 0; y < height; y++) {
      rowStart[y] = count;
      runsOf(y, emit);
      if (!y) continue;
      let above = rowStart[y - 1];
      const aboveEnd = rowStart[y];
      for (let run = aboveEnd; run < count; run++) {
        while (above < aboveEnd && right[above] <= left[run]) above++;
        for (let other = above; other < aboveEnd && left[other] < right[run]; other++) {
          const a = find(run);
          const b = find(other);
          if (a !== b && touches(y, Math.max(left[run], left[other]), Math.min(right[run], right[other]))) {
            parents[Math.max(a, b)] = Math.min(a, b);
          }
        }
      }
    }
    rowStart[height] = count;

    // area: pixels; span: pixels counting the holes between the outermost ones of a row.
    const found = new Map();
    for (let y = 0; y < height; y++) {
      for (let run = rowStart[y]; run < rowStart[y + 1]; run++) {
        const root = find(run);
        let part = found.get(root);
        if (!part) {
          part = { left: width, top: y, right: 0, bottom: 0, area: 0, span: 0, rowLeft: 0, rowRight: 0 };
          found.set(root, part);
        }
        if (part.bottom !== y + 1) {
          part.span += part.rowRight - part.rowLeft;
          part.rowLeft = left[run];
          part.bottom = y + 1;
        }
        part.rowRight = right[run];
        part.area += right[run] - left[run];
        if (left[run] < part.left) part.left = left[run];
        if (right[run] > part.right) part.right = right[run];
      }
    }
    const parts = [...found.values()];
    for (const part of parts) {
      part.span += part.rowRight - part.rowLeft;
      part.onLeft = part.onRight = part.onTop = part.onBottom = 0;
    }
    // How much of each side of its bounding box a part touches, in pixels.
    for (let y = 0; y < height; y++) {
      for (let run = rowStart[y]; run < rowStart[y + 1]; run++) {
        const part = found.get(find(run));
        const length = right[run] - left[run];
        if (left[run] <= part.left + 1) part.onLeft++;
        if (right[run] >= part.right - 1) part.onRight++;
        if (y <= part.top + 1) part.onTop += length / 2;
        if (y >= part.bottom - 2) part.onBottom += length / 2;
      }
    }
    return parts;
  }

  // Runs of one surface. Very short ones are letters and texture, never a card.
  function flatRuns(across, width) {
    return (y, emit) => {
      const row = y * width;
      let start = 0;
      for (let x = 0; x < width; x++) {
        if (x + 1 < width && across[row + x] <= FLAT) continue;
        if (x + 1 - start >= 3) emit(start, x + 1);
        start = x + 1;
      }
    };
  }

  // ----------------------------------------------------------------- boxes

  // Whether a surface is a rectangle, also with rounded corners or with something lying over
  // one side, a circle or a pill. Pictures are full of patches that are none of these.
  function isShape(fill, css) {
    const w = fill.right - fill.left;
    const h = fill.bottom - fill.top;
    const filled = fill.span / (w * h);
    // The corners of a small button take up most of its sides.
    const enough = Math.min(w, h) <= css(64) ? 0.2 : 0.4;
    const straight = [fill.onLeft / h, fill.onRight / h, fill.onTop / w, fill.onBottom / w]
      .filter((share) => share >= enough).length;
    if (filled >= 0.9 && fill.area > w * h * 0.25) {
      if (straight === 4 || (straight === 3 && Math.min(w, h) >= css(80))) return true;
    }
    const pill = 1 - (0.2146 * Math.min(w, h)) / Math.max(w, h);
    return Math.abs(filled - pill) < 0.035;
  }

  // Thick letters are surfaces too. They stand in a word, and unlike buttons they have
  // nothing inside and leave part of their box empty.
  function isLetter(box, words, marks, css) {
    if (box.share >= 0.93) return false;
    const inner = marks.some((mark) => holds(box, mark, -css(3)));
    if (inner && box.share >= 0.55) return false;
    return words.some(({ count, rect }) => count >= 2 && holds(rect, box, css(2)) &&
      heightOf(rect) < heightOf(box) * 2.4 && widthOf(rect) > widthOf(box) * 1.8);
  }

  // A rectangle plus the border drawn around it, up to `reach` pixels wide.
  function withBorder(fill, lines, reach) {
    const inX = Math.round((fill.right - fill.left) / 4);
    const inY = Math.round((fill.bottom - fill.top) / 4);
    const rows = [fill.top + inY, fill.bottom - inY];
    const columns = [fill.left + inX, fill.right - inX];
    const widen = (edgeAt) => {
      let step = 1;
      while (step <= reach && !(edgeAt(step) >= 0.9)) step++;
      if (step > reach) return 0;
      while (step + 1 <= reach && edgeAt(step + 1) >= 0.9) step++;
      return step;
    };
    const limit = { left: 0, top: 0, right: lines.width, bottom: lines.height };
    return intersect(limit, {
      left: fill.left - widen((step) => fill.left - step > 0 && lines.vertical(fill.left - step - 1, ...rows)),
      right: fill.right + widen((step) => fill.right + step < lines.width && lines.vertical(fill.right + step - 1, ...rows)),
      top: fill.top - widen((step) => fill.top - step > 0 && lines.horizontal(fill.top - step - 1, ...columns)),
      bottom: fill.bottom + widen((step) => fill.bottom + step < lines.height && lines.horizontal(fill.bottom + step - 1, ...columns)),
    });
  }

  // Rectangles recognised by their four straight sides, whatever is drawn inside:
  // pictures, textured cards. Corners may be rounded.
  function framedBoxes(down, lines, width, height, css) {
    const minLength = css(36);
    const maxRadius = Math.round(css(32));
    const step = Math.max(4, Math.round(css(8)));
    const sides = [];
    for (let y = 0; y < height - 1; y++) {
      const row = y * width;
      let start = -1;
      let last = -1;
      let strength = 0;
      for (let x = 0; x <= width; x++) {
        if (x < width && down[row + x] >= EDGE) {
          if (start < 0) {
            start = x;
            strength = 0;
          }
          strength += down[row + x];
          last = x;
        } else if (start >= 0 && (x === width || x - last > 2)) {
          if (last + 1 - start >= minLength) sides.push({ y: y + 1, left: start, right: last + 1, strength });
          start = -1;
        }
      }
    }
    // A soft edge spans a few rows: keep its strongest one.
    const near = (a, b, margin) => Math.abs(a.left - b.left) <= margin && Math.abs(a.right - b.right) <= margin;
    const strongest = sides.filter((side, i) => {
      for (const step of [-1, 1]) {
        for (let j = i + step; sides[j] && Math.abs(sides[j].y - side.y) <= 2; j += step) {
          if (near(side, sides[j], css(6)) && (sides[j].strength > side.strength ||
            (sides[j].strength === side.strength && step < 0))) return false;
        }
      }
      return true;
    });

    const boxes = [];
    strongest.sort((a, b) => a.left - b.left);
    for (let i = 0; i < strongest.length; i++) {
      for (let j = i + 1; j < strongest.length && strongest[j].left - strongest[i].left <= css(5); j++) {
        const [top, bottom] = strongest[i].y < strongest[j].y
          ? [strongest[i], strongest[j]] : [strongest[j], strongest[i]];
        if (bottom.y - top.y < css(16) || !near(top, bottom, css(5))) continue;
        const left = findSide(lines, Math.min(top.left, bottom.left), -1, top.y, bottom.y, maxRadius, step);
        if (left === null) continue;
        const right = findSide(lines, Math.max(top.right, bottom.right), 1, top.y, bottom.y, maxRadius, step);
        if (right === null) continue;
        const box = { left, top: top.y, right, bottom: bottom.y };
        if (hasCorners(lines, box, top, bottom, css) && standsOut(lines, box, css)) boxes.push(withBorder(box, lines, css(2)));
      }
    }
    // Dividers inside a card pair up in every combination: keep the rows and the whole.
    const sameColumn = (a, b) => a !== b && near(a, b, css(3));
    return boxes.filter((box) =>
      !boxes.some((other) => sameColumn(box, other) && holds(box, other, 1) && heightOf(other) < heightOf(box) - css(3)) ||
      !boxes.some((other) => sameColumn(box, other) && holds(other, box, 1) && heightOf(other) > heightOf(box) + css(3)));
  }

  // The vertical side next to the end of a horizontal one: as far out as its corner is
  // rounded. Returns the column where the side lies, or null.
  function findSide(lines, end, direction, top, bottom, maxRadius, step) {
    const furthest = Math.min(maxRadius, (bottom - top) / 2.5);
    for (let radius = -2; radius <= furthest; radius++) {
      const x = end + direction * radius;
      if (x < 0 || x > lines.width) break;
      const inset = Math.max(radius, 1) + 1;
      if (lines.vertical(x - 1, top + inset, bottom - inset) >= 0.88 &&
          isUnbroken(lines, x - 1, top + inset, bottom - inset, step)) return x;
    }
    return null;
  }

  // Where the sides stop well before the corner, the corner has to be an arc.
  function hasCorners(lines, box, top, bottom, css) {
    const reach = Math.ceil(css(2));
    const isArc = (x, y, radius, toRight, toBottom) => {
      if (radius <= css(6)) return true;
      const midX = Math.round(x + toRight * radius * 0.293);
      const midY = Math.round(y + toBottom * radius * 0.293);
      for (let row = Math.max(midY - reach, 0); row <= Math.min(midY + reach, lines.height - 1); row++) {
        if (lines.horizontal(row, Math.max(midX - reach, 0), Math.min(midX + reach, lines.width)) > 0) return true;
      }
      return false;
    };
    return isArc(box.left, box.top, top.left - box.left, 1, 1) &&
      isArc(box.right, box.top, box.right - top.right, -1, 1) &&
      isArc(box.left, box.bottom, bottom.left - box.left, 1, -1) &&
      isArc(box.right, box.bottom, box.right - bottom.right, -1, -1);
  }

  // In the middle of a detailed picture there are edges everywhere. A real side is calm
  // on at least one of its two flanks.
  function standsOut(lines, box, css) {
    const inX = Math.round(widthOf(box) / 5);
    const inY = Math.round(heightOf(box) / 5);
    const isCalm = (measure, at) => [-1, 1].some((direction) => {
      let busy = 0;
      for (const distance of [2, 3.5, 5]) {
        const value = measure(at + direction * Math.round(css(distance)));
        busy += value === 1 ? 0 : value; // 1 beyond the rim of the image
      }
      return busy <= 0.9;
    });
    const column = (x) => lines.vertical(x, box.top + inY, box.bottom - inY);
    const row = (y) => lines.horizontal(y, box.left + inX, box.right - inX);
    return isCalm(column, box.left - 1) && isCalm(column, box.right - 1) &&
      isCalm(row, box.top - 1) && isCalm(row, box.bottom - 1);
  }

  // False for the shared side of two cards stacked with some space between them.
  function isUnbroken(lines, x, top, bottom, step) {
    for (let y = top; y < bottom; y += step) {
      if (lines.vertical(x, y, Math.min(y + step, bottom)) < 0.34) return false;
    }
    return true;
  }

  // Areas split by lines that run across the whole image: sidebars, header bars.
  function panels(lines, width, height, css) {
    const cuts = (size, enough, supportAt) => {
      const found = [0];
      for (let at = 1; at < size; at++) {
        if (supportAt(at - 1) < enough) continue;
        if (at - found.at(-1) > css(3)) found.push(at);
      }
      found.push(size);
      return found;
    };
    const boxes = [];
    const columns = cuts(width, 0.8, (x) => lines.vertical(x, 0, height));
    for (let i = 1; i < columns.length; i++) {
      const [left, right] = [columns[i - 1], columns[i]];
      if (right - left < css(24)) continue;
      boxes.push({ left, top: 0, right, bottom: height });
      const rows = cuts(height, 0.96, (y) => lines.horizontal(y, left, right));
      for (let j = 1; j < rows.length; j++) {
        if (rows[j] - rows[j - 1] >= css(24)) boxes.push({ left, top: rows[j - 1], right, bottom: rows[j] });
      }
    }
    return boxes.filter((box) => areaOf(box) < width * height * 0.98);
  }

  // Merges boxes that are the same thing seen twice, such as a card with and without
  // its border, into the outer one.
  function distinct(boxes, margin) {
    const kept = [];
    for (const box of boxes.sort((a, b) => areaOf(b) - areaOf(a))) {
      if (!kept.some((other) => holds(other, box, 1) && holds(box, other, margin))) kept.push(box);
    }
    return kept;
  }

  // --------------------------------------------------------------- content

  // The outline of a card or a loose line in a picture, rather than a letter or an icon.
  const isContour = (mark, css) => Math.max(widthOf(mark), heightOf(mark)) > css(48) &&
    mark.area < widthOf(mark) * heightOf(mark) * 0.12;

  // Letters, icons and parts of pictures: connected strong edges.
  function inkMarks(across, down, width, height, css) {
    const isInk = (i, x) => across[i] >= INK || down[i] >= INK ||
      (x > 0 && across[i - 1] >= INK) || (i >= width && down[i - width] >= INK);
    const runs = (y, emit) => {
      const row = y * width;
      let start = -1;
      for (let x = 0; x < width; x++) {
        if (isInk(row + x, x)) {
          if (start < 0) start = x;
        } else if (start >= 0) {
          emit(start, x);
          start = -1;
        }
      }
      if (start >= 0) emit(start, width);
    };
    return components(width, height, runs, () => true).filter((mark) =>
      widthOf(mark) * heightOf(mark) >= css(1.5) ** 2);
  }

  function groupContent(marks, boxes, lines, image, css) {
    const bySize = [...boxes].sort((a, b) => areaOf(a) - areaOf(b));
    const screen = { left: 0, top: 0, right: lines.width, bottom: lines.height };
    const large = css(48);
    const inside = new Map(); // box -> the marks in it
    for (const mark of marks) {
      const box = bySize.find((candidate) => holds(candidate, mark, 1)) ?? screen;
      if (!inside.has(box)) inside.set(box, { letters: [], contours: [] });
      if (Math.min(widthOf(mark), heightOf(mark)) <= css(4) &&
          Math.max(widthOf(mark), heightOf(mark)) >= large) continue; // a divider
      const own = inside.get(box);
      // Marks at the very edge are pieces of the box's own outline.
      if (box !== screen && !holds(box, mark, -css(1.5))) continue;
      if (isContour(mark, css)) own.contours.push(mark);
      else own.letters.push(mark);
    }

    const pieces = [];
    const textsIn = new Map(); // box -> how many separate texts it holds
    for (const [box, { letters, contours }] of inside) {
      const words = [];
      const scraps = [...contours];
      for (const word of findWords(letters, css)) {
        if (widthOf(word.rect) < css(4) || heightOf(word.rect) < css(4)) continue;
        if (isQuiet(lines, word.rect, css)) words.push(word);
        else scraps.push(word.rect);
      }
      for (const word of words) {
        word.kind = isText(word, css) ? 'text' : 'image';
        word.color = colorOf(image, word.rect);
      }

      // What is left belongs to illustrations.
      const pictures = cluster(scraps, joinsPicture(css)).filter(({ rect }) =>
        Math.min(widthOf(rect), heightOf(rect)) >= css(20) && areaOf(rect) < areaOf(box) * 0.4 && isQuiet(lines, rect, css));

      const texts = words.filter((word) => word.kind === 'text');
      textsIn.set(box, texts.length);
      const paragraphs = cluster(texts.map(asMark), joinsParagraph(css));
      const rows = cluster(words.map(asMark), joinsRow(css));
      const groups = cluster(rows.map(asMark), joinsGroup(css));

      const add = (kind, rect, unit = false) => {
        // Letters flush with the edge of the image look cut off, so leave some air.
        const air = Math.round(Math.min(css(kind === 'image' ? 2 : 4), heightOf(rect) * 0.25));
        pieces.push({ kind, unit, rect: intersect(box, {
          left: rect.left - air, top: rect.top - air, right: rect.right + air, bottom: rect.bottom + air,
        }) });
      };
      for (const word of words) add(word.kind, word.rect);
      for (const picture of pictures) add('image', picture.rect);
      for (const paragraph of paragraphs) if (paragraph.parts > 1) add('text', paragraph.rect);
      for (const row of rows) {
        if (row.parts < 2) continue;
        const parts = words.filter((word) => holds(row.rect, word.rect, 0));
        const isLabel = heightOf(row.rect) <= css(40) && parts.filter((word) => word.kind === 'text').length === 1;
        add('row', row.rect, isLabel);
      }
      for (const group of groups) if (group.parts > 1) add('group', group.rect);
    }
    return { pieces, texts: textsIn };
  }

  // Whether there is calm background right around something. Fragments of a picture are
  // surrounded by more of it.
  function isQuiet(lines, rect, css) {
    const w = widthOf(rect);
    const h = heightOf(rect);
    return [1.5, 3, 4.5].some((distance) => {
      const away = Math.round(css(distance));
      const left = Math.max(rect.left - away, 0);
      const right = Math.min(rect.right + away, lines.width);
      const top = Math.max(rect.top - away, 0);
      const bottom = Math.min(rect.bottom + away, lines.height);
      const share = (value) => (value === 1 ? 0 : value); // the rim of the image
      const busy = (share(lines.horizontal(top - 1, left, right)) + share(lines.horizontal(bottom, left, right))) * w +
        (share(lines.vertical(left - 1, top, bottom)) + share(lines.vertical(right, top, bottom))) * h;
      return busy <= 0.2 * 2 * (w + h);
    });
  }

  const asMark = ({ rect, count, color }) => ({ ...rect, count, color });

  // Color of a text: the one furthest from what surrounds it.
  function colorOf({ data, width }, rect) {
    const start = (Math.max(rect.top - 1, 0) * width + Math.max(rect.left - 1, 0)) * 4;
    let furthest = -1;
    let color = null;
    for (let y = rect.top; y < rect.bottom; y++) {
      for (let p = (y * width + rect.left) * 4, end = p + widthOf(rect) * 4; p < end; p += 4) {
        const distance = Math.abs(data[p] - data[start]) + Math.abs(data[p + 1] - data[start + 1]) +
          Math.abs(data[p + 2] - data[start + 2]);
        if (distance > furthest) {
          furthest = distance;
          color = [data[p], data[p + 1], data[p + 2]];
        }
      }
    }
    return color;
  }

  const isSameColor = (a, b) => a.every((value, i) => Math.abs(value - b[i]) <= 48);

  // Letters may touch, so a word can be a single mark.
  const isText = ({ count, rect }, css) =>
    widthOf(rect) > heightOf(rect) * 1.25 && (count >= 2 || heightOf(rect) <= css(28));

  // Joins marks for which `joins` holds, directly or through others.
  function cluster(marks, joins, withAccents = false) {
    const sorted = [...marks].sort((a, b) => a.left - b.left);
    const parents = sorted.map((_, i) => i);
    const find = (i) => {
      while (parents[i] !== i) i = parents[i] = parents[parents[i]];
      return i;
    };
    const reach = joins.reach;
    const accents = new Map(); // dot, accent or comma -> [distance, its nearest letter]
    const joined = new Set();
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      for (let j = i + 1; j < sorted.length && sorted[j].left - a.right <= reach; j++) {
        const b = sorted[j];
        const [small, big, key, target] = heightOf(a) < heightOf(b) ? [a, b, i, j] : [b, a, j, i];
        const ratio = heightOf(small) / heightOf(big);
        const middle = (small.top + small.bottom) / 2;
        const isDash = middle > big.top + heightOf(big) * 0.3 && middle < big.bottom - heightOf(big) * 0.3;
        if ((!withAccents || ratio >= 0.45 || isDash) && joins(a, b)) {
          parents[find(j)] = find(i);
          if (ratio >= 0.45 || isDash) joined.add(i).add(j);
        } else if (withAccents && ratio < 0.75) {
          // Joined to one letter only, or it would tie two lines together.
          const besides = Math.max(gap(small.left, small.right, big.left, big.right), 0);
          const above = Math.max(gap(small.top, small.bottom, big.top, big.bottom), 0);
          const away = besides + above;
          if (besides <= heightOf(big) * 0.5 && above <= heightOf(big) * 0.4 && !(besides && above) &&
              away < (accents.get(key)?.[0] ?? Infinity)) accents.set(key, [away, target, ratio]);
        }
      }
    }
    for (const [key, [, target, ratio]] of accents) {
      if (ratio < 0.45 || !joined.has(key)) parents[find(key)] = find(target);
    }

    const found = new Map();
    sorted.forEach((mark, i) => {
      const root = find(i);
      const part = found.get(root);
      if (!part) {
        found.set(root, { count: mark.count ?? 1, parts: 1, color: mark.color, rect: { left: mark.left, top: mark.top, right: mark.right, bottom: mark.bottom } });
      } else {
        part.count += mark.count ?? 1;
        part.parts++;
        part.rect = unite(part.rect, mark);
      }
    });
    return [...found.values()];
  }

  // Letters to words, then words to lines: with its commas and accents in place, the
  // height of a word tells how wide a space may be.
  function findWords(marks, css) {
    const words = cluster(marks, joinsWord(css), true);
    const joins = (a, b) => {
      const [short, tall] = [heightOf(a), heightOf(b)].sort((x, y) => x - y);
      return short >= tall * 0.5 && overlap(a.top, a.bottom, b.top, b.bottom) >= short * 0.6 &&
        gap(a.left, a.right, b.left, b.right) <= Math.min(tall, css(60)) * 0.45;
    };
    joins.reach = css(27);
    return cluster(words.map(asMark), joins);
  }

  // Letters of a line: side by side, no further apart than a wide space.
  function joinsWord(css) {
    const joins = (a, b) => {
      const tall = Math.min(Math.max(heightOf(a), heightOf(b)), css(60));
      return overlap(a.top, a.bottom, b.top, b.bottom) >= Math.min(heightOf(a), heightOf(b)) * 0.45 &&
        gap(a.left, a.right, b.left, b.right) <= Math.max(tall * 0.54, css(3));
    };
    joins.reach = css(34);
    return joins;
  }

  // An icon and its label, or the two ends of a line.
  function joinsRow(css) {
    const joins = (a, b) => {
      const small = Math.min(heightOf(a), heightOf(b));
      return overlap(a.top, a.bottom, b.top, b.bottom) >= small * 0.6 &&
        Math.max(heightOf(a), heightOf(b)) <= Math.max(small * 3, css(28)) &&
        gap(a.left, a.right, b.left, b.right) <= css(18);
    };
    joins.reach = css(18);
    return joins;
  }

  function joinsPicture(css) {
    const joins = (a, b) => gap(a.top, a.bottom, b.top, b.bottom) <= css(5);
    joins.reach = css(5);
    return joins;
  }

  // Lines of one paragraph: same size and color, aligned, closely spaced.
  function joinsParagraph(css) {
    const joins = (a, b) => {
      const [short, tall] = [heightOf(a), heightOf(b)].sort((x, y) => x - y);
      const pitch = Math.abs(a.top + a.bottom - b.top - b.bottom) / 2;
      return isSameColor(a.color, b.color) && short >= tall * 0.62 && pitch >= tall * 0.6 && pitch <= tall * 1.65 &&
        overlap(a.left, a.right, b.left, b.right) > 0 && aligned(a, b, css(5));
    };
    joins.reach = 0;
    return joins;
  }

  // Lines of different sizes, such as a title and its subtitle.
  function joinsGroup(css) {
    const joins = (a, b) => {
      const tall = Math.min(Math.max(heightOf(a), heightOf(b)), css(48));
      return gap(a.top, a.bottom, b.top, b.bottom) <= Math.max(tall * 0.9, css(10)) &&
        overlap(a.left, a.right, b.left, b.right) > 0 && aligned(a, b, css(6));
    };
    joins.reach = 0;
    return joins;
  }

  const aligned = (a, b, margin) => Math.abs(a.left - b.left) <= margin ||
    Math.abs(a.right - b.right) <= margin || Math.abs(a.left + a.right - b.left - b.right) <= margin * 2;

  // ------------------------------------------------------------ rectangles

  const widthOf = (rect) => rect.right - rect.left;
  const heightOf = (rect) => rect.bottom - rect.top;
  const areaOf = (rect) => widthOf(rect) * heightOf(rect);
  const gap = (a1, a2, b1, b2) => Math.max(a1, b1) - Math.min(a2, b2);
  const overlap = (a1, a2, b1, b2) => Math.min(a2, b2) - Math.max(a1, b1);
  const holds = (outer, inner, margin) => inner.left >= outer.left - margin && inner.top >= outer.top - margin &&
    inner.right <= outer.right + margin && inner.bottom <= outer.bottom + margin;
  const intersect = (a, b) => ({
    left: Math.max(a.left, b.left), top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom),
  });
  const unite = (a, b) => ({
    left: Math.min(a.left, b.left), top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom),
  });

  globalThis.__layoutShotPixels = { findPieces };
})();
