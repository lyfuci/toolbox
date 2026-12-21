import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  isConvexQuad,
  orderQuadCorners,
  type Point2D,
  type Quad,
  type TouchupStroke,
  type TouchupStrokeMode,
} from '@/lib/doc-scanner'

type CornerEditorProps = {
  mode: 'corners'
  sourceCanvas: HTMLCanvasElement
  quad: Quad
  onQuadChange: (quad: Quad) => void
  onQuadCommit?: (quad: Quad) => void
  cornerLabels?: readonly [string, string, string, string]
}

type TouchupEditorProps = {
  mode: 'touchup'
  rectifiedCanvas: HTMLCanvasElement
  brushMode: TouchupStrokeMode
  brushRadiusNorm: number
  onStrokeComplete: (stroke: TouchupStroke) => void
}

export type CardStageCanvasProps = CornerEditorProps | TouchupEditorProps

const STAGE_PAD = 28
const HANDLE_HIT_R = 22
const LOUPE_SIZE = 116
const LOUPE_ZOOM = 2.6

let strokeCounter = 0
const nextStrokeId = () => `stroke_${++strokeCounter}`

type FitRect = { ox: number; oy: number; drawW: number; drawH: number; scale: number }

function fitImage(stageW: number, stageH: number, imgW: number, imgH: number, pad: number): FitRect {
  const availW = Math.max(40, stageW - pad * 2)
  const availH = Math.max(40, stageH - pad * 2)
  const scale = Math.min(availW / imgW, availH / imgH)
  const drawW = imgW * scale
  const drawH = imgH * scale
  return {
    ox: (stageW - drawW) / 2,
    oy: (stageH - drawH) / 2,
    drawW,
    drawH,
    scale,
  }
}

function drawExtendedLine(
  ctx: CanvasRenderingContext2D,
  a: Point2D,
  b: Point2D,
  extPx: number,
) {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len = Math.hypot(dx, dy)
  if (len < 1) return
  const ux = dx / len
  const uy = dy / len
  ctx.beginPath()
  ctx.moveTo(a.x - ux * extPx, a.y - uy * extPx)
  ctx.lineTo(b.x + ux * extPx, b.y + uy * extPx)
  ctx.stroke()
}

export function CardStageCanvas(props: CardStageCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [stageSize, setStageSize] = useState({ w: 560, h: 380 })

  // Corner drag state
  const [dragCorner, setDragCorner] = useState<number | null>(null)
  const [hoverCorner, setHoverCorner] = useState<number | null>(null)
  const liveQuadRef = useRef<Quad | null>(null)

  // Touch-up brush state
  const [cursorStagePt, setCursorStagePt] = useState<Point2D | null>(null)
  const activeStrokePtsRef = useRef<Point2D[] | null>(null)
  const [activeStrokeTick, setActiveStrokeTick] = useState(0)

  // Observe container resize so the canvas stays razor-sharp on HiDPI screens.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ w: Math.round(rect.width), h: Math.round(rect.height) })
      }
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const getFit = useCallback((): FitRect => {
    const img = props.mode === 'corners' ? props.sourceCanvas : props.rectifiedCanvas
    const pad = props.mode === 'corners' ? STAGE_PAD : 16
    return fitImage(stageSize.w, stageSize.h, img.width, img.height, pad)
  }, [props, stageSize])

  // Render stage
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.round(stageSize.w * dpr)
    canvas.height = Math.round(stageSize.h * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, stageSize.w, stageSize.h)

    const fit = getFit()

    if (props.mode === 'corners') {
      const src = props.sourceCanvas
      const quad = props.quad
      ctx.drawImage(src, fit.ox, fit.oy, fit.drawW, fit.drawH)

      const pts = quad.map((p) => ({
        x: fit.ox + p.x * fit.scale,
        y: fit.oy + p.y * fit.scale,
      })) as [Point2D, Point2D, Point2D, Point2D]

      // Dim region outside the quad so the document boundaries pop clearly.
      ctx.save()
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)'
      ctx.beginPath()
      ctx.rect(0, 0, stageSize.w, stageSize.h)
      ctx.moveTo(pts[0].x, pts[0].y)
      ctx.lineTo(pts[1].x, pts[1].y)
      ctx.lineTo(pts[2].x, pts[2].y)
      ctx.lineTo(pts[3].x, pts[3].y)
      ctx.closePath()
      ctx.fill('evenodd')
      ctx.restore()

      // Extended edge guide lines — helps align virtual corner intersections
      // when a finger/thumb covers a physical corner on hand-held shots.
      ctx.save()
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)'
      ctx.lineWidth = 1
      ctx.setLineDash([4, 4])
      for (let i = 0; i < 4; i++) {
        drawExtendedLine(ctx, pts[i], pts[(i + 1) % 4], 42)
      }
      ctx.restore()

      // Subtle inner 3×3 perspective grid to check straightness of text lines.
      ctx.save()
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)'
      ctx.lineWidth = 1
      for (const t of [1 / 3, 2 / 3]) {
        // Horizontal rule
        const lx = pts[0].x + (pts[3].x - pts[0].x) * t
        const ly = pts[0].y + (pts[3].y - pts[0].y) * t
        const rx = pts[1].x + (pts[2].x - pts[1].x) * t
        const ry = pts[1].y + (pts[2].y - pts[1].y) * t
        ctx.beginPath()
        ctx.moveTo(lx, ly)
        ctx.lineTo(rx, ry)
        ctx.stroke()

        // Vertical rule
        const tx = pts[0].x + (pts[1].x - pts[0].x) * t
        const ty = pts[0].y + (pts[1].y - pts[0].y) * t
        const bx = pts[3].x + (pts[2].x - pts[3].x) * t
        const by = pts[3].y + (pts[2].y - pts[3].y) * t
        ctx.beginPath()
        ctx.moveTo(tx, ty)
        ctx.lineTo(bx, by)
        ctx.stroke()
      }
      ctx.restore()

      // Crisp quad outline
      const valid = isConvexQuad(quad)
      ctx.save()
      ctx.strokeStyle = valid ? '#38bdf8' : '#ef4444'
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.moveTo(pts[0].x, pts[0].y)
      ctx.lineTo(pts[1].x, pts[1].y)
      ctx.lineTo(pts[2].x, pts[2].y)
      ctx.lineTo(pts[3].x, pts[3].y)
      ctx.closePath()
      ctx.stroke()
      ctx.restore()

      // Corner handles
      const labels = props.cornerLabels ?? ['1', '2', '3', '4']
      pts.forEach((p, idx) => {
        const active = dragCorner === idx || hoverCorner === idx
        const r = active ? 11 : 9
        ctx.save()
        ctx.beginPath()
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2)
        ctx.fillStyle = active ? '#0284c7' : '#ffffff'
        ctx.fill()
        ctx.lineWidth = 2.5
        ctx.strokeStyle = active ? '#ffffff' : '#0284c7'
        ctx.stroke()

        ctx.fillStyle = active ? '#ffffff' : '#0f172a'
        ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(labels[idx], p.x, p.y + 0.5)
        ctx.restore()
      })

      // Live circular magnifier loupe while dragging a corner
      if (dragCorner !== null) {
        const activeSrc = quad[dragCorner]
        const activeStage = pts[dragCorner]
        // Place loupe in top corner opposite the cursor so it's never occluded.
        const loupeX = activeStage.x < stageSize.w * 0.5 ? stageSize.w - LOUPE_SIZE / 2 - 14 : LOUPE_SIZE / 2 + 14
        const loupeY = LOUPE_SIZE / 2 + 14
        const loupeR = LOUPE_SIZE / 2
        const zoomScale = fit.scale * LOUPE_ZOOM

        ctx.save()
        ctx.beginPath()
        ctx.arc(loupeX, loupeY, loupeR, 0, Math.PI * 2)
        ctx.clip()

        ctx.fillStyle = '#18181b'
        ctx.fillRect(loupeX - loupeR, loupeY - loupeR, LOUPE_SIZE, LOUPE_SIZE)
        ctx.drawImage(
          src,
          loupeX - activeSrc.x * zoomScale,
          loupeY - activeSrc.y * zoomScale,
          src.width * zoomScale,
          src.height * zoomScale,
        )

        // Draw the two incident edges inside the loupe
        const prevSrc = quad[(dragCorner + 3) % 4]
        const nextSrc = quad[(dragCorner + 1) % 4]
        ctx.strokeStyle = '#38bdf8'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(
          loupeX + (prevSrc.x - activeSrc.x) * zoomScale,
          loupeY + (prevSrc.y - activeSrc.y) * zoomScale,
        )
        ctx.lineTo(loupeX, loupeY)
        ctx.lineTo(
          loupeX + (nextSrc.x - activeSrc.x) * zoomScale,
          loupeY + (nextSrc.y - activeSrc.y) * zoomScale,
        )
        ctx.stroke()

        // Crosshair
        ctx.strokeStyle = 'rgba(255,255,255,0.9)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(loupeX - 10, loupeY)
        ctx.lineTo(loupeX + 10, loupeY)
        ctx.moveTo(loupeX, loupeY - 10)
        ctx.lineTo(loupeX, loupeY + 10)
        ctx.stroke()
        ctx.restore()

        // Loupe border ring
        ctx.save()
        ctx.beginPath()
        ctx.arc(loupeX, loupeY, loupeR, 0, Math.PI * 2)
        ctx.strokeStyle = '#38bdf8'
        ctx.lineWidth = 2.5
        ctx.stroke()
        ctx.restore()
      }
    } else {
      // Touch-up mode: show rectified card + live stroke preview + brush cursor
      const card = props.rectifiedCanvas
      ctx.save()
      ctx.shadowColor = 'rgba(0,0,0,0.35)'
      ctx.shadowBlur = 14
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(fit.ox, fit.oy, fit.drawW, fit.drawH)
      ctx.restore()

      ctx.drawImage(card, fit.ox, fit.oy, fit.drawW, fit.drawH)

      const brushRStage = props.brushRadiusNorm * Math.min(fit.drawW, fit.drawH)
      const strokePts = activeStrokePtsRef.current
      if (strokePts && strokePts.length) {
        ctx.save()
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        ctx.lineWidth = brushRStage * 2
        ctx.strokeStyle =
          props.brushMode === 'inpaint' ? 'rgba(245, 158, 11, 0.55)' : 'rgba(255, 255, 255, 0.85)'
        ctx.beginPath()
        strokePts.forEach((p, idx) => {
          const sx = fit.ox + p.x * fit.drawW
          const sy = fit.oy + p.y * fit.drawH
          if (idx === 0) ctx.moveTo(sx, sy)
          else ctx.lineTo(sx, sy)
        })
        if (strokePts.length === 1) {
          const sx = fit.ox + strokePts[0].x * fit.drawW
          const sy = fit.oy + strokePts[0].y * fit.drawH
          ctx.lineTo(sx + 0.1, sy)
        }
        ctx.stroke()
        ctx.restore()
      }

      if (cursorStagePt) {
        ctx.save()
        ctx.beginPath()
        ctx.arc(cursorStagePt.x, cursorStagePt.y, Math.max(4, brushRStage), 0, Math.PI * 2)
        ctx.strokeStyle = props.brushMode === 'inpaint' ? '#f59e0b' : '#38bdf8'
        ctx.lineWidth = 1.75
        ctx.stroke()
        ctx.restore()
      }
    }
  }, [props, stageSize, getFit, dragCorner, hoverCorner, cursorStagePt, activeStrokeTick])

  const getLocalPos = (e: ReactPointerEvent<HTMLCanvasElement>): Point2D => {
    const rect = e.currentTarget.getBoundingClientRect()
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const pos = getLocalPos(e)
    const fit = getFit()

    if (props.mode === 'corners') {
      let bestIdx = -1
      let bestDist = HANDLE_HIT_R
      props.quad.forEach((p, i) => {
        const sx = fit.ox + p.x * fit.scale
        const sy = fit.oy + p.y * fit.scale
        const d = Math.hypot(pos.x - sx, pos.y - sy)
        if (d < bestDist) {
          bestDist = d
          bestIdx = i
        }
      })
      if (bestIdx >= 0) {
        e.currentTarget.setPointerCapture(e.pointerId)
        liveQuadRef.current = props.quad
        setDragCorner(bestIdx)
      }
    } else {
      const nx = (pos.x - fit.ox) / fit.drawW
      const ny = (pos.y - fit.oy) / fit.drawH
      if (nx < -0.05 || nx > 1.05 || ny < -0.05 || ny > 1.05) return
      e.currentTarget.setPointerCapture(e.pointerId)
      activeStrokePtsRef.current = [
        { x: Math.max(0, Math.min(1, nx)), y: Math.max(0, Math.min(1, ny)) },
      ]
      setActiveStrokeTick((n) => n + 1)
    }
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const pos = getLocalPos(e)
    const fit = getFit()

    if (props.mode === 'corners') {
      if (dragCorner !== null) {
        const src = props.sourceCanvas
        // Allow slight extrapolation outside the image (-10%..+110%) so occluded
        // corners near frame borders can still align cleanly along straight edges.
        const padX = src.width * 0.1
        const padY = src.height * 0.1
        const ix = Math.max(-padX, Math.min(src.width - 1 + padX, (pos.x - fit.ox) / fit.scale))
        const iy = Math.max(-padY, Math.min(src.height - 1 + padY, (pos.y - fit.oy) / fit.scale))
        const next = props.quad.map((p, i) => (i === dragCorner ? { x: ix, y: iy } : p)) as Quad
        if (isConvexQuad(next)) {
          liveQuadRef.current = next
          props.onQuadChange(next)
        }
      } else {
        let hit: number | null = null
        let bestDist = HANDLE_HIT_R
        props.quad.forEach((p, i) => {
          const sx = fit.ox + p.x * fit.scale
          const sy = fit.oy + p.y * fit.scale
          const d = Math.hypot(pos.x - sx, pos.y - sy)
          if (d < bestDist) {
            bestDist = d
            hit = i
          }
        })
        setHoverCorner(hit)
      }
    } else {
      setCursorStagePt(pos)
      if (activeStrokePtsRef.current) {
        const nx = Math.max(0, Math.min(1, (pos.x - fit.ox) / fit.drawW))
        const ny = Math.max(0, Math.min(1, (pos.y - fit.oy) / fit.drawH))
        activeStrokePtsRef.current.push({ x: nx, y: ny })
        setActiveStrokeTick((n) => n + 1)
      }
    }
  }

  const onPointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }

    if (props.mode === 'corners') {
      if (dragCorner !== null) {
        setDragCorner(null)
        const finalQuad = liveQuadRef.current ?? props.quad
        const ordered = orderQuadCorners(finalQuad)
        if (isConvexQuad(ordered)) {
          props.onQuadChange(ordered)
          props.onQuadCommit?.(ordered)
        }
      }
    } else if (activeStrokePtsRef.current) {
      const pts = activeStrokePtsRef.current
      activeStrokePtsRef.current = null
      setActiveStrokeTick((n) => n + 1)
      if (pts.length > 0) {
        props.onStrokeComplete({
          id: nextStrokeId(),
          mode: props.brushMode,
          radiusNorm: props.brushRadiusNorm,
          points: pts,
        })
      }
    }
  }

  return (
    <div
      ref={containerRef}
      className="relative h-[380px] w-full overflow-hidden rounded-lg border border-border bg-[repeating-conic-gradient(#0000_0_25%,#ffffff08_0_50%)] bg-[length:16px_16px] select-none sm:h-[430px]"
    >
      <canvas
        ref={canvasRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={() => {
          setHoverCorner(null)
          setCursorStagePt(null)
        }}
        className={
          props.mode === 'touchup'
            ? 'h-full w-full touch-none cursor-crosshair'
            : dragCorner !== null
              ? 'h-full w-full touch-none cursor-grabbing'
              : hoverCorner !== null
                ? 'h-full w-full touch-none cursor-grab'
                : 'h-full w-full touch-none'
        }
      />
    </div>
  )
}
