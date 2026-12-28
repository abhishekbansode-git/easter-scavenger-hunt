/* ===== PURE CANVAS A4 PDF ENGINE ===== */
(function (global) {
  'use strict';

  const PAPER_SPECS = {
    a4: {
      portrait: { ptW: 595.28, ptH: 841.89, pxW: 2480, pxH: 3508 },
      landscape: { ptW: 841.89, ptH: 595.28, pxW: 3508, pxH: 2480 }
    }
  };

  function getPaperSpec(paper = 'a4', layout = 'portrait') {
    const p = PAPER_SPECS[paper] || PAPER_SPECS.a4;
    return p[layout === 'landscape' ? 'landscape' : 'portrait'];
  }

  function parseJpegInfo(bytes) {
    if (!bytes || bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) {
      throw new Error('Invalid JPEG bytes');
    }
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xFF) { offset++; continue; }
      const marker = bytes[offset + 1];
      if (marker === 0xD8 || marker === 0xD9) { offset += 2; continue; }
      const segLen = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (marker >= 0xC0 && marker <= 0xC7 && marker !== 0xC4) {
        return {
          height: (bytes[offset + 5] << 8) | bytes[offset + 6],
          width: (bytes[offset + 7] << 8) | bytes[offset + 8],
          components: bytes[offset + 9]
        };
      }
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
    throw new Error('Could not read JPEG dimensions');
  }

  function concatByteChunks(chunks) {
    let total = 0;
    for (let i = 0; i < chunks.length; i++) total += chunks[i].length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], pos);
      pos += chunks[i].length;
    }
    return out;
  }

  function pdfFromJpegs(pages) {
    if (!Array.isArray(pages) || pages.length === 0) {
      throw new Error('pdfFromJpegs requires at least 1 page');
    }
    const enc = new TextEncoder();
    const chunks = [];
    const offsets = [0];
    let bytePos = 0;
    const pushBytes = (u8) => { chunks.push(u8); bytePos += u8.length; };
    const pushStr = (s) => pushBytes(enc.encode(s));
    const startObj = (id) => { offsets[id] = bytePos; pushStr(`${id} 0 obj\n`); };
    const endObj = () => pushStr('endobj\n');

    pushBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34, 0x0A, 0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A]));
    const pageObjIds = [];
    let nextId = 3;
    const pageEntries = pages.map((page) => {
      const info = parseJpegInfo(page.jpeg);
      const imgId = nextId++;
      const contentId = nextId++;
      const pageId = nextId++;
      pageObjIds.push(pageId);
      return { page, info, imgId, contentId, pageId };
    });

    startObj(1);
    pushStr('<< /Type /Catalog /Pages 2 0 R >>\n');
    endObj();

    startObj(2);
    pushStr(`<< /Type /Pages /Count ${pageObjIds.length} /Kids [ ${pageObjIds.map(id => `${id} 0 R`).join(' ')} ] >>\n`);
    endObj();

    for (const { page, info, imgId, contentId, pageId } of pageEntries) {
      const colorSpace = info.components === 1 ? '/DeviceGray' : '/DeviceRGB';
      const ptW = Number(page.ptW || 595.28).toFixed(2);
      const ptH = Number(page.ptH || 841.89).toFixed(2);

      startObj(imgId);
      pushStr(
        `<< /Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} ` +
        `/ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`
      );
      pushBytes(page.jpeg);
      pushStr('\nendstream\n');
      endObj();

      const streamBytes = enc.encode(`q\n${ptW} 0 0 ${ptH} 0 0 cm\n/Im0 Do\nQ\n`);
      startObj(contentId);
      pushStr(`<< /Length ${streamBytes.length} >>\nstream\n`);
      pushBytes(streamBytes);
      pushStr('endstream\n');
      endObj();

      startObj(pageId);
      pushStr(
        `<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 ${ptW} ${ptH} ] ` +
        `/Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>\n`
      );
      endObj();
    }

    const xrefStart = bytePos;
    const objCount = nextId;
    pushStr(`xref\n0 ${objCount}\n0000000000 65535 f \n`);
    for (let i = 1; i < objCount; i++) {
      pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
    }
    pushStr(`trailer\n<< /Size ${objCount} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);

    const bytes = concatByteChunks(chunks);
    return typeof Blob === 'function' ? new Blob([bytes], { type: 'application/pdf' }) : bytes;
  }

  function releaseCanvas(canvas) {
    if (!canvas) return;
    try { canvas.width = 0; canvas.height = 0; } catch (_) {}
  }

  async function canvasToJpegBytes(canvas, quality = 0.95) {
    if (typeof canvas.toBlob === 'function') {
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => {
          if (b) resolve(b);
          else {
            const proto = (typeof window !== 'undefined' && window.location) ? window.location.protocol : '';
            const hint = proto === 'file:'
              ? ' Please open this page via http://localhost (not file://) so browser security allows PDF export.'
              : '';
            reject(new Error('Canvas JPEG export failed.' + hint));
          }
        }, 'image/jpeg', quality);
      });
      return new Uint8Array(await blob.arrayBuffer());
    }
    const b64 = canvas.toDataURL('image/jpeg', quality).split(',')[1];
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function composeTwoUpSheet(leftCanvas, rightCanvas, spec, targetSheet = null) {
    const sheet = targetSheet || document.createElement('canvas');
    if (sheet.width !== spec.pxW || sheet.height !== spec.pxH) {
      sheet.width = spec.pxW;
      sheet.height = spec.pxH;
    }
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, sheet.width, sheet.height);

    const halfW = sheet.width / 2;
    const drawHalf = (srcCanvas, slotX) => {
      if (!srcCanvas) return;
      const padScale = 0.96;
      const s = Math.min((halfW * padScale) / srcCanvas.width, (sheet.height * padScale) / srcCanvas.height);
      const dw = srcCanvas.width * s;
      const dh = srcCanvas.height * s;
      ctx.drawImage(srcCanvas, slotX + (halfW - dw) / 2, (sheet.height - dh) / 2, dw, dh);
    };
    drawHalf(leftCanvas, 0);
    drawHalf(rightCanvas, halfW);

    ctx.save();
    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = Math.max(3, Math.round(sheet.width / 800));
    ctx.setLineDash([22, 16]);
    ctx.beginPath();
    ctx.moveTo(halfW, 0);
    ctx.lineTo(halfW, sheet.height);
    ctx.stroke();
    ctx.restore();
    return sheet;
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => {
      if (link.parentNode) link.parentNode.removeChild(link);
      URL.revokeObjectURL(url);
    }, 15000);
  }

  global.DirectPdfEngine = {
    PAPER_SPECS,
    getPaperSpec,
    parseJpegInfo,
    pdfFromJpegs,
    composeTwoUpSheet,
    canvasToJpegBytes,
    releaseCanvas,
    triggerBlobDownload
  };
})(typeof window !== 'undefined' ? window : globalThis);
