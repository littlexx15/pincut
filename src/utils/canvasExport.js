/**
 * Builds an offscreen alpha mask canvas from a soft Uint8Array (0..255),
 * supporting optional edge choke/expand (edgeShift) and smooth feathering.
 */
function buildMaskCanvas(maskData, width, height, featherPx = 0, edgeShift = 0) {
  const rawCanvas = document.createElement('canvas');
  rawCanvas.width = width;
  rawCanvas.height = height;
  const rawCtx = rawCanvas.getContext('2d');
  const imgData = rawCtx.createImageData(width, height);
  const dst = imgData.data;

  for (let i = 0; i < maskData.length; i++) {
    const idx = i * 4;
    const a = maskData[i];
    dst[idx] = 255;
    dst[idx + 1] = 255;
    dst[idx + 2] = 255;
    dst[idx + 3] = a;
  }
  rawCtx.putImageData(imgData, 0, 0);

  const blurAmount = Math.max(0, featherPx) + Math.abs(edgeShift) * 0.85;
  if (blurAmount <= 0.05 && edgeShift === 0) {
    return rawCanvas;
  }

  const smoothCanvas = document.createElement('canvas');
  smoothCanvas.width = width;
  smoothCanvas.height = height;
  const smoothCtx = smoothCanvas.getContext('2d');
  smoothCtx.filter = `blur(${blurAmount}px)`;
  smoothCtx.drawImage(rawCanvas, 0, 0);
  smoothCtx.filter = 'none';

  // Apply smooth alpha curve to choke (shrink edge to remove halo) or expand
  if (edgeShift !== 0) {
    const sImg = smoothCtx.getImageData(0, 0, width, height);
    const sData = sImg.data;
    // Negative edgeShift raises midpoint (shrinks mask inward), positive lowers midpoint (expands)
    const mid = 128 - edgeShift * 26;
    const slope = 2.6;
    for (let i = 3; i < sData.length; i += 4) {
      const a = sData[i];
      if (a === 0 || a === 255) continue;
      const adjusted = Math.round(128 + (a - mid) * slope);
      sData[i] = adjusted < 0 ? 0 : adjusted > 255 ? 255 : adjusted;
    }
    smoothCtx.putImageData(sImg, 0, 0);
  }

  return smoothCanvas;
}

/**
 * Computes tight bounding box of non-zero pixels in maskData.
 */
function computeMaskBounds(maskData, width, height) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      if (maskData[rowOffset + x] >= 40) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return { x: 0, y: 0, w: width, h: height };
  }
  return {
    x: minX,
    y: minY,
    w: maxX - minX + 1,
    h: maxY - minY + 1,
  };
}

/**
 * Renders the translucent emerald selection tint + crisp outline contour in Edit mode.
 */
export function renderEditOverlay(overlayCanvas, maskData, width, height) {
  overlayCanvas.width = width;
  overlayCanvas.height = height;
  const ctx = overlayCanvas.getContext('2d');
  ctx.clearRect(0, 0, width, height);

  if (!maskData) return;

  const imgData = ctx.createImageData(width, height);
  const dst = imgData.data;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      const a = maskData[i];
      if (a < 20) continue;

      const inside = a >= 128;
      // Detect boundary pixel for crisp bright emerald edge
      const isEdge =
        inside &&
        (x === 0 ||
          y === 0 ||
          x === width - 1 ||
          y === height - 1 ||
          maskData[i - 1] < 128 ||
          maskData[i + 1] < 128 ||
          maskData[i - width] < 128 ||
          maskData[i + width] < 128);

      const idx = i * 4;
      if (isEdge) {
        dst[idx] = 16;
        dst[idx + 1] = 185;
        dst[idx + 2] = 129;
        dst[idx + 3] = 245;
      } else {
        dst[idx] = 16;
        dst[idx + 1] = 185;
        dst[idx + 2] = 129;
        dst[idx + 3] = Math.round((a / 255) * 92);
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

/**
 * Renders full-resolution cutout canvas with optional feathering, sticker outline,
 * auto-crop, and optional solid background color (for Preview or JPG export).
 */
export function renderCutoutCanvas(imageEl, maskData, width, height, options = {}) {
  const {
    featherPx = 1,
    edgeShift = -0.5,
    outlineEnabled = false,
    outlineWidth = 10,
    outlineColor = '#FFFFFF',
    autoCrop = false,
    backgroundColor = null, // null = transparent PNG
  } = options;

  // Scale feather and outline relative to image size so preview & 4K images feel consistent
  const maxDim = Math.max(width, height);
  const scaleFactor = Math.max(1, maxDim / 1000);
  const actualFeather = featherPx * scaleFactor;
  const actualOutline = outlineEnabled ? Math.round(outlineWidth * scaleFactor) : 0;

  // 1. Create clean cutout at full image resolution
  const maskCanvas = buildMaskCanvas(maskData, width, height, actualFeather, edgeShift);
  const cutoutCanvas = document.createElement('canvas');
  cutoutCanvas.width = width;
  cutoutCanvas.height = height;
  const cutoutCtx = cutoutCanvas.getContext('2d');
  cutoutCtx.drawImage(imageEl, 0, 0, width, height);
  cutoutCtx.globalCompositeOperation = 'destination-in';
  cutoutCtx.drawImage(maskCanvas, 0, 0, width, height);
  cutoutCtx.globalCompositeOperation = 'source-over';

  // 2. Determine output bounding box
  const pad = actualOutline + Math.ceil(actualFeather * 2) + (autoCrop ? Math.round(12 * scaleFactor) : 0);
  let cropX = 0;
  let cropY = 0;
  let outW = width;
  let outH = height;

  if (autoCrop) {
    const b = computeMaskBounds(maskData, width, height);
    cropX = b.x - pad;
    cropY = b.y - pad;
    outW = b.w + pad * 2;
    outH = b.h + pad * 2;
  }

  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = Math.max(1, outW);
  finalCanvas.height = Math.max(1, outH);
  const ctx = finalCanvas.getContext('2d');

  // 3. Optional solid background
  if (backgroundColor) {
    ctx.fillStyle = backgroundColor;
    ctx.fillRect(0, 0, finalCanvas.width, finalCanvas.height);
  }

  // 4. Optional crisp radial sticker outline
  if (actualOutline > 0) {
    const silhouetteCanvas = document.createElement('canvas');
    silhouetteCanvas.width = width;
    silhouetteCanvas.height = height;
    const silCtx = silhouetteCanvas.getContext('2d');
    silCtx.drawImage(maskCanvas, 0, 0);
    silCtx.globalCompositeOperation = 'source-in';
    silCtx.fillStyle = outlineColor;
    silCtx.fillRect(0, 0, width, height);
    silCtx.globalCompositeOperation = 'source-over';

    const steps = 28;
    for (let s = 0; s < steps; s++) {
      const angle = (s / steps) * Math.PI * 2;
      const dx = Math.cos(angle) * actualOutline;
      const dy = Math.sin(angle) * actualOutline;
      ctx.drawImage(silhouetteCanvas, -cropX + dx, -cropY + dy);
    }
    // Fill inner half-radius ring too so very thick outlines never show pinholes
    if (actualOutline > 8) {
      const halfR = actualOutline * 0.5;
      for (let s = 0; s < 14; s++) {
        const angle = (s / 14) * Math.PI * 2;
        ctx.drawImage(
          silhouetteCanvas,
          -cropX + Math.cos(angle) * halfR,
          -cropY + Math.sin(angle) * halfR
        );
      }
    }
  }

  // 5. Composite sharp cutout on top
  ctx.drawImage(cutoutCanvas, -cropX, -cropY);
  return finalCanvas;
}

/**
 * Paints a soft circular brush stroke directly onto a Uint8Array mask (for quick touch-up / erase).
 */
export function applyBrushStroke(maskData, width, height, x0, y0, x1, y1, radiusPx, isAdd) {
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const steps = Math.max(1, Math.ceil(dist / Math.max(1, radiusPx * 0.25)));
  const r2 = radiusPx * radiusPx;
  const innerR = radiusPx * 0.65;

  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const cx = x0 + (x1 - x0) * t;
    const cy = y0 + (y1 - y0) * t;

    const minX = Math.max(0, Math.floor(cx - radiusPx));
    const maxX = Math.min(width - 1, Math.ceil(cx + radiusPx));
    const minY = Math.max(0, Math.floor(cy - radiusPx));
    const maxY = Math.min(height - 1, Math.ceil(cy + radiusPx));

    for (let y = minY; y <= maxY; y++) {
      const dy = y - cy;
      const row = y * width;
      for (let x = minX; x <= maxX; x++) {
        const dx = x - cx;
        const d2 = dx * dx + dy * dy;
        if (d2 > r2) continue;

        const d = Math.sqrt(d2);
        const strength = d <= innerR ? 1 : (radiusPx - d) / (radiusPx - innerR);
        const idx = row + x;
        if (isAdd) {
          const val = Math.round(strength * 255);
          if (val > maskData[idx]) maskData[idx] = val;
        } else {
          const keep = Math.round((1 - strength) * 255);
          if (keep < maskData[idx]) maskData[idx] = keep;
        }
      }
    }
  }
}

/**
 * Extracts raw RGBA pixel buffer from an HTMLImageElement at full resolution.
 */
export function getImagePixels(imageEl, width, height) {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const ctx = c.getContext('2d');
  ctx.drawImage(imageEl, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height).data;
}

/**
 * Magic Wand connected-color eraser (Flood Fill) with smooth anti-aliased edge transition.
 * Perfect for punching out enclosed white gaps between arms, waist, straps, or hollow objects.
 */
export function applyMagicWandErase(rgbaData, maskData, width, height, startX, startY, tolerance = 28) {
  const sx = Math.max(0, Math.min(width - 1, Math.round(startX)));
  const sy = Math.max(0, Math.min(height - 1, Math.round(startY)));
  const startIdx = sy * width + sx;
  if (maskData[startIdx] < 10) return false;

  const p0 = startIdx * 4;
  const r0 = rgbaData[p0];
  const g0 = rgbaData[p0 + 1];
  const b0 = rgbaData[p0 + 2];

  const n = width * height;
  const visited = new Uint8Array(n);
  const erased = new Uint8Array(n);
  const queue = new Int32Array(n);

  const tolSq = tolerance * tolerance * 3; // scaled for RGB squared distance
  let head = 0;
  let tail = 0;

  queue[tail++] = startIdx;
  visited[startIdx] = 1;

  while (head < tail) {
    const curr = queue[head++];
    erased[curr] = 1;
    maskData[curr] = 0;

    const x = curr % width;
    const y = (curr - x) / width;

    const checkNeighbor = (ni) => {
      if (visited[ni] || maskData[ni] < 10) return;
      visited[ni] = 1;
      const pi = ni * 4;
      const dr = rgbaData[pi] - r0;
      const dg = rgbaData[pi + 1] - g0;
      const db = rgbaData[pi + 2] - b0;
      const distSq = dr * dr + dg * dg + db * db;
      if (distSq <= tolSq) {
        queue[tail++] = ni;
      }
    };

    if (x > 0) checkNeighbor(curr - 1);
    if (x + 1 < width) checkNeighbor(curr + 1);
    if (y > 0) checkNeighbor(curr - width);
    if (y + 1 < height) checkNeighbor(curr + width);
  }

  // Smooth 1px rim anti-aliasing around erased region to shave off white fringe
  const rimTolSq = (tolerance * 1.45) * (tolerance * 1.45) * 3;
  for (let k = 0; k < tail; k++) {
    const curr = queue[k];
    const x = curr % width;
    const y = (curr - x) / width;

    const soften = (ni) => {
      if (erased[ni] || maskData[ni] === 0) return;
      const pi = ni * 4;
      const dr = rgbaData[pi] - r0;
      const dg = rgbaData[pi + 1] - g0;
      const db = rgbaData[pi + 2] - b0;
      const distSq = dr * dr + dg * dg + db * db;
      if (distSq <= rimTolSq) {
        const ratio = Math.min(1, Math.max(0, (Math.sqrt(distSq / 3) - tolerance * 0.7) / (tolerance * 0.8)));
        maskData[ni] = Math.round(maskData[ni] * ratio);
      }
    };

    if (x > 0) soften(curr - 1);
    if (x + 1 < width) soften(curr + 1);
    if (y > 0) soften(curr - width);
    if (y + 1 < height) soften(curr + width);
  }

  return tail > 0;
}

/**
 * Cleans up tiny disconnected hollow outline fragments left behind after subtracting an object.
 */
export function cleanSmallMaskIslands(alpha, width, height) {
  const n = width * height;
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  const smallComps = [];
  let maxCompSize = 0;

  for (let i = 0; i < n; i++) {
    if (alpha[i] < 16 || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;

    while (head < tail) {
      const curr = queue[head++];
      const x = curr % width;
      const y = (curr - x) / width;

      if (x > 0 && !visited[curr - 1] && alpha[curr - 1] >= 16) {
        visited[curr - 1] = 1;
        queue[tail++] = curr - 1;
      }
      if (x + 1 < width && !visited[curr + 1] && alpha[curr + 1] >= 16) {
        visited[curr + 1] = 1;
        queue[tail++] = curr + 1;
      }
      if (y > 0 && !visited[curr - width] && alpha[curr - width] >= 16) {
        visited[curr - width] = 1;
        queue[tail++] = curr - width;
      }
      if (y + 1 < height && !visited[curr + width] && alpha[curr + width] >= 16) {
        visited[curr + width] = 1;
        queue[tail++] = curr + width;
      }
    }

    if (tail > maxCompSize) maxCompSize = tail;
    if (tail < n * 0.04) {
      smallComps.push(queue.slice(0, tail));
    }
  }

  const minKeep = Math.max(180, Math.floor(maxCompSize * 0.01));
  for (const comp of smallComps) {
    if (comp.length < minKeep) {
      for (let k = 0; k < comp.length; k++) {
        alpha[comp[k]] = 0;
      }
    }
  }
}

export function downloadCanvas(canvas, format = 'png', filenameBase = 'pincut-result') {
  const mime = format === 'jpg' ? 'image/jpeg' : 'image/png';
  const ext = format === 'jpg' ? 'jpg' : 'png';
  const dataUrl = canvas.toDataURL(mime, 0.95);
  const link = document.createElement('a');
  link.download = `${filenameBase}-${Date.now()}.${ext}`;
  link.href = dataUrl;
  link.click();
}

export async function copyCanvasToClipboard(canvas) {
  if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
    throw new Error('Clipboard API unsupported');
  }
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Blob creation failed'))), 'image/png');
  });
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

/**
 * Generates a crisp local offline demo image (hand holding a glossy apple on a sunlit table)
 * so users can immediately test left-click fruit + right-click hand with zero broken external URLs.
 */
export function generateSampleImageDataUrl() {
  const w = 960;
  const h = 720;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');

  // Warm sunlit studio backdrop
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#EFECE6');
  bg.addColorStop(0.6, '#E4DED3');
  bg.addColorStop(1, '#D6CEBF');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Subtle tabletop horizon
  const tableGrad = ctx.createLinearGradient(0, 500, 0, h);
  tableGrad.addColorStop(0, '#C9B79C');
  tableGrad.addColorStop(1, '#AE9A7C');
  ctx.fillStyle = tableGrad;
  ctx.fillRect(0, 510, w, h - 510);

  // Soft shadow on table
  ctx.save();
  ctx.fillStyle = 'rgba(72, 54, 38, 0.16)';
  ctx.beginPath();
  ctx.ellipse(495, 590, 210, 38, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Stylized sleeve + wrist + palm entering from lower-left
  ctx.save();
  // Jacket sleeve
  ctx.fillStyle = '#334155';
  ctx.beginPath();
  ctx.moveTo(-20, 660);
  ctx.lineTo(250, 480);
  ctx.lineTo(340, 620);
  ctx.lineTo(140, 740);
  ctx.closePath();
  ctx.fill();

  // Wrist & Palm
  const skinGrad = ctx.createLinearGradient(250, 420, 580, 540);
  skinGrad.addColorStop(0, '#E8B898');
  skinGrad.addColorStop(0.55, '#F3C7A8');
  skinGrad.addColorStop(1, '#D9A382');
  ctx.fillStyle = skinGrad;
  ctx.beginPath();
  ctx.moveTo(230, 515);
  ctx.quadraticCurveTo(340, 435, 455, 455);
  ctx.quadraticCurveTo(585, 465, 615, 510);
  ctx.quadraticCurveTo(630, 550, 560, 565);
  ctx.quadraticCurveTo(420, 585, 300, 585);
  ctx.closePath();
  ctx.fill();

  // Curved fingers cupping under the fruit
  const fingers = [
    { x: 565, y: 472, rx: 56, ry: 22, rot: -0.25 },
    { x: 580, y: 505, rx: 58, ry: 21, rot: -0.08 },
    { x: 562, y: 538, rx: 52, ry: 20, rot: 0.08 },
  ];
  for (const f of fingers) {
    ctx.save();
    ctx.translate(f.x, f.y);
    ctx.rotate(f.rot);
    ctx.fillStyle = '#E5B290';
    ctx.beginPath();
    ctx.ellipse(0, 0, f.rx, f.ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(140, 82, 54, 0.25)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();

  // Glossy Red Apple resting on the hand
  ctx.save();
  const cx = 485;
  const cy = 355;

  // Apple body
  const appleGrad = ctx.createRadialGradient(cx - 48, cy - 55, 22, cx, cy, 165);
  appleGrad.addColorStop(0, '#FF6B6B');
  appleGrad.addColorStop(0.35, '#E11D48');
  appleGrad.addColorStop(0.82, '#9F1239');
  appleGrad.addColorStop(1, '#6B0A25');

  ctx.fillStyle = appleGrad;
  ctx.beginPath();
  ctx.moveTo(cx, cy - 115);
  ctx.bezierCurveTo(cx + 85, cy - 145, cx + 158, cy - 55, cx + 132, cy + 52);
  ctx.bezierCurveTo(cx + 110, cy + 132, cx + 42, cy + 150, cx, cy + 128);
  ctx.bezierCurveTo(cx - 42, cy + 150, cx - 110, cy + 132, cx - 132, cy + 52);
  ctx.bezierCurveTo(cx - 158, cy - 55, cx - 85, cy - 145, cx, cy - 115);
  ctx.closePath();
  ctx.fill();

  // Specular highlight on apple
  ctx.fillStyle = 'rgba(255, 255, 255, 0.34)';
  ctx.beginPath();
  ctx.ellipse(cx - 56, cy - 48, 22, 46, -0.45, 0, Math.PI * 2);
  ctx.fill();

  // Stem
  ctx.strokeStyle = '#5C3A21';
  ctx.lineWidth = 10;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(cx, cy - 112);
  ctx.quadraticCurveTo(cx + 8, cy - 160, cx + 26, cy - 182);
  ctx.stroke();

  // Vibrant green leaf
  const leafGrad = ctx.createLinearGradient(cx + 10, cy - 170, cx + 105, cy - 120);
  leafGrad.addColorStop(0, '#4ADE80');
  leafGrad.addColorStop(1, '#15803D');
  ctx.fillStyle = leafGrad;
  ctx.beginPath();
  ctx.moveTo(cx + 12, cy - 148);
  ctx.quadraticCurveTo(cx + 72, cy - 196, cx + 112, cy - 136);
  ctx.quadraticCurveTo(cx + 58, cy - 108, cx + 12, cy - 148);
  ctx.closePath();
  ctx.fill();

  // Thumb wrapping slightly over lower-left edge of apple
  ctx.fillStyle = '#F0C2A2';
  ctx.beginPath();
  ctx.ellipse(390, 445, 58, 26, 0.42, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(140, 82, 54, 0.25)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.restore();

  return c.toDataURL('image/png');
}
