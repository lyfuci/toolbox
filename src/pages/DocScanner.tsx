import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowLeftRight,
  Download,
  Eraser,
  FileDown,
  Image as ImageIcon,
  Loader2,
  Paintbrush,
  Printer,
  RotateCcw,
  RotateCw,
  Scan,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { FileDrop } from '@/components/FileDrop'
import { CardStageCanvas } from '@/components/doc-scanner/CardStageCanvas'
import { cn } from '@/lib/utils'
import {
  A4_MM,
  DOC_PRESETS,
  PRINT_DPI,
  a4DimensionsPx,
  applyRoundedCornerMask,
  applyScanFilter,
  applyTouchupStrokes,
  cleanBorderArtifacts,
  computeA4SheetLayout,
  computeOutputPx,
  defaultQuad,
  detectQuadClassical,
  getDocPreset,
  isConvexQuad,
  mmToPx,
  resolvePresetMm,
  rotateQuad90CW,
  warpPerspectiveRGBA,
  type A4LayoutMode,
  type DocPresetId,
  type Quad,
  type ScanFilterMode,
  type TouchupStroke,
  type TouchupStrokeMode,
} from '@/lib/doc-scanner'
import {
  DOCALIGNER_MODEL_BYTES,
  clearAiModelCache,
  detectQuadWithAi,
  isAiModelCached,
  loadAiModelFromFile,
  type AiProgressEvent,
} from '@/lib/doc-scanner-ai'
import { PAGE_SIZES_PT, buildPdf } from '@/lib/images-to-pdf'

const MAX_SOURCE_DIM = 2200
const PREVIEW_DPI = 110

type SlotIndex = 0 | 1

type CardSlot = {
  sourceCanvas: HTMLCanvasElement
  width: number
  height: number
  fileName: string
  /** Live quad updated smoothly during drag. */
  quad: Quad
  /** Committed quad used for warp/preview so corner dragging stays 60fps. */
  committedQuad: Quad
  strokes: TouchupStroke[]
  detectSource: 'default' | 'classical' | 'ai' | 'manual'
}

const FILTER_MODES: readonly ScanFilterMode[] = [
  'color-scan',
  'photocopy',
  'bw-document',
  'grayscale',
  'original',
]

const LAYOUT_MODES: readonly A4LayoutMode[] = [
  'dual-vertical',
  'dual-horizontal',
  'single-center',
  'two-sets',
]

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, mime, quality))
}

function fmtMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function decodeFileToCanvas(file: File): Promise<{
  canvas: HTMLCanvasElement
  width: number
  height: number
}> {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' })
  try {
    const longest = Math.max(bmp.width, bmp.height)
    const scale = longest > MAX_SOURCE_DIM ? MAX_SOURCE_DIM / longest : 1
    const w = Math.max(16, Math.round(bmp.width * scale))
    const h = Math.max(16, Math.round(bmp.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('canvas 2d context unavailable')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, w, h)
    ctx.drawImage(bmp, 0, 0, w, h)
    return { canvas, width: w, height: h }
  } finally {
    bmp.close?.()
  }
}

function rotateCanvas90CW(src: HTMLCanvasElement): HTMLCanvasElement {
  const out = document.createElement('canvas')
  out.width = src.height
  out.height = src.width
  const ctx = out.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('canvas 2d context unavailable')
  ctx.translate(out.width, 0)
  ctx.rotate(Math.PI / 2)
  ctx.drawImage(src, 0, 0)
  return out
}

function renderRectifiedCard(
  slot: CardSlot,
  opts: {
    width: number
    height: number
    cornerRadiusPx: number
    edgeInsetPx: number
    filter: ScanFilterMode
    autoCleanEdges: boolean
  },
): HTMLCanvasElement {
  const srcCtx = slot.sourceCanvas.getContext('2d', { willReadFrequently: true })
  const out = document.createElement('canvas')
  out.width = opts.width
  out.height = opts.height
  const outCtx = out.getContext('2d')
  if (!srcCtx || !outCtx) return out

  const srcPixels = srcCtx.getImageData(0, 0, slot.width, slot.height).data
  const quad = isConvexQuad(slot.committedQuad)
    ? slot.committedQuad
    : defaultQuad(slot.width, slot.height)

  let pixels = warpPerspectiveRGBA(
    srcPixels,
    slot.width,
    slot.height,
    quad,
    opts.width,
    opts.height,
    { edgeInsetPx: opts.edgeInsetPx },
  )

  if (slot.strokes.length > 0) {
    pixels = applyTouchupStrokes(pixels, opts.width, opts.height, slot.strokes)
  }

  pixels = applyScanFilter(pixels, opts.width, opts.height, opts.filter)

  if (opts.autoCleanEdges) {
    pixels = cleanBorderArtifacts(pixels, opts.width, opts.height, opts.cornerRadiusPx).data
  }

  if (opts.cornerRadiusPx > 0.5) {
    pixels = applyRoundedCornerMask(pixels, opts.width, opts.height, opts.cornerRadiusPx)
  }

  const copy = new Uint8ClampedArray(pixels.length)
  copy.set(pixels)
  outCtx.putImageData(new ImageData(copy, opts.width, opts.height), 0, 0)
  return out
}

function drawRoundedBorderPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.lineTo(x + w - rad, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad)
  ctx.lineTo(x + w, y + h - rad)
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h)
  ctx.lineTo(x + rad, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad)
  ctx.lineTo(x, y + rad)
  ctx.quadraticCurveTo(x, y, x + rad, y)
  ctx.closePath()
}

function drawCutGuides(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  dpi: number,
) {
  const scale = dpi / 110
  ctx.save()
  // Ultra-subtle dashed rounded outline matching the physical card perimeter.
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)'
  ctx.lineWidth = Math.max(1, 0.9 * scale)
  ctx.setLineDash([4 * scale, 4 * scale])
  drawRoundedBorderPath(ctx, x, y, w, h, r)
  ctx.stroke()

  // Crisp corner registration ticks outside the bounding box.
  const tick = Math.round(5.5 * scale)
  const gap = Math.round(2.5 * scale)
  ctx.setLineDash([])
  ctx.strokeStyle = 'rgba(100, 116, 139, 0.7)'
  ctx.lineWidth = Math.max(1, 1 * scale)
  const corners: Array<[number, number, number, number]> = [
    [x, y, -1, -1],
    [x + w, y, 1, -1],
    [x, y + h, -1, 1],
    [x + w, y + h, 1, 1],
  ]
  for (const [cx, cy, dx, dy] of corners) {
    ctx.beginPath()
    ctx.moveTo(cx + dx * gap, cy)
    ctx.lineTo(cx + dx * (gap + tick), cy)
    ctx.moveTo(cx, cy + dy * gap)
    ctx.lineTo(cx, cy + dy * (gap + tick))
    ctx.stroke()
  }
  ctx.restore()
}

function drawTiledWatermark(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  text: string,
  opacityPct: number,
  dpi: number,
) {
  const clean = text.trim()
  if (!clean) return
  const scale = dpi / 110
  ctx.save()
  drawRoundedBorderPath(ctx, x, y, w, h, r)
  ctx.clip()

  ctx.translate(x + w / 2, y + h / 2)
  ctx.rotate((-26 * Math.PI) / 180)
  const fontSize = Math.max(11, Math.round(13.5 * scale))
  ctx.font = `600 ${fontSize}px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`
  ctx.fillStyle = `rgba(71, 85, 105, ${Math.max(0.05, Math.min(0.6, opacityPct / 100))})`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'

  const textWidth = Math.max(ctx.measureText(clean).width, 60 * scale)
  const stepX = textWidth + 36 * scale
  const stepY = 48 * scale
  const span = Math.hypot(w, h) * 0.75

  for (let row = -span; row <= span; row += stepY) {
    const offset = Math.round(row / stepY) % 2 === 0 ? 0 : stepX * 0.5
    for (let col = -span; col <= span; col += stepX) {
      ctx.fillText(clean, col + offset, row)
    }
  }
  ctx.restore()
}

function renderA4Sheet(
  target: HTMLCanvasElement,
  cards: readonly [HTMLCanvasElement | null, HTMLCanvasElement | null],
  opts: {
    cardWidthMm: number
    cardHeightMm: number
    cornerRadiusMm: number
    layoutMode: A4LayoutMode
    dpi: number
    showCutGuides: boolean
    watermarkEnabled: boolean
    watermarkText: string
    watermarkOpacity: number
  },
) {
  const layout = computeA4SheetLayout({
    cardWidthMm: opts.cardWidthMm,
    cardHeightMm: opts.cardHeightMm,
    cornerRadiusMm: opts.cornerRadiusMm,
    layoutMode: opts.layoutMode,
    hasFront: Boolean(cards[0]),
    hasBack: Boolean(cards[1]),
    dpi: opts.dpi,
  })
  target.width = layout.pageW
  target.height = layout.pageH
  const ctx = target.getContext('2d')
  if (!ctx) return
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, layout.pageW, layout.pageH)

  const isFullPage =
    opts.cardWidthMm >= A4_MM.width - 1 && opts.cardHeightMm >= A4_MM.height - 1

  for (const p of layout.placements) {
    const card = cards[p.slotIndex]
    if (!card) continue
    ctx.drawImage(card, p.x, p.y, p.w, p.h)
    if (opts.watermarkEnabled && opts.watermarkText.trim()) {
      drawTiledWatermark(
        ctx,
        p.x,
        p.y,
        p.w,
        p.h,
        p.cornerRadiusPx,
        opts.watermarkText,
        opts.watermarkOpacity,
        opts.dpi,
      )
    }
    if (opts.showCutGuides && !isFullPage) {
      drawCutGuides(ctx, p.x, p.y, p.w, p.h, p.cornerRadiusPx, opts.dpi)
    }
  }
}

export function DocScannerPage() {
  const { t } = useTranslation()

  // Document preset & slot state
  const [presetId, setPresetId] = useState<DocPresetId>('id-card')
  const preset = useMemo(() => getDocPreset(presetId), [presetId])
  const [slots, setSlots] = useState<[CardSlot | null, CardSlot | null]>([null, null])
  const [activeSlot, setActiveSlot] = useState<SlotIndex>(0)

  // Editor & enhancement options
  const [editorMode, setEditorMode] = useState<'corners' | 'touchup'>('corners')
  const [brushMode, setBrushMode] = useState<TouchupStrokeMode>('inpaint')
  const [brushSizePct, setBrushSizePct] = useState(4.5)
  const [cornerRadiusMm, setCornerRadiusMm] = useState(3.18)
  const [edgeInsetMm, setEdgeInsetMm] = useState(0.8)
  const [filterMode, setFilterMode] = useState<ScanFilterMode>('color-scan')
  const [autoCleanEdges, setAutoCleanEdges] = useState(true)
  const [layoutMode, setLayoutMode] = useState<A4LayoutMode>('dual-vertical')
  const [showCutGuides, setShowCutGuides] = useState(false)
  const [watermarkEnabled, setWatermarkEnabled] = useState(false)
  const [watermarkText, setWatermarkText] = useState(() => t('pages.docScanner.watermarkDefault'))
  const [watermarkOpacity, setWatermarkOpacity] = useState(20)

  // External-CDN AI model state
  const [aiCached, setAiCached] = useState(false)
  const [aiBusy, setAiBusy] = useState<AiProgressEvent | null>(null)
  const [showAiSettings, setShowAiSettings] = useState(false)
  const [customModelUrl, setCustomModelUrl] = useState('')
  const [exportBusy, setExportBusy] = useState(false)

  const a4PreviewRef = useRef<HTMLCanvasElement>(null)
  const frontInputRef = useRef<HTMLInputElement>(null)
  const backInputRef = useRef<HTMLInputElement>(null)
  const localModelInputRef = useRef<HTMLInputElement>(null)
  const printCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    void isAiModelCached().then(setAiCached)
    return () => {
      printCleanupRef.current?.()
      printCleanupRef.current = null
    }
  }, [])

  const currentSlot = slots[activeSlot]
  const hasAnySlot = Boolean(slots[0] || slots[1])

  const selectPreset = (id: DocPresetId) => {
    const next = getDocPreset(id)
    setPresetId(id)
    setCornerRadiusMm(next.cornerRadiusMm)
    setAutoCleanEdges(id === 'id-card' || id === 'driver-license')
    setLayoutMode(next.dualSided ? 'dual-vertical' : 'single-center')
    if (!next.dualSided && (slots[0] || !slots[1])) setActiveSlot(0)
  }

  const loadFilesIntoSlots = useCallback(
    async (files: File[], targetSlot?: SlotIndex) => {
      const imgs = files.filter((f) => f.type.startsWith('image/'))
      if (!imgs.length) {
        toast.error(t('pages.docScanner.errNotImage'))
        return
      }

      try {
        const decoded = await Promise.all(
          imgs.slice(0, 2).map(async (file) => {
            const { canvas, width, height } = await decodeFileToCanvas(file)
            const ctx = canvas.getContext('2d', { willReadFrequently: true })
            let quad = defaultQuad(width, height)
            let detectSource: CardSlot['detectSource'] = 'default'
            if (ctx) {
              const rgba = ctx.getImageData(0, 0, width, height).data
              const detected = detectQuadClassical(rgba, width, height)
              if (detected) {
                quad = detected
                detectSource = 'classical'
              }
            }
            return {
              sourceCanvas: canvas,
              width,
              height,
              fileName: file.name,
              quad,
              committedQuad: quad,
              strokes: [],
              detectSource,
            } satisfies CardSlot
          }),
        )

        setSlots((prev) => {
          const next: [CardSlot | null, CardSlot | null] = [prev[0], prev[1]]
          if (decoded.length === 2 && targetSlot === undefined) {
            next[0] = decoded[0]
            next[1] = decoded[1]
          } else {
            const dest: SlotIndex =
              targetSlot !== undefined
                ? targetSlot
                : !prev[0]
                  ? 0
                  : preset.dualSided && !prev[1]
                    ? 1
                    : activeSlot
            next[dest] = decoded[0]
          }
          return next
        })

        if (targetSlot !== undefined) {
          setActiveSlot(targetSlot)
        } else if (decoded.length === 1 && slots[0] && !slots[1] && preset.dualSided) {
          setActiveSlot(1)
        } else {
          setActiveSlot(0)
        }
        setEditorMode('corners')
      } catch (e) {
        toast.error(t('pages.docScanner.errDecode', { error: e instanceof Error ? e.message : String(e) }))
      }
    },
    [activeSlot, preset.dualSided, slots, t],
  )

  // Clipboard paste (Ctrl+V) support for screenshots / copied photos.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items
      if (!items) return
      const files: File[] = []
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const f = item.getAsFile()
          if (f) files.push(f)
        }
      }
      if (files.length) {
        e.preventDefault()
        void loadFilesIntoSlots(files)
      }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [loadFilesIntoSlots])

  const updateSlot = useCallback((idx: SlotIndex, updater: (prev: CardSlot) => CardSlot) => {
    setSlots((prev) => {
      const target = prev[idx]
      if (!target) return prev
      const next: [CardSlot | null, CardSlot | null] = [prev[0], prev[1]]
      next[idx] = updater(target)
      return next
    })
  }, [])

  const removeSlot = (idx: SlotIndex) => {
    setSlots((prev) => {
      const next: [CardSlot | null, CardSlot | null] = [prev[0], prev[1]]
      next[idx] = null
      return next
    })
    if (activeSlot === idx) {
      const other: SlotIndex = idx === 0 ? 1 : 0
      if (slots[other]) setActiveSlot(other)
    }
  }

  const swapSlots = () => {
    setSlots(([a, b]) => [b, a])
  }

  const runClassicalDetect = () => {
    if (!currentSlot) return
    const ctx = currentSlot.sourceCanvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    const rgba = ctx.getImageData(0, 0, currentSlot.width, currentSlot.height).data
    const found = detectQuadClassical(rgba, currentSlot.width, currentSlot.height)
    if (!found) {
      toast.info(t('pages.docScanner.classicalMiss'))
      return
    }
    updateSlot(activeSlot, (s) => ({
      ...s,
      quad: found,
      committedQuad: found,
      detectSource: 'classical',
    }))
    toast.success(t('pages.docScanner.classicalHit'))
  }

  const runAiDetect = async () => {
    if (!currentSlot || aiBusy) return
    const ctx = currentSlot.sourceCanvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    const rgba = ctx.getImageData(0, 0, currentSlot.width, currentSlot.height).data
    setAiBusy({ stage: 'checking-cache' })
    try {
      const result = await detectQuadWithAi(rgba, currentSlot.width, currentSlot.height, {
        onProgress: setAiBusy,
        customUrl: customModelUrl.trim() || undefined,
      })
      setAiCached(true)
      if (!result) {
        toast.info(t('pages.docScanner.aiMiss'))
        return
      }
      updateSlot(activeSlot, (s) => ({
        ...s,
        quad: result.quad,
        committedQuad: result.quad,
        detectSource: 'ai',
      }))
      toast.success(
        t('pages.docScanner.aiHit', {
          conf: Math.round(result.minConfidence * 100),
        }),
      )
    } catch (e) {
      toast.error(
        t('pages.docScanner.aiErr', {
          error: e instanceof Error ? e.message : String(e),
        }),
      )
    } finally {
      setAiBusy(null)
    }
  }

  const handleLoadLocalModel = async (file: File) => {
    setAiBusy({ stage: 'initializing' })
    try {
      await loadAiModelFromFile(file)
      setAiCached(true)
      toast.success(t('pages.docScanner.localModelLoaded', { name: file.name }))
    } catch (e) {
      toast.error(t('pages.docScanner.aiErr', { error: e instanceof Error ? e.message : String(e) }))
    } finally {
      setAiBusy(null)
    }
  }

  const handleClearModelCache = async () => {
    await clearAiModelCache()
    setAiCached(false)
    toast.success(t('pages.docScanner.cacheCleared'))
  }

  const rotateActive = () => {
    if (!currentSlot) return
    const rotated = rotateCanvas90CW(currentSlot.sourceCanvas)
    const nextQuad = rotateQuad90CW(currentSlot.quad, currentSlot.height)
    updateSlot(activeSlot, (s) => ({
      ...s,
      sourceCanvas: rotated,
      width: rotated.width,
      height: rotated.height,
      quad: nextQuad,
      committedQuad: nextQuad,
      strokes: [],
    }))
  }

  const resetQuad = () => {
    if (!currentSlot) return
    const q = defaultQuad(currentSlot.width, currentSlot.height)
    updateSlot(activeSlot, (s) => ({ ...s, quad: q, committedQuad: q, detectSource: 'default' }))
  }

  // Destructure committed slot fields so live 60fps corner dragging (`quad`)
  // never triggers expensive perspective warp / PatchMatch re-renders.
  const slot0 = slots[0]
  const slot1 = slots[1]
  const slot0Src = slot0?.sourceCanvas
  const slot0Quad = slot0?.committedQuad
  const slot0Strokes = slot0?.strokes
  const slot1Src = slot1?.sourceCanvas
  const slot1Quad = slot1?.committedQuad
  const slot1Strokes = slot1?.strokes

  // Physical card size (derived from primary quad if preset is 'auto').
  const resolvedMm = useMemo(() => {
    const refQuad = slot0Quad ?? slot1Quad
    return resolvePresetMm(preset, refQuad)
  }, [preset, slot0Quad, slot1Quad])

  // Rectified preview canvases (110 DPI — instant UI updates while keeping crisp detail).
  const previewCard0 = useMemo(() => {
    if (!slot0Src || !slot0Quad || !slot0Strokes) return null
    const size = computeOutputPx(preset, slot0Quad, PREVIEW_DPI)
    return renderRectifiedCard(
      {
        sourceCanvas: slot0Src,
        width: slot0Src.width,
        height: slot0Src.height,
        fileName: '',
        quad: slot0Quad,
        committedQuad: slot0Quad,
        strokes: slot0Strokes,
        detectSource: 'manual',
      },
      {
        width: size.width,
        height: size.height,
        cornerRadiusPx: cornerRadiusMm > 0 ? mmToPx(cornerRadiusMm, PREVIEW_DPI) : 0,
        edgeInsetPx: edgeInsetMm > 0 ? mmToPx(edgeInsetMm, PREVIEW_DPI) : 0,
        filter: filterMode,
        autoCleanEdges,
      },
    )
  }, [slot0Src, slot0Quad, slot0Strokes, preset, cornerRadiusMm, edgeInsetMm, filterMode, autoCleanEdges])

  const previewCard1 = useMemo(() => {
    if (!slot1Src || !slot1Quad || !slot1Strokes) return null
    const size = computeOutputPx(preset, slot1Quad, PREVIEW_DPI)
    return renderRectifiedCard(
      {
        sourceCanvas: slot1Src,
        width: slot1Src.width,
        height: slot1Src.height,
        fileName: '',
        quad: slot1Quad,
        committedQuad: slot1Quad,
        strokes: slot1Strokes,
        detectSource: 'manual',
      },
      {
        width: size.width,
        height: size.height,
        cornerRadiusPx: cornerRadiusMm > 0 ? mmToPx(cornerRadiusMm, PREVIEW_DPI) : 0,
        edgeInsetPx: edgeInsetMm > 0 ? mmToPx(edgeInsetMm, PREVIEW_DPI) : 0,
        filter: filterMode,
        autoCleanEdges,
      },
    )
  }, [slot1Src, slot1Quad, slot1Strokes, preset, cornerRadiusMm, edgeInsetMm, filterMode, autoCleanEdges])

  const activePreviewCard = activeSlot === 0 ? previewCard0 : previewCard1

  // Render live 1:1 A4 preview whenever any slot or option changes.
  useEffect(() => {
    const canvas = a4PreviewRef.current
    if (!canvas) return
    renderA4Sheet(canvas, [previewCard0, previewCard1], {
      cardWidthMm: resolvedMm.widthMm,
      cardHeightMm: resolvedMm.heightMm,
      cornerRadiusMm,
      layoutMode,
      dpi: PREVIEW_DPI,
      showCutGuides,
      watermarkEnabled,
      watermarkText,
      watermarkOpacity,
    })
  }, [
    previewCard0,
    previewCard1,
    resolvedMm,
    cornerRadiusMm,
    layoutMode,
    showCutGuides,
    watermarkEnabled,
    watermarkText,
    watermarkOpacity,
  ])

  /** Build a full-resolution 300 DPI A4 canvas for PDF / Print / PNG export. */
  const buildFullResA4Canvas = useCallback((): HTMLCanvasElement => {
    const renderSlot300 = (slot: CardSlot | null): HTMLCanvasElement | null => {
      if (!slot) return null
      const size = computeOutputPx(preset, slot.committedQuad, PRINT_DPI)
      return renderRectifiedCard(slot, {
        width: size.width,
        height: size.height,
        cornerRadiusPx: cornerRadiusMm > 0 ? mmToPx(cornerRadiusMm, PRINT_DPI) : 0,
        edgeInsetPx: edgeInsetMm > 0 ? mmToPx(edgeInsetMm, PRINT_DPI) : 0,
        filter: filterMode,
        autoCleanEdges,
      })
    }
    const c0 = renderSlot300(slots[0])
    const c1 = renderSlot300(slots[1])
    const sheet = document.createElement('canvas')
    renderA4Sheet(sheet, [c0, c1], {
      cardWidthMm: resolvedMm.widthMm,
      cardHeightMm: resolvedMm.heightMm,
      cornerRadiusMm,
      layoutMode,
      dpi: PRINT_DPI,
      showCutGuides,
      watermarkEnabled,
      watermarkText,
      watermarkOpacity,
    })
    if (c0) { c0.width = 0; c0.height = 0 }
    if (c1) { c1.width = 0; c1.height = 0 }
    return sheet
  }, [
    slots,
    preset,
    cornerRadiusMm,
    edgeInsetMm,
    filterMode,
    autoCleanEdges,
    resolvedMm,
    layoutMode,
    showCutGuides,
    watermarkEnabled,
    watermarkText,
    watermarkOpacity,
  ])

  const exportA4Pdf = async () => {
    if (!hasAnySlot || exportBusy) return
    setExportBusy(true)
    try {
      const sheet = buildFullResA4Canvas()
      const blob = await canvasToBlob(sheet, 'image/jpeg', 0.94)
      const w = sheet.width
      const h = sheet.height
      sheet.width = 0
      sheet.height = 0
      if (!blob) throw new Error('canvas.toBlob returned null')
      const [pageW, pageH] = PAGE_SIZES_PT.a4
      const pdfBytes = buildPdf(
        [
          {
            width: w,
            height: h,
            data: new Uint8Array(await blob.arrayBuffer()),
            filter: 'DCTDecode',
            layout: { pageW, pageH, x: 0, y: 0, w: pageW, h: pageH },
          },
        ],
        { title: `scan-${presetId}-a4`, date: new Date() },
      )
      const url = URL.createObjectURL(new Blob([pdfBytes as BlobPart], { type: 'application/pdf' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `scan-${presetId}-a4.pdf`
      a.click()
      URL.revokeObjectURL(url)
      toast.success(t('pages.docScanner.pdfExported'))
    } catch (e) {
      toast.error(t('pages.docScanner.errExport', { error: e instanceof Error ? e.message : String(e) }))
    } finally {
      setExportBusy(false)
    }
  }

  const exportA4Png = async () => {
    if (!hasAnySlot || exportBusy) return
    setExportBusy(true)
    try {
      const sheet = buildFullResA4Canvas()
      const blob = await canvasToBlob(sheet, 'image/png')
      sheet.width = 0
      sheet.height = 0
      if (!blob) throw new Error('canvas.toBlob returned null')
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `scan-${presetId}-a4-300dpi.png`
      a.click()
      URL.revokeObjectURL(url)
      toast.success(t('pages.docScanner.pngExported'))
    } catch (e) {
      toast.error(t('pages.docScanner.errExport', { error: e instanceof Error ? e.message : String(e) }))
    } finally {
      setExportBusy(false)
    }
  }

  const exportSingleCardPng = async () => {
    if (!currentSlot || exportBusy) return
    setExportBusy(true)
    try {
      const size = computeOutputPx(preset, currentSlot.committedQuad, PRINT_DPI)
      const card = renderRectifiedCard(currentSlot, {
        width: size.width,
        height: size.height,
        cornerRadiusPx: cornerRadiusMm > 0 ? mmToPx(cornerRadiusMm, PRINT_DPI) : 0,
        edgeInsetPx: edgeInsetMm > 0 ? mmToPx(edgeInsetMm, PRINT_DPI) : 0,
        filter: filterMode,
        autoCleanEdges,
      })
      if (watermarkEnabled && watermarkText.trim()) {
        const ctx = card.getContext('2d')
        if (ctx) {
          drawTiledWatermark(
            ctx,
            0,
            0,
            card.width,
            card.height,
            cornerRadiusMm > 0 ? mmToPx(cornerRadiusMm, PRINT_DPI) : 0,
            watermarkText,
            watermarkOpacity,
            PRINT_DPI,
          )
        }
      }
      const blob = await canvasToBlob(card, 'image/png')
      card.width = 0
      card.height = 0
      if (!blob) throw new Error('canvas.toBlob returned null')
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `scan-${presetId}-${activeSlot === 0 ? 'front' : 'back'}.png`
      a.click()
      URL.revokeObjectURL(url)
      toast.success(t('pages.docScanner.cardExported'))
    } catch (e) {
      toast.error(t('pages.docScanner.errExport', { error: e instanceof Error ? e.message : String(e) }))
    } finally {
      setExportBusy(false)
    }
  }

  const printA4Directly = async () => {
    if (!hasAnySlot || exportBusy) return
    setExportBusy(true)
    try {
      const sheet = buildFullResA4Canvas()
      const blob = await canvasToBlob(sheet, 'image/png')
      sheet.width = 0
      sheet.height = 0
      if (!blob) throw new Error('canvas.toBlob returned null')
      const imgUrl = URL.createObjectURL(blob)

      const iframe = document.createElement('iframe')
      iframe.style.position = 'fixed'
      iframe.style.right = '0'
      iframe.style.bottom = '0'
      iframe.style.width = '0'
      iframe.style.height = '0'
      iframe.style.border = '0'
      document.body.appendChild(iframe)

      const doc = iframe.contentDocument
      const win = iframe.contentWindow
      if (!doc || !win) {
        iframe.remove()
        URL.revokeObjectURL(imgUrl)
        throw new Error('print frame unavailable')
      }

      doc.open()
      doc.write(`<!doctype html><html><head><title>A4 Scan Print</title><style>
        @page { size: A4 portrait; margin: 0; }
        html, body { margin: 0; padding: 0; width: 210mm; height: 297mm; overflow: hidden; background: #fff; }
        img { display: block; width: 210mm; height: 297mm; object-fit: contain; }
      </style></head><body><img id="sheet" src="${imgUrl}" /></body></html>`)
      doc.close()

      const imgEl = doc.getElementById('sheet') as HTMLImageElement | null
      await new Promise<void>((resolve) => {
        if (!imgEl || imgEl.complete) resolve()
        else {
          imgEl.onload = () => resolve()
          imgEl.onerror = () => resolve()
        }
      })

      printCleanupRef.current?.()
      const cleanup = () => {
        iframe.remove()
        URL.revokeObjectURL(imgUrl)
        if (printCleanupRef.current === cleanup) printCleanupRef.current = null
      }
      printCleanupRef.current = cleanup
      win.addEventListener('afterprint', cleanup, { once: true })
      win.focus()
      win.print()
    } catch (e) {
      toast.error(t('pages.docScanner.errExport', { error: e instanceof Error ? e.message : String(e) }))
    } finally {
      setExportBusy(false)
    }
  }

  const slotLabel = (idx: SlotIndex) => {
    if (presetId === 'id-card') {
      return idx === 0 ? t('pages.docScanner.slotIdFront') : t('pages.docScanner.slotIdBack')
    }
    if (presetId === 'driver-license') {
      return idx === 0 ? t('pages.docScanner.slotDriverMain') : t('pages.docScanner.slotDriverSub')
    }
    if (presetId === 'hukou') {
      return idx === 0 ? t('pages.docScanner.slotHukouHead') : t('pages.docScanner.slotHukouMember')
    }
    return idx === 0 ? t('pages.docScanner.slotPage1') : t('pages.docScanner.slotPage2')
  }

  const aiStatusText = () => {
    if (!aiBusy) return null
    if (aiBusy.stage === 'downloading') {
      const loaded = aiBusy.loadedBytes ?? 0
      const total = aiBusy.totalBytes ?? DOCALIGNER_MODEL_BYTES
      const pct = Math.min(100, Math.round((loaded / total) * 100))
      return t('pages.docScanner.aiDownloading', {
        loaded: fmtMB(loaded),
        total: fmtMB(total),
        pct,
      })
    }
    if (aiBusy.stage === 'verifying') return t('pages.docScanner.aiVerifying')
    if (aiBusy.stage === 'initializing') return t('pages.docScanner.aiInitializing')
    if (aiBusy.stage === 'inferring') return t('pages.docScanner.aiInferring')
    return t('pages.docScanner.aiChecking')
  }

  const a4Px = a4DimensionsPx(PRINT_DPI)

  return (
    <div className="mx-auto max-w-6xl px-6 py-10 sm:px-8">
      <header className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t('tools.doc-scanner.name')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('pages.docScanner.description')}</p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
          <ShieldCheck className="h-3.5 w-3.5" />
          {t('pages.docScanner.privacyBadge')}
        </span>
      </header>

      {/* Preset selector strip */}
      <section className="mb-5">
        <div className="mb-2 flex items-center justify-between">
          <Label className="text-xs text-muted-foreground">{t('pages.docScanner.presetLabel')}</Label>
          <span className="text-xs tabular-nums text-muted-foreground">
            {t('pages.docScanner.physicalSize', {
              w: resolvedMm.widthMm,
              h: resolvedMm.heightMm,
            })}
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          {DOC_PRESETS.map((p) => {
            const selected = p.id === presetId
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => selectPreset(p.id)}
                className={cn(
                  'rounded-md border px-3 py-1.5 text-xs font-medium transition-colors',
                  selected
                    ? 'border-foreground bg-accent text-accent-foreground'
                    : 'border-border bg-card/40 text-muted-foreground hover:bg-accent/40 hover:text-foreground',
                )}
              >
                <span>{t(`pages.docScanner.preset_${p.id}`)}</span>
                {p.widthMm && p.heightMm ? (
                  <span className="ml-1.5 text-[11px] opacity-70 tabular-nums">
                    {p.widthMm}×{p.heightMm}mm
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      </section>

      {/* Hidden inputs for direct slot pickers & local ONNX model */}
      <input
        ref={frontInputRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void loadFilesIntoSlots([...e.target.files], 0)
          e.target.value = ''
        }}
      />
      <input
        ref={backInputRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void loadFilesIntoSlots([...e.target.files], 1)
          e.target.value = ''
        }}
      />
      <input
        ref={localModelInputRef}
        type="file"
        accept=".onnx"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) void handleLoadLocalModel(f)
          e.target.value = ''
        }}
      />

      {/* Slot selector bar (2 slots for ID/dual presets, 1+optional 2nd slot for docs) */}
      <section className="mb-6 grid gap-3 sm:grid-cols-2">
        {([0, 1] as const).map((idx) => {
          if (idx === 1 && !preset.dualSided && !slots[0] && !slots[1]) return null
          const slot = slots[idx]
          const isActive = activeSlot === idx
          return (
            <div
              key={idx}
              onClick={() => {
                if (slot) setActiveSlot(idx)
                else (idx === 0 ? frontInputRef : backInputRef).current?.click()
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault()
                if (e.dataTransfer.files.length) {
                  void loadFilesIntoSlots([...e.dataTransfer.files], idx)
                }
              }}
              className={cn(
                'flex cursor-pointer items-center gap-3 rounded-lg border p-3 transition-colors',
                isActive && slot
                  ? 'border-sky-500/70 bg-sky-500/5'
                  : 'border-border bg-card/30 hover:bg-accent/30',
              )}
            >
              <div className="flex h-11 w-14 shrink-0 items-center justify-center rounded border border-border/80 bg-muted/40">
                {slot ? (
                  <ImageIcon className="h-5 w-5 text-sky-500" />
                ) : (
                  <Upload className="h-4 w-4 text-muted-foreground" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">{slotLabel(idx)}</span>
                  {slot && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {t(`pages.docScanner.detectSrc_${slot.detectSource}`)}
                    </span>
                  )}
                </div>
                <p className="truncate text-xs text-muted-foreground">
                  {slot ? `${slot.fileName} (${slot.width}×${slot.height})` : t('pages.docScanner.slotEmptyHint')}
                </p>
              </div>
              {slot && (
                <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-xs"
                    onClick={() => (idx === 0 ? frontInputRef : backInputRef).current?.click()}
                  >
                    {t('pages.docScanner.replace')}
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7 text-muted-foreground hover:text-foreground"
                    title={t('common.clear')}
                    onClick={() => removeSlot(idx)}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              )}
            </div>
          )
        })}
      </section>

      {!hasAnySlot ? (
        <FileDrop
          multiple
          accept="image/*"
          onFiles={(files) => void loadFilesIntoSlots(files)}
          label={
            preset.dualSided
              ? t('pages.docScanner.dropLabelDual')
              : t('pages.docScanner.dropLabelSingle')
          }
          hint={t('pages.docScanner.dropHint')}
        />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(320px,0.85fr)]">
          {/* Left column: Corner adjustment + Hand-held edge/finger touch-up */}
          <div className="space-y-4">
            {currentSlot ? (
              <>
                {/* Mode switcher + quick actions */}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex rounded-md border border-input text-xs">
                    <button
                      type="button"
                      onClick={() => setEditorMode('corners')}
                      className={cn(
                        'flex items-center gap-1.5 rounded-l-md px-3 py-1.5 font-medium transition-colors',
                        editorMode === 'corners'
                          ? 'bg-accent text-accent-foreground'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <Scan className="h-3.5 w-3.5" />
                      {t('pages.docScanner.tabCorners')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditorMode('touchup')}
                      className={cn(
                        'flex items-center gap-1.5 rounded-r-md px-3 py-1.5 font-medium transition-colors',
                        editorMode === 'touchup'
                          ? 'bg-accent text-accent-foreground'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <Paintbrush className="h-3.5 w-3.5" />
                      {t('pages.docScanner.tabTouchup')}
                    </button>
                  </div>

                  {editorMode === 'corners' ? (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={Boolean(aiBusy)}
                        onClick={() => void runAiDetect()}
                        className="h-8 gap-1.5 text-xs"
                      >
                        {aiBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5 text-sky-500" />
                        )}
                        {t('pages.docScanner.aiDetect')}
                        {aiCached && !aiBusy && (
                          <span
                            className="h-1.5 w-1.5 rounded-full bg-emerald-500"
                            title={t('pages.docScanner.aiCachedBadge')}
                          />
                        )}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={runClassicalDetect}
                        className="h-8 gap-1 text-xs"
                      >
                        <Scan className="h-3.5 w-3.5" />
                        {t('pages.docScanner.fastDetect')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={rotateActive}
                        className="h-8 gap-1 text-xs"
                        title={t('pages.docScanner.rotate90')}
                      >
                        <RotateCw className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={resetQuad}
                        className="h-8 gap-1 text-xs"
                        title={t('pages.docScanner.resetCorners')}
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </Button>
                      {slots[0] && slots[1] && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={swapSlots}
                          className="h-8 gap-1 text-xs"
                          title={t('pages.docScanner.swapSides')}
                        >
                          <ArrowLeftRight className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="icon"
                        variant={showAiSettings ? 'secondary' : 'ghost'}
                        onClick={() => setShowAiSettings((v) => !v)}
                        className="ml-auto h-8 w-8"
                        title={t('pages.docScanner.aiSettings')}
                      >
                        <Settings2 className="h-3.5 w-3.5" />
                      </Button>
                    </>
                  ) : (
                    <>
                      <div className="flex rounded-md border border-input text-xs">
                        <button
                          type="button"
                          onClick={() => setBrushMode('inpaint')}
                          className={cn(
                            'rounded-l-md px-2.5 py-1 transition-colors',
                            brushMode === 'inpaint'
                              ? 'bg-amber-500/20 text-amber-600 dark:text-amber-300'
                              : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {t('pages.docScanner.brushInpaint')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setBrushMode('whiteout')}
                          className={cn(
                            'rounded-r-md px-2.5 py-1 transition-colors',
                            brushMode === 'whiteout'
                              ? 'bg-sky-500/20 text-sky-600 dark:text-sky-300'
                              : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {t('pages.docScanner.brushWhiteout')}
                        </button>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={!currentSlot.strokes.length}
                        onClick={() =>
                          updateSlot(activeSlot, (s) => ({
                            ...s,
                            strokes: s.strokes.slice(0, -1),
                          }))
                        }
                        className="h-8 gap-1 text-xs"
                      >
                        <Undo2 className="h-3.5 w-3.5" />
                        {t('pages.docScanner.undoStroke')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={!currentSlot.strokes.length}
                        onClick={() =>
                          updateSlot(activeSlot, (s) => ({ ...s, strokes: [] }))
                        }
                        className="h-8 gap-1 text-xs"
                      >
                        <Eraser className="h-3.5 w-3.5" />
                        {t('pages.docScanner.clearStrokes')}
                      </Button>
                    </>
                  )}
                </div>

                {/* Live AI download / inference progress strip */}
                {aiBusy && (
                  <div className="rounded-md border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs text-sky-700 dark:text-sky-300">
                    <div className="flex items-center justify-between gap-2">
                      <span>{aiStatusText()}</span>
                      <span className="text-[11px] opacity-80">
                        {t('pages.docScanner.externalCdnHint')}
                      </span>
                    </div>
                    {aiBusy.stage === 'downloading' && (
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-sky-500/20">
                        <div
                          className="h-full bg-sky-500 transition-all"
                          style={{
                            width: `${Math.min(
                              100,
                              Math.round(
                                ((aiBusy.loadedBytes ?? 0) /
                                  (aiBusy.totalBytes ?? DOCALIGNER_MODEL_BYTES)) *
                                  100,
                              ),
                            )}%`,
                          }}
                        />
                      </div>
                    )}
                  </div>
                )}

                {/* Collapsible external CDN & local ONNX settings */}
                {showAiSettings && (
                  <div className="space-y-3 rounded-lg border border-border bg-card/50 p-3 text-xs">
                    <p className="text-muted-foreground">{t('pages.docScanner.aiCdnExplain')}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        value={customModelUrl}
                        onChange={(e) => setCustomModelUrl(e.target.value)}
                        placeholder={t('pages.docScanner.customModelUrlPlaceholder')}
                        className="h-8 flex-1 text-xs"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        onClick={() => localModelInputRef.current?.click()}
                      >
                        {t('pages.docScanner.loadLocalOnnx')}
                      </Button>
                      {aiCached && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-8 gap-1 text-xs text-destructive hover:text-destructive"
                          onClick={() => void handleClearModelCache()}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          {t('pages.docScanner.clearModelCache')}
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {/* Main interactive stage */}
                {editorMode === 'corners' ? (
                  <CardStageCanvas
                    mode="corners"
                    sourceCanvas={currentSlot.sourceCanvas}
                    quad={currentSlot.quad}
                    onQuadChange={(q) =>
                      updateSlot(activeSlot, (s) => ({
                        ...s,
                        quad: q,
                        detectSource: 'manual',
                      }))
                    }
                    onQuadCommit={(q) =>
                      updateSlot(activeSlot, (s) => ({
                        ...s,
                        quad: q,
                        committedQuad: q,
                        detectSource: 'manual',
                      }))
                    }
                  />
                ) : activePreviewCard ? (
                  <CardStageCanvas
                    mode="touchup"
                    rectifiedCanvas={activePreviewCard}
                    brushMode={brushMode}
                    brushRadiusNorm={brushSizePct / 100}
                    onStrokeComplete={(stroke) =>
                      updateSlot(activeSlot, (s) => ({
                        ...s,
                        strokes: [...s.strokes, stroke],
                      }))
                    }
                  />
                ) : null}

                {/* Contextual tip + edge/corner precision sliders */}
                <p className="text-xs text-muted-foreground">
                  {editorMode === 'corners'
                    ? t('pages.docScanner.cornersHint')
                    : t('pages.docScanner.touchupHint')}
                </p>

                <div className="grid gap-4 rounded-lg border border-border bg-card/30 p-3.5 sm:grid-cols-3">
                  <div>
                    <div className="mb-1 flex items-center justify-between text-xs">
                      <Label htmlFor="ds-radius" className="text-muted-foreground">
                        {t('pages.docScanner.cornerRadius')}
                      </Label>
                      <span className="tabular-nums font-medium">{cornerRadiusMm.toFixed(1)} mm</span>
                    </div>
                    <input
                      id="ds-radius"
                      type="range"
                      min={0}
                      max={6}
                      step={0.1}
                      value={cornerRadiusMm}
                      onChange={(e) => setCornerRadiusMm(Number(e.target.value))}
                      className="w-full accent-foreground"
                    />
                  </div>

                  <div>
                    <div className="mb-1 flex items-center justify-between text-xs">
                      <Label htmlFor="ds-inset" className="text-muted-foreground">
                        {t('pages.docScanner.edgeInset')}
                      </Label>
                      <span className="tabular-nums font-medium">{edgeInsetMm.toFixed(1)} mm</span>
                    </div>
                    <input
                      id="ds-inset"
                      type="range"
                      min={0}
                      max={3}
                      step={0.1}
                      value={edgeInsetMm}
                      onChange={(e) => setEdgeInsetMm(Number(e.target.value))}
                      className="w-full accent-foreground"
                    />
                  </div>

                  <div>
                    <div className="mb-1 flex items-center justify-between text-xs">
                      <Label htmlFor="ds-brush" className="text-muted-foreground">
                        {t('pages.docScanner.brushSize')}
                      </Label>
                      <span className="tabular-nums font-medium">{brushSizePct.toFixed(1)}%</span>
                    </div>
                    <input
                      id="ds-brush"
                      type="range"
                      min={1.5}
                      max={12}
                      step={0.5}
                      value={brushSizePct}
                      onChange={(e) => setBrushSizePct(Number(e.target.value))}
                      className="w-full accent-foreground"
                    />
                  </div>
                </div>
              </>
            ) : (
              <FileDrop
                accept="image/*"
                onFile={(f) => void loadFilesIntoSlots([f], activeSlot)}
                label={t('pages.docScanner.dropThisSlot', { slot: slotLabel(activeSlot) })}
                hint={t('pages.docScanner.dropHint')}
              />
            )}
          </div>

          {/* Right column: Live 1:1 A4 preview + scan style + watermark + export */}
          <div className="space-y-4">
            <div className="rounded-lg border border-border bg-card/30 p-4">
              <div className="mb-2.5 flex items-center justify-between">
                <span className="text-xs font-medium">{t('pages.docScanner.a4PreviewTitle')}</span>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  A4 210×297 mm · {a4Px.width}×{a4Px.height} px (300 DPI)
                </span>
              </div>
              <div className="mx-auto max-w-[300px] overflow-hidden rounded border border-border bg-white shadow-md">
                <canvas
                  ref={a4PreviewRef}
                  className="block aspect-[210/297] w-full"
                />
              </div>
            </div>

            {/* Scan filter & A4 layout options */}
            <div className="space-y-4 rounded-lg border border-border bg-card/30 p-4">
              <div>
                <Label className="mb-1.5 block text-xs text-muted-foreground">
                  {t('pages.docScanner.scanStyle')}
                </Label>
                <div className="flex flex-wrap gap-1.5">
                  {FILTER_MODES.map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setFilterMode(m)}
                      className={cn(
                        'rounded-md border px-2.5 py-1 text-xs transition-colors',
                        filterMode === m
                          ? 'border-foreground bg-accent text-accent-foreground'
                          : 'border-border text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {t(`pages.docScanner.filter_${m}`)}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <Label className="mb-1.5 block text-xs text-muted-foreground">
                  {t('pages.docScanner.a4Layout')}
                </Label>
                <div className="flex flex-wrap gap-1.5">
                  {LAYOUT_MODES.map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setLayoutMode(m)}
                      className={cn(
                        'rounded-md border px-2.5 py-1 text-xs transition-colors',
                        layoutMode === m
                          ? 'border-foreground bg-accent text-accent-foreground'
                          : 'border-border text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {t(`pages.docScanner.layout_${m}`)}
                    </button>
                  ))}
                </div>
              </div>

              {/* Auto edge cleanup + Cut guides + Watermark */}
              <div className="space-y-2.5 pt-1">
                <div>
                  <label className="flex cursor-pointer items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={autoCleanEdges}
                      onChange={(e) => setAutoCleanEdges(e.target.checked)}
                      className="h-3.5 w-3.5 accent-foreground"
                    />
                    <span>{t('pages.docScanner.autoCleanEdges')}</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => setEditorMode('touchup')}
                    className="mt-1 pl-5 text-[11px] text-sky-600 hover:underline dark:text-sky-400"
                  >
                    {t('pages.docScanner.manualTouchupJump')}
                  </button>
                </div>

                <label className="flex cursor-pointer items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={showCutGuides}
                    onChange={(e) => setShowCutGuides(e.target.checked)}
                    className="h-3.5 w-3.5 accent-foreground"
                  />
                  <span>{t('pages.docScanner.cutGuides')}</span>
                </label>

                <label className="flex cursor-pointer items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={watermarkEnabled}
                    onChange={(e) => setWatermarkEnabled(e.target.checked)}
                    className="h-3.5 w-3.5 accent-foreground"
                  />
                  <span>{t('pages.docScanner.watermarkEnable')}</span>
                </label>

                {watermarkEnabled && (
                  <div className="space-y-2 pl-5">
                    <Input
                      value={watermarkText}
                      onChange={(e) => setWatermarkText(e.target.value)}
                      placeholder={t('pages.docScanner.watermarkPlaceholder')}
                      className="h-8 text-xs"
                    />
                    <div className="flex items-center gap-2 text-xs">
                      <span className="text-muted-foreground">{t('pages.docScanner.watermarkOpacity')}</span>
                      <input
                        type="range"
                        min={8}
                        max={45}
                        value={watermarkOpacity}
                        onChange={(e) => setWatermarkOpacity(Number(e.target.value))}
                        className="flex-1 accent-foreground"
                      />
                      <span className="w-8 text-right tabular-nums">{watermarkOpacity}%</span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Export & print action buttons */}
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  disabled={!hasAnySlot || exportBusy}
                  onClick={() => void exportA4Pdf()}
                  className="gap-1.5"
                >
                  {exportBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <FileDown className="h-4 w-4" />
                  )}
                  {t('pages.docScanner.exportPdf')}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!hasAnySlot || exportBusy}
                  onClick={() => void printA4Directly()}
                  className="gap-1.5"
                >
                  <Printer className="h-4 w-4" />
                  {t('pages.docScanner.printA4')}
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!hasAnySlot || exportBusy}
                  onClick={() => void exportA4Png()}
                  className="gap-1.5 text-xs"
                >
                  <Download className="h-3.5 w-3.5" />
                  {t('pages.docScanner.exportA4Png')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!currentSlot || exportBusy}
                  onClick={() => void exportSingleCardPng()}
                  className="gap-1.5 text-xs"
                >
                  <Download className="h-3.5 w-3.5" />
                  {t('pages.docScanner.exportCardPng')}
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground">{t('pages.docScanner.printScaleTip')}</p>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
