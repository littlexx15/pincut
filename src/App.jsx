import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Upload,
  Sparkles,
  Undo2,
  Download,
  Copy,
  Check,
  ShieldCheck,
  Image as ImageIcon,
  Globe,
  RefreshCw,
  Eye,
  Wand2,
  Brush,
  Eraser,
  PlusCircle,
  MinusCircle,
  AlertCircle,
  ChevronDown,
} from 'lucide-react';
import { translations, LANGUAGES, detectInitialLang } from './i18n.js';
import AdSlot from './components/AdSlot.jsx';
import {
  renderCutoutCanvas,
  applyBrushStroke,
  getImagePixels,
  applyMagicWandErase,
  cleanSmallMaskIslands,
  downloadCanvas,
  copyCanvasToClipboard,
  generateSampleImageDataUrl,
} from './utils/canvasExport.js';

const BG_PRESETS = [
  { id: 'transparent', value: null, labelKey: 'bgTransparent' },
  { id: 'white', value: '#FFFFFF', labelKey: 'bgWhite' },
  { id: 'black', value: '#18181B', labelKey: 'bgBlack' },
];

const DEFAULT_WAND_TOLERANCE = 26;
const DEFAULT_FEATHER_PX = 0.4;

export default function App() {
  const [lang, setLang] = useState(detectInitialLang);
  const t = translations[lang] || translations.en;
  const [showFaq, setShowFaq] = useState(false);

  // Worker status
  const [workerStatus, setWorkerStatus] = useState('idle'); // idle | loading | rmbg_running | encoding | ready | error
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadingFile, setLoadingFile] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Image & Mask state
  const [imageUrl, setImageUrl] = useState(null);
  const [imageDims, setImageDims] = useState({ width: 0, height: 0 });
  const [maskData, setMaskData] = useState(null);
  const [maskHistory, setMaskHistory] = useState([]);

  // Tools: 'smartRemove' | 'smartAdd' | 'wand' | 'add' | 'erase'
  const [activeTool, setActiveTool] = useState('smartRemove');
  const [brushSize, setBrushSize] = useState(26);
  const [samEncodedForUrl, setSamEncodedForUrl] = useState(null);
  const [isComparing, setIsComparing] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  // Export options
  const [previewBg, setPreviewBg] = useState(null); // null = transparent
  const [autoCrop, setAutoCrop] = useState(true);
  const [toast, setToast] = useState('');

  const workerRef = useRef(null);
  const imageElRef = useRef(null);
  const imagePixelsRef = useRef(null);
  const cutoutCanvasRef = useRef(null);
  const fileInputRef = useRef(null);
  const currentUrlRef = useRef(null);
  const maskDataRef = useRef(null);
  const pendingSmartClickRef = useRef(null);

  const isBrushingRef = useRef(false);
  const lastBrushPtRef = useRef(null);
  const workingMaskRef = useRef(null);

  useEffect(() => {
    maskDataRef.current = maskData;
  }, [maskData]);

  const showToast = useCallback((msg) => {
    setToast(msg);
    setTimeout(() => {
      setToast((prev) => (prev === msg ? '' : prev));
    }, 2600);
  }, []);

  // Initialize Web Worker (always silently uses built-in local models)
  useEffect(() => {
    const worker = new Worker(new URL('./workers/samWorker.js', import.meta.url), {
      type: 'module',
    });

    worker.onmessage = (event) => {
      const msg = event.data;
      switch (msg.type) {
        case 'STATUS':
          setWorkerStatus(msg.status);
          setErrorMsg('');
          break;
        case 'PROGRESS':
          setWorkerStatus('loading');
          setLoadProgress(msg.progress || 0);
          if (msg.file) setLoadingFile(msg.file);
          break;
        case 'LOADED':
          setLoadProgress(100);
          break;
        case 'RMBG_MASK':
          setMaskData(msg.mask);
          setImageDims({ width: msg.width, height: msg.height });
          setWorkerStatus('ready');
          break;
        case 'ENCODED':
          setImageDims({ width: msg.width, height: msg.height });
          setSamEncodedForUrl(currentUrlRef.current);
          setWorkerStatus('ready');
          // If user clicked before SAM finished encoding, immediately execute that click!
          if (pendingSmartClickRef.current) {
            const pending = pendingSmartClickRef.current;
            pendingSmartClickRef.current = null;
            worker.postMessage({
              type: 'DECODE_SINGLE',
              data: pending,
            });
          }
          break;
        case 'SINGLE_MASK': {
          const prev = maskDataRef.current;
          const samMask = msg.mask;
          const len = samMask.length;
          const next = prev && prev.length === len ? new Uint8Array(prev) : new Uint8Array(len);

          if (prev && prev.length === len) {
            setMaskHistory((hist) => [...hist.slice(-19), new Uint8Array(prev)]);
          }

          if (msg.opMode === 'add') {
            for (let i = 0; i < len; i++) {
              if (samMask[i] > next[i]) next[i] = samMask[i];
            }
          } else {
            // Smooth feathered subtraction + wipe any residual hollow outline rings
            for (let i = 0; i < len; i++) {
              if (samMask[i] > 0) {
                next[i] = Math.round(next[i] * (1 - samMask[i] / 255));
              }
            }
            cleanSmallMaskIslands(next, msg.width, msg.height);
          }
          setMaskData(next);
          break;
        }
        case 'ERROR':
          setWorkerStatus('error');
          setErrorMsg(msg.message);
          break;
        default:
          break;
      }
    };

    worker.onerror = (err) => {
      setWorkerStatus('error');
      setErrorMsg(err?.message || 'Worker runtime error');
    };

    workerRef.current = worker;
    return () => worker.terminate();
  }, []);

  // Load image and immediately run 1-click auto cutout!
  const loadImageUrl = useCallback((url) => {
    currentUrlRef.current = url;
    setImageUrl((prev) => {
      if (prev && prev.startsWith('blob:')) URL.revokeObjectURL(prev);
      return url;
    });
    setMaskData(null);
    setMaskHistory([]);
    setSamEncodedForUrl(null);
    pendingSmartClickRef.current = null;
    setActiveTool('smartRemove');
    setIsComparing(false);
    setErrorMsg('');
    imagePixelsRef.current = null;

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      imageElRef.current = img;
      setImageDims({ width: img.naturalWidth, height: img.naturalHeight });
      workerRef.current?.postMessage({
        type: 'AUTO_RMBG',
        data: { imageUrl: url, remoteHost: 'local' },
      });
    };
    img.src = url;
  }, []);

  const handleFile = useCallback(
    (file) => {
      if (!file || !file.type.startsWith('image/')) return;
      const url = URL.createObjectURL(file);
      loadImageUrl(url);
    },
    [loadImageUrl]
  );

  // Global Ctrl+V paste support
  useEffect(() => {
    const onPaste = (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            handleFile(file);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [handleFile]);

  const pushMaskHistory = useCallback((prevMask) => {
    if (!prevMask) return;
    setMaskHistory((hist) => [...hist.slice(-19), new Uint8Array(prevMask)]);
  }, []);

  const handleUndo = useCallback(() => {
    if (maskHistory.length > 0) {
      const prevMask = maskHistory[maskHistory.length - 1];
      setMaskHistory((hist) => hist.slice(0, -1));
      setMaskData(prevMask);
    }
  }, [maskHistory]);

  // Global Ctrl+Z / Cmd+Z undo shortcut
  useEffect(() => {
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo]);

  // Render live finished cutout canvas whenever maskData changes (outside local-point mode)
  const renderLiveCutout = useCallback(
    (maskToDraw) => {
      if (!cutoutCanvasRef.current || !imageElRef.current || !maskToDraw || !imageDims.width) {
        return;
      }
      const resultCanvas = renderCutoutCanvas(
        imageElRef.current,
        maskToDraw,
        imageDims.width,
        imageDims.height,
        {
          featherPx: DEFAULT_FEATHER_PX,
          edgeShift: 0,
          outlineEnabled: false,
          autoCrop: false,
          backgroundColor: null,
        }
      );
      const dst = cutoutCanvasRef.current;
      dst.width = resultCanvas.width;
      dst.height = resultCanvas.height;
      const ctx = dst.getContext('2d');
      ctx.clearRect(0, 0, dst.width, dst.height);
      ctx.drawImage(resultCanvas, 0, 0);
    },
    [imageDims]
  );

  useEffect(() => {
    renderLiveCutout(maskData);
  }, [maskData, renderLiveCutout]);

  const handleSelectTool = (tool) => {
    setActiveTool(tool);
    // Lazily pre-encode SlimSAM when user picks Smart Add or Smart Remove
    if ((tool === 'smartAdd' || tool === 'smartRemove') && imageUrl && samEncodedForUrl !== imageUrl) {
      workerRef.current?.postMessage({
        type: 'ENCODE',
        data: { imageUrl, remoteHost: 'local' },
      });
    }
  };

  const handleReAuto = () => {
    if (!imageUrl || isBusy) return;
    pushMaskHistory(maskData);
    workerRef.current?.postMessage({
      type: 'AUTO_RMBG',
      data: { imageUrl, remoteHost: 'local' },
    });
  };

  const getImageCoords = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return {
      nx,
      ny,
      px: nx * imageDims.width,
      py: ny * imageDims.height,
      rectWidth: rect.width,
    };
  };

  const handleCanvasPointerDown = (e) => {
    if (workerStatus !== 'ready' || isComparing || e.button !== 0) return;
    e.preventDefault();
    const { nx, ny, px, py, rectWidth } = getImageCoords(e);

    // 1. Cumulative Smart Add / Smart Remove (SlimSAM merged onto existing cutout!)
    if (activeTool === 'smartAdd' || activeTool === 'smartRemove') {
      const opMode = activeTool === 'smartAdd' ? 'add' : 'remove';
      const payload = { point: { x: nx, y: ny }, opMode };
      if (samEncodedForUrl !== imageUrl) {
        pendingSmartClickRef.current = payload;
        workerRef.current?.postMessage({
          type: 'ENCODE',
          data: { imageUrl, remoteHost: 'local' },
        });
      } else {
        workerRef.current?.postMessage({
          type: 'DECODE_SINGLE',
          data: payload,
        });
      }
      return;
    }

    if (!maskData || !imageElRef.current) return;

    // 2. Magic Wand gap punch-out
    if (activeTool === 'wand') {
      if (!imagePixelsRef.current) {
        imagePixelsRef.current = getImagePixels(
          imageElRef.current,
          imageDims.width,
          imageDims.height
        );
      }
      const nextMask = new Uint8Array(maskData);
      const changed = applyMagicWandErase(
        imagePixelsRef.current,
        nextMask,
        imageDims.width,
        imageDims.height,
        px,
        py,
        DEFAULT_WAND_TOLERANCE
      );
      if (changed) {
        pushMaskHistory(maskData);
        setMaskData(nextMask);
      }
      return;
    }

    // 3. Soft Restore / Erase Brush directly on live cutout!
    if (activeTool === 'add' || activeTool === 'erase') {
      pushMaskHistory(maskData);
      const baseMask = new Uint8Array(maskData);
      workingMaskRef.current = baseMask;
      isBrushingRef.current = true;
      lastBrushPtRef.current = { x: px, y: py };

      const scaledRadius = Math.max(2, (brushSize / Math.max(1, rectWidth)) * imageDims.width * 0.5);
      applyBrushStroke(
        baseMask,
        imageDims.width,
        imageDims.height,
        px,
        py,
        px,
        py,
        scaledRadius,
        activeTool === 'add'
      );
      renderLiveCutout(baseMask);
    }
  };

  const handleCanvasPointerMove = (e) => {
    if (!isBrushingRef.current || !workingMaskRef.current) return;
    const { px, py, rectWidth } = getImageCoords(e);
    const prev = lastBrushPtRef.current || { x: px, y: py };
    const scaledRadius = Math.max(2, (brushSize / Math.max(1, rectWidth)) * imageDims.width * 0.5);
    applyBrushStroke(
      workingMaskRef.current,
      imageDims.width,
      imageDims.height,
      prev.x,
      prev.y,
      px,
      py,
      scaledRadius,
      activeTool === 'add'
    );
    lastBrushPtRef.current = { x: px, y: py };
    renderLiveCutout(workingMaskRef.current);
  };

  const handleCanvasPointerUp = () => {
    if (!isBrushingRef.current) return;
    isBrushingRef.current = false;
    lastBrushPtRef.current = null;
    if (workingMaskRef.current) {
      setMaskData(workingMaskRef.current);
      workingMaskRef.current = null;
    }
  };

  const buildFinalExportCanvas = (format) => {
    if (!imageElRef.current || !maskData) return null;
    const bgForExport = format === 'jpg' ? previewBg || '#FFFFFF' : null;
    return renderCutoutCanvas(imageElRef.current, maskData, imageDims.width, imageDims.height, {
      featherPx: DEFAULT_FEATHER_PX,
      edgeShift: 0,
      outlineEnabled: false,
      autoCrop,
      backgroundColor: bgForExport,
    });
  };

  const handleExport = (format) => {
    const canvas = buildFinalExportCanvas(format);
    if (!canvas) {
      showToast(t.noMaskTip);
      return;
    }
    downloadCanvas(canvas, format, 'pincut');
  };

  const handleCopy = async () => {
    const canvas = buildFinalExportCanvas('png');
    if (!canvas) {
      showToast(t.noMaskTip);
      return;
    }
    try {
      await copyCanvasToClipboard(canvas);
      showToast(t.copiedToast);
    } catch {
      showToast(t.copyUnsupported);
    }
  };

  const isBusy =
    workerStatus === 'loading' ||
    workerStatus === 'rmbg_running' ||
    workerStatus === 'encoding';
  const isBrushTool = activeTool === 'add' || activeTool === 'erase';
  const showGhostOriginal = (activeTool === 'add' || activeTool === 'smartAdd') && !isComparing;
  const canUndo = maskHistory.length > 0;

  const currentTip =
    activeTool === 'smartAdd'
      ? t.tipSmartAdd || translations.en.tipSmartAdd
      : activeTool === 'smartRemove'
      ? t.tipSmartRemove || translations.en.tipSmartRemove
      : activeTool === 'add'
      ? t.tipAdd
      : activeTool === 'erase'
      ? t.tipErase
      : t.tipWand;

  return (
    <div
      className="min-h-screen flex flex-col bg-[#F6F6F3] text-[#18181B]"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        const file = e.dataTransfer?.files?.[0];
        if (file) handleFile(file);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) handleFile(file);
          e.target.value = '';
        }}
      />

      {/* Ultra-Clean Top Bar */}
      <header className="sticky top-0 z-30 h-14 px-4 sm:px-6 border-b border-[#E5E5E0] bg-white/85 backdrop-blur-md flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-[#18181B] text-white flex items-center justify-center shadow-sm shrink-0">
            <Sparkles className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="flex items-baseline gap-2.5 truncate">
            <span className="font-semibold tracking-tight text-[15px]">{t.brand}</span>
            <span className="hidden sm:inline text-xs text-zinc-500 truncate">{t.tagline}</span>
          </div>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 border border-emerald-200/70 text-emerald-800 text-xs font-medium">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
            <span>{t.privacyBadge}</span>
          </div>

          <div className="relative flex items-center">
            <Globe className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 pointer-events-none" />
            <select
              aria-label="Language"
              value={lang}
              onChange={(e) => setLang(e.target.value)}
              className="appearance-none text-xs font-medium pl-7 pr-6 py-1.5 rounded-lg border border-[#E5E5E0] bg-white hover:bg-zinc-50 transition cursor-pointer focus:outline-none focus:border-zinc-400"
            >
              {LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
            <ChevronDown className="w-3 h-3 text-zinc-400 absolute right-2 pointer-events-none" />
          </div>
        </div>
      </header>

      {/* Main Studio Area */}
      <main className="flex-1 flex flex-col lg:flex-row max-w-[1380px] w-full mx-auto p-4 sm:p-6 gap-5">
        {/* Center Canvas Stage */}
        <section className="flex-1 flex flex-col min-w-0">
          {!imageUrl ? (
            <div
              className={`flex-1 min-h-[540px] rounded-2xl border-2 border-dashed transition-all flex flex-col items-center justify-center p-8 text-center bg-white shadow-[0_1px_2px_rgba(0,0,0,0.03)] ${
                isDragging
                  ? 'border-emerald-500 bg-emerald-50/40 scale-[0.995]'
                  : 'border-[#DCDCD6] hover:border-zinc-400'
              }`}
            >
              <div className="w-14 h-14 rounded-2xl bg-[#F6F6F3] border border-[#E5E5E0] flex items-center justify-center mb-5">
                <Upload className="w-6 h-6 text-zinc-700" />
              </div>
              <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-zinc-900 mb-2">
                {t.dropTitle}
              </h1>
              <p className="text-sm text-zinc-500 max-w-md mb-7 leading-relaxed">{t.dropSub}</p>

              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="px-5 py-2.5 rounded-xl bg-[#18181B] hover:bg-zinc-800 text-white text-sm font-medium shadow-sm transition flex items-center gap-2"
                >
                  <ImageIcon className="w-4 h-4" />
                  <span>{t.chooseFile}</span>
                </button>
                <button
                  type="button"
                  onClick={() => loadImageUrl(generateSampleImageDataUrl())}
                  className="px-5 py-2.5 rounded-xl bg-white hover:bg-zinc-50 text-zinc-800 text-sm font-medium border border-[#DCDCD6] transition flex items-center gap-2"
                >
                  <Sparkles className="w-4 h-4 text-emerald-600" />
                  <span>{t.trySample}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="flex-1 flex flex-col gap-3">
              {/* Single Clean Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 bg-white border border-[#E5E5E0] rounded-xl px-3 py-2 shadow-[0_1px_2px_rgba(0,0,0,0.02)]">
                {/* Smart AI Tools + Manual Brush Tools (all cumulative on the same cutout!) */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <div className="flex items-center gap-1 bg-[#F4F4F0] p-1 rounded-lg">
                    <button
                      type="button"
                      disabled={isBusy || !maskData}
                      onClick={() => handleSelectTool('smartAdd')}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition disabled:opacity-35 ${
                        activeTool === 'smartAdd'
                          ? 'bg-emerald-600 text-white shadow-sm'
                          : 'text-zinc-700 hover:text-zinc-900'
                      }`}
                    >
                      <PlusCircle className="w-3.5 h-3.5" />
                      <span>{t.toolSmartAdd || translations.en.toolSmartAdd}</span>
                    </button>

                    <button
                      type="button"
                      disabled={isBusy || !maskData}
                      onClick={() => handleSelectTool('smartRemove')}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition disabled:opacity-35 ${
                        activeTool === 'smartRemove'
                          ? 'bg-rose-500 text-white shadow-sm'
                          : 'text-zinc-700 hover:text-zinc-900'
                      }`}
                    >
                      <MinusCircle className="w-3.5 h-3.5" />
                      <span>{t.toolSmartRemove || translations.en.toolSmartRemove}</span>
                    </button>

                    <button
                      type="button"
                      disabled={isBusy || !maskData}
                      onClick={() => handleSelectTool('wand')}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition disabled:opacity-35 ${
                        activeTool === 'wand'
                          ? 'bg-violet-600 text-white shadow-sm'
                          : 'text-zinc-700 hover:text-zinc-900'
                      }`}
                    >
                      <Wand2 className="w-3.5 h-3.5" />
                      <span>{t.toolWand}</span>
                    </button>

                    <div className="w-px h-4 bg-zinc-300 mx-0.5" />

                    <button
                      type="button"
                      disabled={isBusy || !maskData}
                      onClick={() => handleSelectTool('add')}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition disabled:opacity-35 ${
                        activeTool === 'add'
                          ? 'bg-[#18181B] text-white shadow-sm'
                          : 'text-zinc-600 hover:text-zinc-900'
                      }`}
                    >
                      <Brush className="w-3.5 h-3.5" />
                      <span>{t.toolAdd}</span>
                    </button>

                    <button
                      type="button"
                      disabled={isBusy || !maskData}
                      onClick={() => handleSelectTool('erase')}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition disabled:opacity-35 ${
                        activeTool === 'erase'
                          ? 'bg-[#18181B] text-white shadow-sm'
                          : 'text-zinc-600 hover:text-zinc-900'
                      }`}
                    >
                      <Eraser className="w-3.5 h-3.5" />
                      <span>{t.toolErase}</span>
                    </button>
                  </div>

                  {/* Brush size slider only appears when using Restore/Erase brush */}
                  {isBrushTool && (
                    <div className="flex items-center gap-2 bg-[#F4F4F0] px-2.5 py-1.5 rounded-lg text-xs text-zinc-600">
                      <span>{t.brushSize}</span>
                      <input
                        type="range"
                        min="8"
                        max="64"
                        step="2"
                        value={brushSize}
                        onChange={(e) => setBrushSize(parseInt(e.target.value, 10))}
                        className="w-16"
                      />
                    </div>
                  )}
                </div>

                {/* Right Utility Actions */}
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={handleUndo}
                    disabled={!canUndo || isBusy}
                    title="Ctrl+Z"
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-35 transition"
                  >
                    <Undo2 className="w-3.5 h-3.5" />
                    <span>{t.undo}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleReAuto}
                    disabled={isBusy}
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-35 transition"
                  >
                    <Sparkles className="w-3.5 h-3.5 text-emerald-600" />
                    <span>{t.reAuto}</span>
                  </button>

                  <div className="w-px h-4 bg-zinc-200 mx-0.5" />

                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-zinc-700 hover:bg-zinc-100 transition"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>{t.replaceImage}</span>
                  </button>
                </div>
              </div>

              {/* Unified Live Cutout Canvas */}
              <div
                className={`relative flex-1 min-h-[480px] rounded-2xl border border-[#E5E5E0] overflow-hidden flex items-center justify-center p-4 select-none ${
                  !previewBg ? 'bg-checkerboard' : ''
                }`}
                style={previewBg ? { backgroundColor: previewBg } : undefined}
              >
                <div
                  className={`relative inline-block max-w-full max-h-[70vh] rounded-lg overflow-hidden ${
                    workerStatus === 'ready' && !isComparing ? 'cursor-crosshair' : 'cursor-default'
                  }`}
                  onMouseDown={handleCanvasPointerDown}
                  onMouseMove={handleCanvasPointerMove}
                  onMouseUp={handleCanvasPointerUp}
                  onMouseLeave={handleCanvasPointerUp}
                  onContextMenu={(e) => e.preventDefault()}
                >
                  {/* Faint ghost original underneath when using Smart Add or Manual Restore */}
                  {showGhostOriginal && (
                    <img
                      src={imageUrl}
                      alt="Guide"
                      draggable={false}
                      className="absolute inset-0 w-full h-full object-contain opacity-25 pointer-events-none"
                    />
                  )}
                  {maskData ? (
                    <canvas
                      ref={cutoutCanvasRef}
                      className="relative block max-w-full max-h-[70vh] w-auto h-auto object-contain"
                    />
                  ) : (
                    <img
                      src={imageUrl}
                      alt="Loading"
                      draggable={false}
                      className="block max-w-full max-h-[70vh] w-auto h-auto object-contain opacity-60"
                    />
                  )}
                  {/* Keep canvas mounted and overlay original cleanly when comparing */}
                  {isComparing && (
                    <img
                      src={imageUrl}
                      alt="Original"
                      draggable={false}
                      className="absolute inset-0 w-full h-full object-contain pointer-events-none z-10"
                    />
                  )}
                </div>

                {/* Loading / Processing Overlay */}
                {isBusy && (
                  <div className="absolute inset-0 bg-white/80 backdrop-blur-sm flex flex-col items-center justify-center p-6 text-center z-20">
                    <div className="w-9 h-9 rounded-full border-[3px] border-zinc-200 border-t-zinc-900 animate-spin mb-3.5" />
                    <p className="text-sm font-medium text-zinc-900">
                      {workerStatus === 'loading'
                        ? `${t.modelLoading} (${loadProgress}%)`
                        : workerStatus === 'rmbg_running'
                        ? t.rmbgRunning
                        : t.samEncoding}
                    </p>
                    {workerStatus === 'loading' && (
                      <>
                        <div className="w-56 h-1.5 bg-zinc-200 rounded-full overflow-hidden mt-3">
                          <div
                            className="h-full bg-emerald-500 transition-all duration-200"
                            style={{ width: `${Math.max(4, loadProgress)}%` }}
                          />
                        </div>
                        <p className="text-xs text-zinc-500 mt-2 max-w-xs">
                          {loadingFile ? `${loadingFile} · ` : ''}
                          {t.modelHint}
                        </p>
                      </>
                    )}
                  </div>
                )}

                {/* Error Overlay */}
                {workerStatus === 'error' && (
                  <div className="absolute inset-0 bg-white/90 backdrop-blur-sm flex flex-col items-center justify-center p-6 text-center z-20">
                    <AlertCircle className="w-8 h-8 text-rose-500 mb-3" />
                    <p className="text-sm font-medium text-zinc-900 max-w-md mb-4">
                      {t.errorPrefix}
                      {errorMsg}
                    </p>
                    <button
                      type="button"
                      onClick={handleReAuto}
                      className="px-4 py-2 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 transition"
                    >
                      {t.retry}
                    </button>
                  </div>
                )}

                {/* Bottom subtle hint */}
                {workerStatus === 'ready' && !isComparing && (
                  <div className="hidden sm:block absolute bottom-3 left-1/2 -translate-x-1/2 px-3.5 py-1.5 rounded-full bg-zinc-900/75 text-white text-xs backdrop-blur-md shadow-sm pointer-events-none whitespace-nowrap">
                    {currentTip}
                  </div>
                )}

                {/* Bottom-Right Click-to-Toggle Compare Button */}
                {workerStatus === 'ready' && maskData && (
                  <button
                    type="button"
                    onClick={() => setIsComparing((prev) => !prev)}
                    className={`absolute bottom-3 right-3 z-20 flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-medium shadow-md border transition select-none ${
                      isComparing
                        ? 'bg-[#18181B] text-white border-[#18181B]'
                        : 'bg-white/95 hover:bg-white text-zinc-800 border-[#E5E5E0] backdrop-blur-md'
                    }`}
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>{isComparing ? t.compareBack : t.compareHold}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </section>

        {/* Minimal Right Export Sidebar (Only 2 Clean Cards) */}
        <aside className="w-full lg:w-[290px] shrink-0 flex flex-col gap-4">
          {/* Card 1: Minimal Preview / Export Background */}
          <div className="bg-white border border-[#E5E5E0] rounded-2xl p-4 shadow-[0_1px_2px_rgba(0,0,0,0.02)] space-y-3">
            <div className="text-xs font-semibold text-zinc-800">{t.bgSection}</div>
            <div className="grid grid-cols-4 gap-2.5">
              {BG_PRESETS.map((bg) => (
                <button
                  key={bg.id}
                  type="button"
                  onClick={() => setPreviewBg(bg.value)}
                  className="flex flex-col items-center gap-1.5 group"
                >
                  <span
                    style={bg.value ? { backgroundColor: bg.value } : undefined}
                    className={`w-9 h-9 rounded-full border transition ${
                      !bg.value ? 'bg-checkerboard' : ''
                    } ${
                      previewBg === bg.value
                        ? 'ring-2 ring-zinc-900 ring-offset-2 border-zinc-400'
                        : 'border-zinc-300 group-hover:scale-105'
                    }`}
                  />
                  <span className="text-[11px] text-zinc-500">{t[bg.labelKey]}</span>
                </button>
              ))}
              <label className="flex flex-col items-center gap-1.5 cursor-pointer group">
                <span className="w-9 h-9 rounded-full border border-zinc-300 overflow-hidden group-hover:scale-105 transition flex items-center justify-center bg-gradient-to-tr from-rose-400 via-amber-300 to-sky-400">
                  <input
                    type="color"
                    value={previewBg || '#ffffff'}
                    onChange={(e) => setPreviewBg(e.target.value)}
                    className="opacity-0 w-full h-full cursor-pointer"
                  />
                </span>
                <span className="text-[11px] text-zinc-500">{t.bgCustom}</span>
              </label>
            </div>
          </div>

          {/* Card 2: Export Actions */}
          <div className="bg-white border border-[#E5E5E0] rounded-2xl p-4 shadow-[0_1px_2px_rgba(0,0,0,0.02)] space-y-2.5">
            <div className="text-xs font-semibold text-zinc-800 mb-1">{t.exportSection}</div>

            <button
              type="button"
              disabled={!maskData}
              onClick={() => handleExport('png')}
              className="w-full py-2.5 px-4 rounded-xl bg-[#18181B] hover:bg-zinc-800 disabled:bg-zinc-200 disabled:text-zinc-400 text-white text-sm font-medium transition flex items-center justify-center gap-2 shadow-sm"
            >
              <Download className="w-4 h-4" />
              <span>{t.downloadPng}</span>
            </button>

            <button
              type="button"
              disabled={!maskData}
              onClick={handleCopy}
              className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-zinc-100 disabled:text-zinc-400 text-white text-sm font-medium transition flex items-center justify-center gap-2"
            >
              <Copy className="w-4 h-4" />
              <span>{t.copyClipboard}</span>
            </button>

            <button
              type="button"
              disabled={!maskData}
              onClick={() => handleExport('jpg')}
              className="w-full py-2 px-4 rounded-xl bg-[#F6F6F3] hover:bg-zinc-200/70 disabled:opacity-40 text-zinc-800 text-xs font-medium transition flex items-center justify-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{t.downloadJpg}</span>
            </button>

            <label className="pt-2.5 mt-1 border-t border-zinc-100 flex items-center justify-between cursor-pointer">
              <span className="text-xs text-zinc-500">{t.autoCrop}</span>
              <input
                type="checkbox"
                checked={autoCrop}
                onChange={(e) => setAutoCrop(e.target.checked)}
                className="w-3.5 h-3.5 accent-zinc-900 rounded cursor-pointer"
              />
            </label>
          </div>

          {/* Tasteful Sidebar Ad Slot (hidden until VITE_ADSENSE_CLIENT is set) */}
          <AdSlot
            slotId={import.meta.env.VITE_ADSENSE_SLOT_SIDEBAR}
            format="rectangle"
            className="min-h-[250px]"
          />
        </aside>
      </main>

      {/* Bottom Banner Ad Slot (hidden until VITE_ADSENSE_CLIENT is set) */}
      <div className="max-w-[1380px] w-full mx-auto px-4 sm:px-6">
        <AdSlot
          slotId={import.meta.env.VITE_ADSENSE_SLOT_BANNER}
          format="horizontal"
          className="min-h-[90px] mb-4"
        />
      </div>

      {/* Collapsible SEO FAQ & Privacy Policy (AdSense-ready, zero clutter) */}
      <section className="max-w-[1380px] w-full mx-auto px-4 sm:px-6 pb-4">
        <div className="border-t border-[#E5E5E0] pt-3 flex flex-col items-center">
          <button
            type="button"
            onClick={() => setShowFaq((v) => !v)}
            className="inline-flex items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-800 transition py-1"
          >
            <span>{t.faqTitle}</span>
            <ChevronDown
              className={`w-3.5 h-3.5 transition-transform ${showFaq ? 'rotate-180' : ''}`}
            />
          </button>

          {showFaq && (
            <div className="w-full max-w-3xl mt-3 mb-2 bg-white border border-[#E5E5E0] rounded-2xl p-5 text-left space-y-4 shadow-[0_1px_2px_rgba(0,0,0,0.02)]">
              <div className="space-y-3">
                {t.faqItems.map((item, idx) => (
                  <div key={idx} className="space-y-1">
                    <h2 className="text-xs font-semibold text-zinc-800">{item.q}</h2>
                    <p className="text-xs text-zinc-500 leading-relaxed">{item.a}</p>
                  </div>
                ))}
              </div>
              <div className="pt-3 border-t border-zinc-100 space-y-1">
                <h2 className="text-xs font-semibold text-zinc-800">{t.privacyTitle}</h2>
                <p className="text-xs text-zinc-500 leading-relaxed">{t.privacyText}</p>
              </div>
            </div>
          )}
        </div>
      </section>

      <footer className="pb-5 px-6 text-center text-xs text-zinc-400">{t.footerNote}</footer>

      {toast && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-xl bg-zinc-900 text-white text-xs font-medium shadow-lg flex items-center gap-2 animate-fade-in">
          <Check className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}
