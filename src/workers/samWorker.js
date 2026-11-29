import {
  AutoModel,
  SamModel,
  AutoProcessor,
  RawImage,
  Tensor,
  env,
} from '@huggingface/transformers';

const SAM_MODEL_ID = 'Xenova/slimsam-77-uniform';
const RMBG_MODEL_ID = 'briaai/RMBG-1.4';

let model = null;
let processor = null;
let rmbgModel = null;
let rmbgProcessor = null;
let activeDevice = 'wasm';
let activeHost = 'local';

let imageInputs = null;
let imageEmbeddings = null;

// Cache last decoded 3 multi-scale masks for 0ms granularity switching
let cachedMasks = null; // Array of Uint8Array (each length = origW * origH)
let cachedScores = null;
let cachedDims = null; // { width, height }

function formatError(err) {
  if (!err) return 'Unknown worker error';
  if (typeof err === 'string') return err;
  if (err.message && err.message.trim()) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function configureEnv(remoteHost) {
  if (remoteHost) {
    activeHost = remoteHost;
  }

  env.useBrowserCache = true;
  const customR2Host = import.meta.env.VITE_MODEL_BASE_URL;

  if (customR2Host && customR2Host.trim()) {
    // Production Cloudflare R2 / custom CDN host (e.g. https://models.yourdomain.com/)
    const cleanHost = customR2Host.endsWith('/') ? customR2Host : `${customR2Host}/`;
    env.allowLocalModels = false;
    env.allowRemoteModels = true;
    env.remoteHost = cleanHost;
    env.remotePathTemplate = '{model}/';
  } else if (import.meta.env.DEV && activeHost === 'local') {
    // Local development uses files downloaded in public/models/
    env.allowLocalModels = true;
    env.allowRemoteModels = false;
    env.localModelPath = '/models/';
  } else {
    // Production fallback if R2 is not configured yet
    env.allowLocalModels = false;
    env.allowRemoteModels = true;
    env.remoteHost = activeHost === 'local' ? 'https://huggingface.co/' : activeHost;
    env.remotePathTemplate = '{model}/resolve/{revision}/';
  }
}

function makeProgressCallback() {
  const progressMap = new Map();
  return (info) => {
    if (info.status === 'progress' && info.file) {
      progressMap.set(info.file, {
        loaded: info.loaded || 0,
        total: info.total || 0,
      });
      let totalLoaded = 0;
      let totalSize = 0;
      for (const item of progressMap.values()) {
        totalLoaded += item.loaded;
        totalSize += item.total;
      }
      const percent =
        totalSize > 0
          ? Math.min(99, Math.round((totalLoaded / totalSize) * 100))
          : Math.round(info.progress || 0);
      self.postMessage({
        type: 'PROGRESS',
        progress: percent,
        file: info.file,
      });
    } else if (info.status === 'initiate') {
      self.postMessage({
        type: 'PROGRESS',
        progress: 0,
        file: info.file || '',
      });
    }
  };
}

async function loadModel(remoteHost) {
  configureEnv(remoteHost);
  const progress_callback = makeProgressCallback();

  self.postMessage({ type: 'STATUS', status: 'loading' });

  // Try WebGPU first if available, gracefully fall back to WASM
  const hasWebGPU = typeof navigator !== 'undefined' && 'gpu' in navigator;
  let loaded = false;

  if (hasWebGPU) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        model = await SamModel.from_pretrained(SAM_MODEL_ID, {
          device: 'webgpu',
          dtype: 'fp32',
          progress_callback,
        });
        activeDevice = 'webgpu';
        loaded = true;
      }
    } catch (err) {
      console.warn('WebGPU init failed, falling back to WASM:', err);
    }
  }

  if (!loaded) {
    model = await SamModel.from_pretrained(SAM_MODEL_ID, {
      device: 'wasm',
      dtype: 'fp32',
      progress_callback,
    });
    activeDevice = 'wasm';
  }

  processor = await AutoProcessor.from_pretrained(SAM_MODEL_ID, {
    progress_callback,
  });

  self.postMessage({
    type: 'LOADED',
    device: activeDevice,
    remoteHost: activeHost,
  });
}

async function loadRmbgModel(remoteHost) {
  configureEnv(remoteHost);
  const progress_callback = makeProgressCallback();

  self.postMessage({ type: 'STATUS', status: 'loading' });

  rmbgModel = await AutoModel.from_pretrained(RMBG_MODEL_ID, {
    device: 'wasm',
    dtype: 'q8',
    config: { model_type: 'custom' },
    progress_callback,
  });

  rmbgProcessor = await AutoProcessor.from_pretrained(RMBG_MODEL_ID, {
    config: {
      do_normalize: true,
      do_pad: false,
      do_rescale: true,
      do_resize: true,
      image_mean: [0.5, 0.5, 0.5],
      feature_extractor_type: 'ImageFeatureExtractor',
      image_std: [1, 1, 1],
      resample: 2,
      rescale_factor: 0.00392156862745098,
      size: { width: 1024, height: 1024 },
    },
    progress_callback,
  });
}

async function runAutoRmbg(imageUrl, remoteHost) {
  if (!rmbgModel || !rmbgProcessor || (remoteHost && remoteHost !== activeHost)) {
    rmbgModel = null;
    rmbgProcessor = null;
    await loadRmbgModel(remoteHost || activeHost);
  }

  self.postMessage({ type: 'STATUS', status: 'rmbg_running' });

  const rawImage = await RawImage.fromURL(imageUrl);
  const { pixel_values } = await rmbgProcessor(rawImage);
  const { output } = await rmbgModel({ input: pixel_values });

  const maskImg = await RawImage.fromTensor(output[0].mul(255).to('uint8')).resize(
    rawImage.width,
    rawImage.height
  );

  const maskCopy = new Uint8Array(maskImg.data);

  // Clean low-confidence background haze from q8 quantized matting while preserving silky edges
  const lowCut = 42;
  const highCut = 225;
  const span = highCut - lowCut;
  for (let i = 0; i < maskCopy.length; i++) {
    const v = maskCopy[i];
    if (v <= lowCut) {
      maskCopy[i] = 0;
    } else if (v >= highCut) {
      maskCopy[i] = 255;
    } else {
      maskCopy[i] = Math.round(((v - lowCut) / span) * 255);
    }
  }
  removeTinySpeckles(maskCopy, rawImage.width, rawImage.height);
  fillTinyInteriorHoles(maskCopy, rawImage.width, rawImage.height);

  self.postMessage(
    {
      type: 'RMBG_MASK',
      mask: maskCopy,
      width: rawImage.width,
      height: rawImage.height,
    },
    [maskCopy.buffer]
  );
}

async function encodeImage(imageUrl, remoteHost) {
  if (!model || !processor || (remoteHost && remoteHost !== activeHost)) {
    model = null;
    processor = null;
    await loadModel(remoteHost || activeHost);
  }

  self.postMessage({ type: 'STATUS', status: 'encoding' });

  const rawImage = await RawImage.read(imageUrl);
  imageInputs = await processor(rawImage);
  imageEmbeddings = await model.get_image_embeddings(imageInputs);

  cachedMasks = null;
  cachedScores = null;
  cachedDims = {
    width: rawImage.width,
    height: rawImage.height,
  };

  self.postMessage({
    type: 'ENCODED',
    width: rawImage.width,
    height: rawImage.height,
    device: activeDevice,
  });
}

function sendSelectedMask(granularity) {
  if (!cachedMasks || !cachedScores || !cachedDims) return;

  let chosenIdx = 0;
  if (granularity === 'auto') {
    let bestScore = -Infinity;
    for (let i = 0; i < cachedScores.length; i++) {
      if (cachedScores[i] > bestScore) {
        bestScore = cachedScores[i];
        chosenIdx = i;
      }
    }
  } else {
    chosenIdx = Math.max(0, Math.min(cachedMasks.length - 1, Number(granularity)));
  }

  // Copy so cachedMasks remains intact for future instant switching
  const maskCopy = new Uint8Array(cachedMasks[chosenIdx]);
  self.postMessage(
    {
      type: 'MASK',
      mask: maskCopy,
      width: cachedDims.width,
      height: cachedDims.height,
      scores: Array.from(cachedScores),
      chosenIdx,
    },
    [maskCopy.buffer]
  );
}

/**
 * Removes tiny disconnected floating noise islands (< 0.4% of main object area)
 * while preserving all real foreground objects.
 */
function removeTinySpeckles(alpha, width, height) {
  const n = width * height;
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  const components = [];
  let maxCompSize = 0;

  for (let i = 0; i < n; i++) {
    if (alpha[i] < 12 || visited[i]) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;

    while (head < tail) {
      const curr = queue[head++];
      const x = curr % width;
      const y = (curr - x) / width;

      if (x > 0) {
        const left = curr - 1;
        if (!visited[left] && alpha[left] >= 12) {
          visited[left] = 1;
          queue[tail++] = left;
        }
      }
      if (x + 1 < width) {
        const right = curr + 1;
        if (!visited[right] && alpha[right] >= 12) {
          visited[right] = 1;
          queue[tail++] = right;
        }
      }
      if (y > 0) {
        const up = curr - width;
        if (!visited[up] && alpha[up] >= 12) {
          visited[up] = 1;
          queue[tail++] = up;
        }
      }
      if (y + 1 < height) {
        const down = curr + width;
        if (!visited[down] && alpha[down] >= 12) {
          visited[down] = 1;
          queue[tail++] = down;
        }
      }
    }

    if (tail > maxCompSize) maxCompSize = tail;
    // Only keep track of small candidate islands to avoid extra memory copy on huge masks
    if (tail < n * 0.08) {
      components.push(queue.slice(0, tail));
    }
  }

  const minKeep = Math.max(150, Math.floor(maxCompSize * 0.008));
  for (const comp of components) {
    if (comp.length < minKeep) {
      for (let k = 0; k < comp.length; k++) {
        alpha[comp[k]] = 0;
      }
    }
  }
}

/**
 * Heals tiny isolated interior pinholes (< 120px) caused by INT8 quantization jitter
 * inside flat/solid-color areas, without touching real gaps or outer edges.
 */
function fillTinyInteriorHoles(alpha, width, height) {
  const n = width * height;
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    if (alpha[i] >= 180 || visited[i]) continue;

    let head = 0;
    let tail = 0;
    let touchesBorder = false;
    queue[tail++] = i;
    visited[i] = 1;

    while (head < tail) {
      const curr = queue[head++];
      const x = curr % width;
      const y = (curr - x) / width;

      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        touchesBorder = true;
      }

      if (x > 0) {
        const left = curr - 1;
        if (!visited[left] && alpha[left] < 180) {
          visited[left] = 1;
          queue[tail++] = left;
        }
      }
      if (x + 1 < width) {
        const right = curr + 1;
        if (!visited[right] && alpha[right] < 180) {
          visited[right] = 1;
          queue[tail++] = right;
        }
      }
      if (y > 0) {
        const up = curr - width;
        if (!visited[up] && alpha[up] < 180) {
          visited[up] = 1;
          queue[tail++] = up;
        }
      }
      if (y + 1 < height) {
        const down = curr + width;
        if (!visited[down] && alpha[down] < 180) {
          visited[down] = 1;
          queue[tail++] = down;
        }
      }
    }

    // Only fill tiny enclosed pinholes completely surrounded by solid foreground
    if (!touchesBorder && tail <= 120) {
      for (let k = 0; k < tail; k++) {
        alpha[queue[k]] = 255;
      }
    }
  }
}

async function decodePoints(points, granularity = 'auto') {
  if (!model || !processor || !imageEmbeddings || !imageInputs) {
    throw new Error('Image not encoded yet.');
  }
  if (!points || points.length === 0) {
    cachedMasks = null;
    cachedScores = null;
    self.postMessage({ type: 'MASK_CLEARED' });
    return;
  }

  const reshaped = imageInputs.reshaped_input_sizes[0]; // [height, width]
  const flatPoints = [];
  const flatLabels = [];

  for (const p of points) {
    flatPoints.push(p.x * reshaped[1], p.y * reshaped[0]);
    flatLabels.push(BigInt(p.label));
  }

  const numPoints = points.length;
  const input_points = new Tensor('float32', flatPoints, [1, 1, numPoints, 2]);
  const input_labels = new Tensor('int64', flatLabels, [1, 1, numPoints]);

  const { pred_masks, iou_scores } = await model({
    ...imageEmbeddings,
    input_points,
    input_labels,
  });

  // Use binarize: false to get continuous bilinear float logits for smooth anti-aliased edges!
  const masks = await processor.post_process_masks(
    pred_masks,
    imageInputs.original_sizes,
    imageInputs.reshaped_input_sizes,
    { binarize: false }
  );

  const maskTensor = masks[0];
  const dims = maskTensor.dims; // Typically [1, 3, origH, origW]
  const origH = dims[dims.length - 2];
  const origW = dims[dims.length - 1];
  const numMasks = dims.length >= 3 ? dims[dims.length - 3] : 1;
  const stride = origW * origH;
  const rawData = maskTensor.data;

  cachedMasks = [];
  for (let m = 0; m < numMasks; m++) {
    const out = new Uint8Array(stride);
    const offset = m * stride;
    for (let i = 0; i < stride; i++) {
      const logit = rawData[offset + i];
      // Smooth sigmoid anti-aliased transition slightly tightened to reduce background halo
      if (logit <= -2.5) {
        out[i] = 0;
      } else if (logit >= 2.8) {
        out[i] = 255;
      } else {
        const prob = 1 / (1 + Math.exp(-(logit - 0.15) * 2.2));
        out[i] = Math.round(prob * 255);
      }
    }
    removeTinySpeckles(out, origW, origH);
    cachedMasks.push(out);
  }

  cachedScores = Array.from(iou_scores.data).slice(0, numMasks);
  cachedDims = { width: origW, height: origH };

  sendSelectedMask(granularity);
}

/**
 * Fast separable box dilation (radius in px) so Smart Remove cleanly eats outer strokes/outlines.
 */
function dilateMask(alpha, width, height, radius = 3) {
  if (radius <= 0) return alpha;
  const n = width * height;
  const temp = new Uint8Array(n);
  const out = new Uint8Array(n);

  // Horizontal pass
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let maxV = 0;
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      for (let k = x0; k <= x1; k++) {
        const v = alpha[row + k];
        if (v > maxV) maxV = v;
      }
      temp[row + x] = maxV;
    }
  }

  // Vertical pass
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      let maxV = 0;
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(height - 1, y + radius);
      for (let k = y0; k <= y1; k++) {
        const v = temp[k * width + x];
        if (v > maxV) maxV = v;
      }
      out[y * width + x] = maxV;
    }
  }

  return out;
}

async function decodeSingleObject(point, opMode = 'add') {
  if (!model || !processor || !imageEmbeddings || !imageInputs) {
    throw new Error('Image not encoded yet.');
  }

  const reshaped = imageInputs.reshaped_input_sizes[0]; // [height, width]
  const input_points = new Tensor(
    'float32',
    [point.x * reshaped[1], point.y * reshaped[0]],
    [1, 1, 1, 2]
  );
  const input_labels = new Tensor('int64', [BigInt(1)], [1, 1, 1]);

  const { pred_masks, iou_scores } = await model({
    ...imageEmbeddings,
    input_points,
    input_labels,
  });

  const masks = await processor.post_process_masks(
    pred_masks,
    imageInputs.original_sizes,
    imageInputs.reshaped_input_sizes,
    { binarize: false }
  );

  const maskTensor = masks[0];
  const dims = maskTensor.dims;
  const origH = dims[dims.length - 2];
  const origW = dims[dims.length - 1];
  const numMasks = dims.length >= 3 ? dims[dims.length - 3] : 1;
  const stride = origW * origH;
  const rawData = maskTensor.data;
  const scores = Array.from(iou_scores.data).slice(0, numMasks);

  let bestIdx = 0;
  let bestScore = -Infinity;
  for (let i = 0; i < scores.length; i++) {
    if (scores[i] > bestScore) {
      bestScore = scores[i];
      bestIdx = i;
    }
  }

  // For 'remove', slightly loosen logit threshold & dilate outward so outer strokes vanish cleanly
  const isRemove = opMode === 'remove';
  const shift = isRemove ? -0.45 : 0.1;

  let out = new Uint8Array(stride);
  const offset = bestIdx * stride;
  for (let i = 0; i < stride; i++) {
    const logit = rawData[offset + i];
    if (logit <= -3.0) {
      out[i] = 0;
    } else if (logit >= 2.8) {
      out[i] = 255;
    } else {
      const prob = 1 / (1 + Math.exp(-(logit - shift) * 2.2));
      out[i] = Math.round(prob * 255);
    }
  }
  removeTinySpeckles(out, origW, origH);

  if (isRemove) {
    const dilateRadius = Math.max(2, Math.round(Math.max(origW, origH) / 360));
    out = dilateMask(out, origW, origH, dilateRadius);
  }

  self.postMessage(
    {
      type: 'SINGLE_MASK',
      mask: out,
      opMode,
      width: origW,
      height: origH,
    },
    [out.buffer]
  );
}

self.addEventListener('message', async (event) => {
  const { type, data } = event.data;
  try {
    switch (type) {
      case 'LOAD':
        await loadModel(data?.remoteHost);
        break;
      case 'ENCODE':
        await encodeImage(data.imageUrl, data.remoteHost);
        break;
      case 'DECODE':
        await decodePoints(data.points, data.granularity);
        break;
      case 'DECODE_SINGLE':
        await decodeSingleObject(data.point, data.opMode);
        break;
      case 'SELECT_MASK':
        sendSelectedMask(data.granularity);
        break;
      case 'AUTO_RMBG':
        await runAutoRmbg(data.imageUrl, data.remoteHost);
        break;
      case 'RESET_MODEL':
        model = null;
        processor = null;
        rmbgModel = null;
        rmbgProcessor = null;
        imageInputs = null;
        imageEmbeddings = null;
        cachedMasks = null;
        if (data?.remoteHost) activeHost = data.remoteHost;
        break;
      default:
        break;
    }
  } catch (err) {
    console.error('[samWorker error]', err);
    self.postMessage({
      type: 'ERROR',
      message: formatError(err),
    });
  }
});
