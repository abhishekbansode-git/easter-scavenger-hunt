/**
 * Thin Pure-Canvas Display-List Player (v2 Frontend).
 * Contains ZERO cipher math, ZERO mapping solver logic, ZERO theme rules, and ZERO layout IP.
 * Replays compact JSON Canvas display lists emitted by the private Cloudflare Worker at any DPI.
 */
(function (global) {
  'use strict';

  const PX_W = 2480;
  const PX_H = 3508;
  const CARD_W = 480;
  const CARD_H = 480 * (PX_H / PX_W);
  const MAX_BORDER_CACHE = 4;

  const imageCache = new Map();
  const tintedMazeCache = new Map();
  let fontsPromise = null;

  function resolveAssetUrl(src) {
    const s = String(src || '');
    if (!s || /^data:|^blob:|^https?:\/\//i.test(s)) return s;
    const base = (global.APP_CONFIG && global.APP_CONFIG.ASSET_BASE_URL) ? String(global.APP_CONFIG.ASSET_BASE_URL) : '';
    return base ? (base.replace(/\/+$/, '') + '/' + s.replace(/^\/+/, '')) : s;
  }

  function isFullBleedBorderUrl(src) {
    const s = String(src || '');
    return s.includes('theme 1/border/') || s.includes('theme 3/border.') || s.includes('theme 4/border ');
  }

  function evictInactiveThemeBorders(activeThemeId) {
    const keep = parseInt(activeThemeId, 10) || 1;
    for (const key of Array.from(imageCache.keys())) {
      if (!isFullBleedBorderUrl(key)) continue;
      const isT1 = key.includes('theme 1/border/');
      const isT3 = key.includes('theme 3/border.');
      const isT4 = key.includes('theme 4/border ');
      if ((keep === 1 && !isT1) || (keep === 3 && !isT3) || (keep === 4 && !isT4) || keep === 2) {
        imageCache.delete(key);
      }
    }
  }

  function capBorderCache() {
    const borders = Array.from(imageCache.keys()).filter(isFullBleedBorderUrl);
    while (borders.length > MAX_BORDER_CACHE) {
      imageCache.delete(borders.shift());
    }
  }

  // A stalled connection never fails by itself, so give up when nothing has arrived for this long.
  // Slow connections are fine: every piece of data that arrives restarts the wait.
  const ASSET_TIMEOUT_MS = 60000;
  let lastDataAt = 0;

  async function readBlob(res) {
    if (!res.body || typeof res.body.getReader !== 'function') return res.blob();
    const reader = res.body.getReader();
    const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      lastDataAt = Date.now();
      chunks.push(value);
    }
    return new Blob(chunks, { type: res.headers.get('Content-Type') || '' });
  }

  function withTimeout(promise, ms, onTimeout) {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const check = () => {
        const idle = Date.now() - Math.max(startedAt, lastDataAt);
        if (idle < ms) {
          timer = setTimeout(check, ms - idle);
          return;
        }
        if (onTimeout) onTimeout();
        const err = new Error('Timed out');
        err.timedOut = true;
        reject(err);
      };
      let timer = setTimeout(check, ms);
      promise.then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); }
      );
    });
  }

  function loadImageViaElement(url, src, signal = null) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => {
        imageCache.delete(src);
        reject(new Error(`Failed to load image: ${src}`));
      };
      if (signal) {
        // Drop the stalled request, or the browser would reuse it when the buyer tries again.
        signal.addEventListener('abort', () => {
          img.onload = img.onerror = null;
          img.src = '';
          reject(new Error(`Stopped loading image: ${src}`));
        }, { once: true });
      }
      img.src = url;
    });
  }

  function loadImage(src) {
    const url = resolveAssetUrl(src);
    if (!url) return Promise.reject(new Error('Missing image src'));
    if (imageCache.has(src)) {
      const existing = imageCache.get(src);
      imageCache.delete(src);
      imageCache.set(src, existing);
      return existing;
    }
    const canUseBitmap = typeof createImageBitmap === 'function'
      && typeof fetch === 'function'
      && !/\.svg(?:[?#]|$)/i.test(url)
      && (typeof location === 'undefined' || location.protocol !== 'file:');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    const loading = canUseBitmap
      ? fetch(url, controller ? { signal: controller.signal } : undefined)
          .then(res => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return readBlob(res);
          })
          .then(blob => createImageBitmap(blob))
          .catch((err) => {
            if (timedOut) throw err;
            return loadImageViaElement(url, src, controller && controller.signal);
          })
      : loadImageViaElement(url, src, controller && controller.signal);
    const p = withTimeout(loading, ASSET_TIMEOUT_MS, () => {
      timedOut = true;
      if (imageCache.get(src) === p) imageCache.delete(src);
      if (controller) controller.abort();
    });
    imageCache.set(src, p);
    if (isFullBleedBorderUrl(src)) capBorderCache();
    return p;
  }

  const IMAGE_RETRY_DELAYS_MS = [400, 1200];

  async function loadImageWithRetry(src) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await loadImage(src);
      } catch (err) {
        if ((err && err.timedOut) || attempt >= IMAGE_RETRY_DELAYS_MS.length) {
          console.error('Image failed to load:', src, err);
          throw new Error("A picture didn't load. Please check your connection and try again.");
        }
        await new Promise(r => setTimeout(r, IMAGE_RETRY_DELAYS_MS[attempt]));
      }
    }
  }

  async function preloadAssets(list, concurrency = 6) {
    const unique = [...new Set((Array.isArray(list) ? list : []).filter(Boolean))];
    let i = 0;
    const worker = async () => {
      while (i < unique.length) {
        const src = unique[i++];
        try {
          await loadImage(src);
        } catch (err) {
          // Other failures are tried again when the card is drawn. A stalled picture has already waited long enough.
          if (err && err.timedOut) throw new Error("A picture didn't load. Please check your connection and try again.");
        }
      }
    };
    const count = Math.min(concurrency, unique.length);
    await Promise.all(Array.from({ length: count }, worker));
  }

  const REQUIRED_FONT_FILES = [
    { key: 'roboto', family: 'Roboto', url: 'assets/fonts/Roboto-Variable.woff2', descriptors: { weight: '300 900' } },
    { key: 'nunito', family: 'Nunito', url: 'assets/fonts/Nunito-Variable.woff2', descriptors: { weight: '400 700' } },
    { key: 'greatvibes', family: 'Great Vibes', url: 'assets/fonts/GreatVibes-Regular.woff2', descriptors: { weight: '400' } },
    { key: 'candy', family: 'Candy Christmas', url: 'assets/fonts/Candy Christmas.woff2', descriptors: { weight: '400' } },
    { key: 'franklin', family: 'Franklin Gothic Medium', url: 'assets/fonts/OPTIFranklinGothic-Medium.woff2', descriptors: { weight: '400 500' } },
    { key: 'bask400', family: 'Baskerville BT Roman', url: 'assets/fonts/Baskerville-Regular.woff2', descriptors: { weight: '400' } },
    { key: 'bask700', family: 'Baskerville BT Roman', url: 'assets/fonts/Baskerville-Bold.woff2', descriptors: { weight: '700' } },
    { key: 'comic', family: 'Comic Helvetic', url: 'assets/fonts/ComicHelvetic_Heavy.woff2', descriptors: { weight: '700 900' } }
  ];
  const verifiedFonts = new Set();

  async function ensureFontLoaded(entry) {
    if (verifiedFonts.has(entry.key)) return;
    const w = entry.descriptors.weight.split(' ')[0];
    const spec = `${w} 32px '${entry.family}'`;
    try {
      const loaded = await withTimeout(document.fonts.load(spec), ASSET_TIMEOUT_MS / 2);
      if (Array.isArray(loaded) && loaded.some(f => f.status === 'loaded')) {
        verifiedFonts.add(entry.key);
        return;
      }
    } catch (_) {}
    // Fallback for browsers that leave a failed CSS @font-face stuck in error state on retry:
    const buf = await withTimeout(fetch(resolveAssetUrl(entry.url)).then(res => {
      if (!res.ok) throw new Error(`HTTP ${res.status} loading font ${entry.url}`);
      return res.arrayBuffer();
    }), ASSET_TIMEOUT_MS / 2);
    const face = new FontFace(entry.family, buf, entry.descriptors);
    await face.load();
    document.fonts.add(face);
    verifiedFonts.add(entry.key);
  }

  async function loadAllFonts() {
    if (fontsPromise) return fontsPromise;
    fontsPromise = (async () => {
      if (!document.fonts || typeof document.fonts.load !== 'function') return;
      const results = await Promise.allSettled(REQUIRED_FONT_FILES.map(ensureFontLoaded));
      const failed = results.find(r => r.status === 'rejected');
      if (failed) {
        fontsPromise = null;
        console.error('Font failed to load:', failed.reason);
        throw new Error("A font didn't load. Please check your connection and try again.");
      }
      try { await withTimeout(document.fonts.ready, 5000); } catch (_) {}
    })();
    return fontsPromise;
  }

  async function getTintedMazeCanvas(key) {
    const k = key === 'warm' ? 'warm' : 'grey';
    if (tintedMazeCache.has(k)) return tintedMazeCache.get(k);
    const img = await loadImageWithRetry('assets/graphics/clue7.svg');
    const c = document.createElement('canvas');
    c.width = PX_W;
    c.height = PX_H;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, PX_W, PX_H);
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = k === 'warm' ? 'rgb(162, 85, 12)' : 'rgb(88, 88, 88)';
    ctx.fillRect(0, 0, PX_W, PX_H);
    ctx.globalCompositeOperation = 'source-over';
    tintedMazeCache.set(k, c);
    return c;
  }

  // Safari 15-safe rounded rectangles using quadraticCurveTo (zero ctx.roundRect)
  function traceRoundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  function fillRoundRect(ctx, x, y, w, h, r) {
    traceRoundRect(ctx, x, y, w, h, r);
    ctx.fill();
  }

  function strokeRoundRectInset(ctx, x, y, w, h, r, lw) {
    const half = lw / 2;
    ctx.lineWidth = lw;
    traceRoundRect(ctx, x + half, y + half, Math.max(0, w - lw), Math.max(0, h - lw), Math.max(0, r - half));
    ctx.stroke();
  }

  function drawImgContain(ctx, img, cx, cy, boxW, boxH) {
    const natW = img.naturalWidth || img.width || 1;
    const natH = img.naturalHeight || img.height || 1;
    const s = Math.min(boxW / natW, boxH / natH);
    const dw = natW * s;
    const dh = natH * s;
    ctx.drawImage(img, cx - dw / 2, cy - dh / 2, dw, dh);
  }

  function measureTrackedWidth(ctx, text, tracking) {
    if (!text) return 0;
    const chars = Array.from(String(text));
    let w = 0;
    for (let i = 0; i < chars.length; i++) {
      w += ctx.measureText(chars[i]).width;
      if (i < chars.length - 1) w += tracking;
    }
    return w;
  }

  function drawTrackedText(ctx, text, x, y, tracking, align = 'center', maxW = 0) {
    const chars = Array.from(String(text || ''));
    if (!chars.length) return;
    let effTrack = tracking;
    let totalW = measureTrackedWidth(ctx, text, effTrack);
    ctx.save();
    if (maxW > 0 && totalW > maxW) {
      const m = /^(\s*(?:(?:italic|oblique|normal|bold|bolder|lighter|[1-9]\d{0,2}(?:\.\d+)?)\s+)*)([\d.]+)px\b(.*)$/i.exec(ctx.font || '');
      if (m) {
        const sc = maxW / totalW;
        ctx.font = `${m[1]}${(parseFloat(m[2]) * sc).toFixed(2)}px${m[3]}`;
        effTrack = tracking * sc;
        totalW = measureTrackedWidth(ctx, text, effTrack);
      }
    }
    let curX = x;
    if (align === 'center') curX = x - totalW / 2;
    else if (align === 'right') curX = x - totalW;
    ctx.textAlign = 'left';
    for (let i = 0; i < chars.length; i++) {
      ctx.fillText(chars[i], curX, y);
      curX += ctx.measureText(chars[i]).width + effTrack;
    }
    ctx.restore();
  }

  function wrapLines(ctx, text, maxWidth) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = '';
    for (const w of words) {
      const next = cur ? `${cur} ${w}` : w;
      if (ctx.measureText(next).width <= maxWidth) cur = next;
      else { if (cur) lines.push(cur); cur = w; }
    }
    if (cur) lines.push(cur);
    return lines;
  }

  function execFlexRow(ctx, items, cardW, gap, y, imgMap) {
    if (!Array.isArray(items) || !items.length) return;
    const first = items[0];
    if (first.t === 'mirrorChar') {
      ctx.save();
      ctx.font = first.font;
      const ws = items.map(it => ctx.measureText(it.ch).width);
      const totalW = ws.reduce((a, b) => a + b, 0) + Math.max(0, items.length - 1) * gap;
      let cx = (cardW - totalW) / 2;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      items.forEach((it, i) => {
        const w = ws[i];
        ctx.save();
        ctx.translate(cx + w / 2, y);
        ctx.scale(-1, 1);
        ctx.fillStyle = it.col;
        ctx.fillText(it.ch, 0, 1);
        ctx.restore();
        cx += w + gap;
      });
      ctx.restore();
    } else if (first.t === 'decCol') {
      ctx.save();
      ctx.font = first.lFont;
      const colWs = items.map(it => Math.max(it.minW || 16, ctx.measureText(it.letter).width));
      const totalW = colWs.reduce((a, b) => a + b, 0) + Math.max(0, items.length - 1) * gap;
      let dx = (cardW - totalW) / 2;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      items.forEach((it, i) => {
        const cx = dx + colWs[i] / 2;
        ctx.font = it.lFont;
        ctx.fillStyle = it.lCol;
        ctx.fillText(it.letter, cx, y);
        ctx.font = it.nFont;
        ctx.fillStyle = it.nCol;
        ctx.fillText(it.num, cx, y + 24 + 4);
        dx += colWs[i] + gap;
      });
      ctx.restore();
    } else if (first.t === 'c24Eq') {
      const lImg = imgMap.get(first.lImg);
      const rImg = imgMap.get(first.rImg);
      if (!lImg || !rImg) return;
      ctx.save();
      ctx.font = first.opFont;
      const opW = ctx.measureText(first.op).width;
      const pairW = first.lw + first.charGap + opW + first.charGap + first.rw;
      const px = first.ex + (first.boxW - pairW) / 2;
      ctx.save();
      ctx.translate(px + first.lw / 2, first.ry + first.charH / 2);
      ctx.scale(-1, 1);
      ctx.drawImage(lImg, -first.lw / 2, -first.charH / 2, first.lw, first.charH);
      ctx.restore();
      ctx.fillStyle = '#0f172a';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(first.op, px + first.lw + first.charGap + opW / 2, first.ry + first.charH / 2 + 0.5);
      ctx.drawImage(rImg, px + first.lw + first.charGap + opW + first.charGap, first.ry, first.rw, first.charH);
      ctx.restore();
    } else if (first.t === 'c25Char') {
      ctx.save();
      ctx.font = first.font;
      const ws = items.map(it => ctx.measureText(it.ch).width);
      const totalW = ws.reduce((a, b) => a + b, 0) + items.length * gap;
      let x = (cardW - totalW) / 2;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 1.35;
      items.forEach((it, i) => {
        const cx = x + gap / 2 + ws[i] / 2;
        ctx.strokeStyle = it.col;
        ctx.strokeText(it.ch, cx, y);
        ctx.fillStyle = it.col;
        ctx.fillText(it.ch, cx, y);
        x += ws[i] + gap;
      });
      ctx.restore();
    } else if (first.t === 'c31Lbl') {
      const iconImg = imgMap.get(first.img);
      ctx.save();
      ctx.font = first.font;
      const numW = ctx.measureText(first.text).width;
      const lblX = first.ax + (first.boxW - (first.iconS + numW)) / 2;
      if (iconImg) drawImgContain(ctx, iconImg, lblX + first.iconS / 2, first.ay + 5 + first.iconS / 2, first.iconS, first.iconS);
      ctx.fillStyle = first.col;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(first.text, lblX + first.iconS, first.ay + 5 + first.iconS / 2 + 1);
      ctx.restore();
    } else if (first.t === 'c32Row') {
      ctx.save();
      let x = first.startX;
      for (const s of first.slots) {
        ctx.font = `${s.fw || 400} 29px ${first.fontFam}`;
        const w = s.isBlank ? 37 : ctx.measureText(s.ch).width;
        if (s.isBlank) {
          if (first.isAnswer) {
            ctx.font = `700 29px ${first.ansFontFam || first.fontFam}`;
            ctx.fillStyle = '#16a34a';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            ctx.fillText(s.val, x + w / 2, first.topY + 29 - 4);
          }
          ctx.fillStyle = first.textColor;
          fillRoundRect(ctx, x, first.topY + 29, 37, 2, 1);
          ctx.font = `400 21px ${first.fontFam}`;
          ctx.fillStyle = first.textColor;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillText(String(s.num), x + w / 2, first.topY + 36);
        } else {
          ctx.fillStyle = first.textColor;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'bottom';
          ctx.fillText(s.ch, x, first.topY + 29 + 7);
        }
        x += w + 4;
      }
      ctx.restore();
    } else if (first.t === 'c8Tbl') {
      const { items: tblItems, topY, ROW_H, ROW_GAP, KEY_BOX_W, KEY_BOX_PAD_Y, COL_GAP, DASH_W, SLOT_GAP, isAnswer, fontFam } = first;
      ctx.save();
      ctx.font = `700 18px ${fontFam}`;
      let maxScrambleW = 0;
      let maxSolW = KEY_BOX_W;
      tblItems.forEach(it => {
        const sw = measureTrackedWidth(ctx, it.jumble, 4);
        if (sw > maxScrambleW) maxScrambleW = sw;
        const remCount = Math.max(0, it.word.length - 1);
        const solW = KEY_BOX_W + (remCount > 0 ? remCount * (SLOT_GAP + DASH_W) : 0);
        if (solW > maxSolW) maxSolW = solW;
      });
      const totalW = maxScrambleW + COL_GAP + maxSolW;
      const sc = totalW > 380 ? 380 / totalW : 1;
      const rowH = ROW_H * sc, rowGap = ROW_GAP * sc, keyBoxW = KEY_BOX_W * sc;
      const keyPadY = KEY_BOX_PAD_Y * sc, colGap = COL_GAP * sc, dashW = DASH_W * sc, slotGap = SLOT_GAP * sc;
      const fs = Math.max(12, Math.round(18 * sc * 10) / 10);
      const tracking = 4 * sc;
      const fittedW = totalW * sc;
      const scrambleX = (cardW - fittedW) / 2;
      const solX = scrambleX + maxScrambleW * sc + colGap;
      const totalBoxH = tblItems.length * rowH + Math.max(0, tblItems.length - 1) * rowGap + keyPadY * 2;
      ctx.strokeStyle = '#2c1810';
      strokeRoundRectInset(ctx, solX, topY - keyPadY, keyBoxW, totalBoxH, 2, 1);
      tblItems.forEach((it, rIdx) => {
        const ry = topY + rIdx * (rowH + rowGap);
        ctx.font = `700 ${fs}px ${fontFam}`;
        ctx.fillStyle = '#2c1810';
        ctx.textBaseline = 'bottom';
        drawTrackedText(ctx, it.jumble, scrambleX, ry + rowH - 2, tracking, 'left');
        const wordChars = it.word.split('');
        wordChars.forEach((ch, cIdx) => {
          const slotCenterX = cIdx === 0
            ? solX + keyBoxW / 2
            : solX + keyBoxW + slotGap + (cIdx - 1) * (dashW + slotGap) + dashW / 2;
          const dashX = slotCenterX - dashW / 2;
          const dashY = ry + rowH - 4;
          ctx.fillStyle = '#2c1810';
          ctx.fillRect(dashX, dashY, dashW, 2);
          if (isAnswer) {
            ctx.font = `700 ${fs}px ${fontFam}`;
            ctx.fillStyle = '#16a34a';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            ctx.fillText(ch, slotCenterX, dashY - 4);
          }
        });
      });
      ctx.restore();
    }
  }

  function execOps(ctx, ops, imgMap, mazeMap, subMap) {
    for (const op of ops) {
      switch (op[0]) {
        case 'prop': ctx[op[1]] = op[2]; break;
        case 'save': ctx.save(); break;
        case 'restore': ctx.restore(); break;
        case 'stf': ctx.setTransform(op[1], op[2], op[3], op[4], op[5], op[6]); break;
        case 'tr': ctx.translate(op[1], op[2]); break;
        case 'sc': ctx.scale(op[1], op[2]); break;
        case 'rot': ctx.rotate(op[1]); break;
        case 'bp': ctx.beginPath(); break;
        case 'cp': ctx.closePath(); break;
        case 'mt': ctx.moveTo(op[1], op[2]); break;
        case 'lt': ctx.lineTo(op[1], op[2]); break;
        case 'qct': ctx.quadraticCurveTo(op[1], op[2], op[3], op[4]); break;
        case 'arc': ctx.arc(op[1], op[2], op[3], op[4], op[5], !!op[6]); break;
        case 'rect': ctx.rect(op[1], op[2], op[3], op[4]); break;
        case 'fill': ctx.fill(); break;
        case 'stroke': ctx.stroke(); break;
        case 'fillP': ctx.fill(new Path2D(op[1])); break;
        case 'strokeP': ctx.stroke(new Path2D(op[1])); break;
        case 'fr': ctx.fillRect(op[1], op[2], op[3], op[4]); break;
        case 'sr': ctx.strokeRect(op[1], op[2], op[3], op[4]); break;
        case 'cr': ctx.clearRect(op[1], op[2], op[3], op[4]); break;
        case 'dash': ctx.setLineDash(op[1] || []); break;
        case 'ft': ctx.fillText(op[1], op[2], op[3]); break;
        case 'stxt': ctx.strokeText(op[1], op[2], op[3]); break;
        case 'dImg': {
          const img = imgMap.get(op[1]);
          if (img) ctx.drawImage(img, ...op.slice(2));
          break;
        }
        case 'dMaze': {
          const maze = mazeMap.get(op[1]);
          if (maze) ctx.drawImage(maze, ...op.slice(2));
          break;
        }
        case 'dSub': {
          const sub = subMap.get(op[1]);
          if (sub) ctx.drawImage(sub, ...op.slice(2));
          break;
        }
        case 'tt': drawTrackedText(ctx, op[1], op[2], op[3], op[4], op[5], op[6]); break;
        case 'wt': {
          const lines = wrapLines(ctx, op[1], op[4]);
          lines.forEach((line, idx) => ctx.fillText(line, op[2], op[3] + idx * op[5]));
          break;
        }
        case 'ht': {
          const [, segments, cardW, titleMidY, tracking, shift] = op;
          let totalW = 0;
          const glyphs = [];
          for (const seg of segments) {
            ctx.font = seg.font;
            if (seg.pad) totalW += seg.pad;
            for (const ch of Array.from(seg.text)) {
              const w = ctx.measureText(ch).width;
              glyphs.push({ ch, font: seg.font, w, pad: seg.pad || 0 });
              totalW += w + tracking;
            }
            if (seg.pad) totalW += seg.pad;
          }
          if (glyphs.length > 0) totalW -= tracking;
          let curX = (cardW - totalW) / 2 - shift;
          for (const g of glyphs) {
            ctx.font = g.font;
            if (g.pad) curX += g.pad;
            ctx.fillText(g.ch, curX, titleMidY);
            curX += g.w + g.pad + tracking;
          }
          break;
        }
        case 'hor': {
          const [, rows, startXArg, colW, listTop, linePx, rowGap, colGap = 16, isTwoCol, cardW, safeBottom = 0, rightRows = null] = op;
          const allCols = (isTwoCol && Array.isArray(rightRows))
            ? [{ rows, x: startXArg }, { rows: rightRows, x: startXArg + colW + colGap }]
            : [{ rows, x: startXArg }];

          const fm = /^(\s*(?:(?:italic|oblique|normal|bold|bolder|lighter|[1-9]\d{0,2}(?:\.\d+)?)\s+)*)([\d.]+)px\b(.*)$/i.exec(ctx.font || '');
          const baseFs = fm ? parseFloat(fm[2]) : 14;
          const baseLineRatio = baseFs > 0 ? linePx / baseFs : 1.25;
          const makeFont = (fs) => fm ? `${fm[1]}${fs.toFixed(2)}px${fm[3]}` : ctx.font;

          const layoutHorRow = (row) => {
            const labelW = ctx.measureText(row.label).width + 4;
            const inlineMaxW = Math.max(20, colW - labelW);
            const words = String(row.val || '').split(/\s+/).filter(Boolean);
            const longestWordW = words.reduce((m, w) => Math.max(m, ctx.measureText(w).width), 0);
            // Move the value to line 2 at full column width whenever any word would spill past the inline width.
            const dropBelow = words.length > 0 && longestWordW > inlineMaxW;
            const lineMaxW = dropBelow ? colW : inlineMaxW;
            const valLines = wrapLines(ctx, row.val, lineMaxW);
            return { labelW, dropBelow, lineMaxW, valLines, longestWordW, lineCount: (dropBelow ? 1 : 0) + Math.max(1, valLines.length) };
          };

          const measureCol = (colRows, fs, lr, rg) => {
            ctx.font = makeFont(fs);
            const lp = fs * lr;
            let totalH = 0;
            let maxRowW = 0;
            let maxWordW = 0;
            for (const row of colRows) {
              const info = layoutHorRow(row);
              totalH += info.lineCount * lp + rg;
              maxWordW = Math.max(maxWordW, info.longestWordW);
              const fullW = info.dropBelow
                ? Math.max(info.labelW, info.longestWordW)
                : ctx.measureText(row.label + ' ' + row.val).width;
              maxRowW = Math.max(maxRowW, fullW);
            }
            if (colRows.length > 0) totalH -= rg;
            return { totalH, maxRowW, maxWordW };
          };

          let effFs = baseFs;
          let effLR = baseLineRatio;
          let effRG = rowGap;
          if (safeBottom > listTop) {
            const availH = safeBottom - listTop;
            const fitsHeight = (fs, lr, rg) => allCols.every(c => measureCol(c.rows, fs, lr, rg).totalH <= availH);
            if (!fitsHeight(effFs, effLR, effRG)) {
              effRG = Math.min(effRG, 5);
              effLR = Math.min(effLR, 1.18);
              if (!fitsHeight(effFs, effLR, effRG)) {
                effRG = Math.min(effRG, 3);
                effLR = Math.min(effLR, 1.12);
                while (effFs > 8.5 && !fitsHeight(effFs, effLR, effRG)) {
                  effFs = Math.round((effFs - 0.25) * 100) / 100;
                }
              }
            }
          }

          ctx.save();
          ctx.font = makeFont(effFs);
          const effLP = effFs * effLR;
          for (const col of allCols) {
            let startX = col.x;
            if (!isTwoCol || startX === null) {
              const { maxRowW } = measureCol(col.rows, effFs, effLR, effRG);
              startX = (cardW - Math.min(colW, maxRowW)) / 2;
            }
            let y = listTop;
            for (const row of col.rows) {
              const info = layoutHorRow(row);
              ctx.fillText(row.label, startX, y);
              const valX = info.dropBelow ? startX : startX + info.labelW;
              const valStartY = info.dropBelow ? y + effLP : y;
              info.valLines.forEach((vl, vi) => {
                const lineY = valStartY + vi * effLP;
                const vlW = ctx.measureText(vl).width;
                // Shrink only the overflowing line so normal rows keep full font size and line spacing.
                if (vlW > info.lineMaxW) {
                  let lineFs = Math.max(6, effFs * (info.lineMaxW / vlW));
                  ctx.font = makeFont(lineFs);
                  while (lineFs > 6 && ctx.measureText(vl).width > info.lineMaxW) {
                    lineFs = Math.round((lineFs - 0.1) * 100) / 100;
                    ctx.font = makeFont(Math.max(6, lineFs));
                  }
                  ctx.fillText(vl, valX, lineY);
                  ctx.font = makeFont(effFs);
                } else {
                  ctx.fillText(vl, valX, lineY);
                }
              });
              y += info.lineCount * effLP + effRG;
            }
          }
          ctx.restore();
          break;
        }
        case 'het': {
          const [, titleChars, letterColors, tracking, spaceW, cardW, y] = op;
          const widths = titleChars.map(ch => (ch === ' ' ? spaceW : ctx.measureText(ch).width));
          const totalW = widths.reduce((a, b) => a + b, 0) + (widths.length - 1) * tracking;
          let curX = (cardW - totalW) / 2;
          ctx.textAlign = 'left';
          titleChars.forEach((ch, idx) => {
            if (ch !== ' ') {
              ctx.fillStyle = letterColors[idx % letterColors.length];
              ctx.fillText(ch, curX, y);
            }
            curX += widths[idx] + tracking;
          });
          break;
        }
        case 'flexRow': execFlexRow(ctx, op[1], op[2], op[3], op[4], imgMap); break;
      }
    }
  }

  async function prepareCardResources(card) {
    const imgMap = new Map();
    const mazeMap = new Map();
    const mazeKeys = new Set();
    const scanOps = (opList) => {
      for (const op of opList) {
        if (op[0] === 'dMaze') mazeKeys.add(op[1]);
      }
    };
    if (Array.isArray(card.subs)) card.subs.forEach(sc => scanOps(sc.ops || []));
    scanOps(card.ops || []);

    const assets = Array.isArray(card.assets) ? card.assets : [];
    await Promise.all([
      ...assets.map(async src => {
        // Never print a card with a picture missing: let the error reach the Try Again message.
        imgMap.set(src, await loadImageWithRetry(src));
      }),
      ...[...mazeKeys].map(async key => {
        mazeMap.set(key, await getTintedMazeCanvas(key));
      })
    ]);
    return { imgMap, mazeMap };
  }

  async function playDisplayList(card, targetPxWidth = PX_W, targetCanvas = null) {
    const outW = (typeof targetPxWidth === 'number' && targetPxWidth > 0) ? Math.round(targetPxWidth) : PX_W;
    const outH = outW === PX_W ? PX_H : Math.round((outW * PX_H) / PX_W);
    const canvas = targetCanvas || document.createElement('canvas');
    if (canvas.width !== outW) canvas.width = outW;
    if (canvas.height !== outH) canvas.height = outH;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, outW, outH);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const { imgMap, mazeMap } = await prepareCardResources(card);
    const subMap = new Map();
    try {
      if (Array.isArray(card.subs)) {
        for (const sc of card.subs) {
          const subCanvas = document.createElement('canvas');
          subCanvas.width = sc.w;
          subCanvas.height = sc.h;
          const sctx = subCanvas.getContext('2d');
          sctx.imageSmoothingEnabled = true;
          sctx.imageSmoothingQuality = 'high';
          execOps(sctx, sc.ops || [], imgMap, mazeMap, subMap);
          subMap.set(sc.id, subCanvas);
        }
      }

      // Scale uniformly from recorded base (2480x3508) to requested output resolution
      ctx.save();
      const baseW = card.w || PX_W;
      const baseH = card.h || PX_H;
      ctx.scale(outW / baseW, outH / baseH);
      execOps(ctx, card.ops || [], imgMap, mazeMap, subMap);
      ctx.restore();
    } finally {
      for (const sc of subMap.values()) {
        sc.width = 0;
        sc.height = 0;
      }
      subMap.clear();
    }
    return canvas;
  }

  async function generateDirectPdfFromDeck(deckPages, options = {}) {
    const engine = global.DirectPdfEngine;
    if (!engine) throw new Error('DirectPdfEngine failed to load.');

    const layout = options.layout === 'landscape' ? 'landscape' : 'portrait';
    const baseFilename = options.baseFilename || 'Easter-Hunt-A4';
    const jpegQuality = typeof options.jpegQuality === 'number' ? options.jpegQuality : 0.95;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : () => false;

    await loadAllFonts();
    if (isCancelled()) return { cancelled: true, files: [] };

    const outputSpec = engine.getPaperSpec('a4', layout);
    const totalSheets = layout === 'landscape' ? Math.ceil(deckPages.length / 2) : deckPages.length;
    const pageJpegs = [];
    const yieldFrame = () => new Promise(r => setTimeout(r, 5));

    let workA = null, workB = null, workSheet = null;
    try {
      for (let s = 0; s < totalSheets; s++) {
        if (isCancelled()) return { cancelled: true, files: [] };
        onProgress({ done: s, total: totalSheets, pct: Math.round((s / totalSheets) * 100), label: `Page ${s + 1} of ${totalSheets}` });
        await yieldFrame();

        if (layout === 'portrait') {
          workA = await playDisplayList(deckPages[s], PX_W, workA);
          if (isCancelled()) return { cancelled: true, files: [] };
          const jpeg = await engine.canvasToJpegBytes(workA, jpegQuality);
          pageJpegs.push({ jpeg, ptW: outputSpec.ptW, ptH: outputSpec.ptH });
        } else {
          const leftIdx = s * 2, rightIdx = leftIdx + 1;
          workA = await playDisplayList(deckPages[leftIdx], PX_W, workA);
          if (isCancelled()) return { cancelled: true, files: [] };
          let rightReady = null;
          if (rightIdx < deckPages.length) {
            workB = await playDisplayList(deckPages[rightIdx], PX_W, workB);
            if (isCancelled()) return { cancelled: true, files: [] };
            rightReady = workB;
          }
          workSheet = engine.composeTwoUpSheet(workA, rightReady, outputSpec, workSheet);
          const jpeg = await engine.canvasToJpegBytes(workSheet, jpegQuality);
          pageJpegs.push({ jpeg, ptW: outputSpec.ptW, ptH: outputSpec.ptH });
        }
        onProgress({ done: s + 1, total: totalSheets, pct: Math.round(((s + 1) / totalSheets) * 100), label: `Page ${s + 1} of ${totalSheets}` });
      }
    } finally {
      engine.releaseCanvas(workA);
      engine.releaseCanvas(workB);
      engine.releaseCanvas(workSheet);
    }

    if (isCancelled()) return { cancelled: true, files: [] };
    const blob = engine.pdfFromJpegs(pageJpegs);
    const filename = `${baseFilename}.pdf`;
    engine.triggerBlobDownload(blob, filename);
    return { cancelled: false, files: [{ filename, pages: pageJpegs.length, bytes: blob.size || 0 }], totalSheets };
  }

  global.CanvasPlayer = {
    PX_W, PX_H, CARD_W, CARD_H,
    loadAllFonts,
    loadImage,
    preloadAssets,
    evictInactiveThemeBorders,
    playDisplayList,
    generateDirectPdfFromDeck
  };
})(window);

