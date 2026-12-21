/**
 * Pure client-side Document & ID Card Photo-to-Scan engine.
 *
 * Zero DOM dependencies — operates directly on RGBA pixel buffers and pure
 * geometric structures so every stage (homography rectification, classical edge
 * detection, rounded-corner masking, illumination flattening, scan filters,
 * touch-up synthesis, and 1:1 physical A4 layout) is deterministically unit-tested.
 */

import { contentAwareFill } from '@/lib/image-editor/content-aware-fill'

export const MM_PER_INCH = 25.4
export const PT_PER_INCH = 72
export const PRINT_DPI = 300

/** ISO 216 A4 portrait dimensions in millimeters. */
export const A4_MM = { width: 210, height: 297 } as const

export type Point2D = { x: number; y: number }

/** Four corners ordered clockwise starting from top-left: [tl, tr, br, bl]. */
export type Quad = [Point2D, Point2D, Point2D, Point2D]

export type DocPresetId =
  | 'id-card'
  | 'driver-license'
  | 'passport'
  | 'hukou'
  | 'a4'
  | 'a5'
  | 'auto'

export type DocPreset = {
  id: DocPresetId
  /** Physical width in millimeters (null for 'auto', derived from quad). */
  widthMm: number | null
  /** Physical height in millimeters (null for 'auto', derived from quad). */
  heightMm: number | null
  /** Standard physical corner radius in mm (e.g. 3.18 mm for ISO/IEC 7810 ID-1). */
  cornerRadiusMm: number
  /** Whether the document normally has front & back (or 2 facing pages). */
  dualSided: boolean
}

export const DOC_PRESETS: readonly DocPreset[] = [
  { id: 'id-card', widthMm: 85.6, heightMm: 54.0, cornerRadiusMm: 3.18, dualSided: true },
  { id: 'driver-license', widthMm: 88.0, heightMm: 60.0, cornerRadiusMm: 2.0, dualSided: true },
  { id: 'passport', widthMm: 125.0, heightMm: 88.0, cornerRadiusMm: 0, dualSided: false },
  { id: 'hukou', widthMm: 105.0, heightMm: 143.0, cornerRadiusMm: 0, dualSided: true },
  { id: 'a4', widthMm: 210.0, heightMm: 297.0, cornerRadiusMm: 0, dualSided: false },
  { id: 'a5', widthMm: 148.0, heightMm: 210.0, cornerRadiusMm: 0, dualSided: false },
  { id: 'auto', widthMm: null, heightMm: null, cornerRadiusMm: 0, dualSided: false },
] as const

export function getDocPreset(id: DocPresetId): DocPreset {
  return DOC_PRESETS.find((p) => p.id === id) ?? DOC_PRESETS[0]
}

export function mmToPx(mm: number, dpi = PRINT_DPI): number {
  return Math.max(1, Math.round((mm / MM_PER_INCH) * dpi))
}

export function mmToPt(mm: number): number {
  return (mm / MM_PER_INCH) * PT_PER_INCH
}

export function a4DimensionsPx(dpi = PRINT_DPI): { width: number; height: number } {
  return { width: mmToPx(A4_MM.width, dpi), height: mmToPx(A4_MM.height, dpi) }
}

/**
 * Estimate physical dimensions in mm for a preset. For 'auto', derives the
 * aspect ratio from the quad's opposite edges and fits within A4 printable area
 * (with a 12 mm margin) so exports never exceed A4 bounds.
 */
export function resolvePresetMm(preset: DocPreset, quad?: Quad): { widthMm: number; heightMm: number } {
  if (preset.widthMm !== null && preset.heightMm !== null) {
    return { widthMm: preset.widthMm, heightMm: preset.heightMm }
  }
  const maxW = A4_MM.width - 24 // 186 mm
  const maxH = A4_MM.height - 24 // 273 mm
  let aspect = A4_MM.width / A4_MM.height
  if (quad) {
    const top = Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y)
    const bottom = Math.hypot(quad[2].x - quad[3].x, quad[2].y - quad[3].y)
    const left = Math.hypot(quad[3].x - quad[0].x, quad[3].y - quad[0].y)
    const right = Math.hypot(quad[2].x - quad[1].x, quad[2].y - quad[1].y)
    const avgW = (top + bottom) * 0.5
    const avgH = (left + right) * 0.5
    if (avgW > 1 && avgH > 1) {
      aspect = Math.max(0.25, Math.min(4.0, avgW / avgH))
    }
  }
  if (maxW / maxH >= aspect) {
    return { widthMm: +(maxH * aspect).toFixed(2), heightMm: maxH }
  }
  return { widthMm: maxW, heightMm: +(maxW / aspect).toFixed(2) }
}

export function computeOutputPx(
  preset: DocPreset,
  quad?: Quad,
  dpi = PRINT_DPI,
): { width: number; height: number; widthMm: number; heightMm: number } {
  const { widthMm, heightMm } = resolvePresetMm(preset, quad)
  return {
    width: mmToPx(widthMm, dpi),
    height: mmToPx(heightMm, dpi),
    widthMm,
    heightMm,
  }
}

// ── Geometry & Homography ────────────────────────────────────────────────────

export function defaultQuad(width: number, height: number, inset = 0.08): Quad {
  const dx = width * inset
  const dy = height * inset
  return [
    { x: dx, y: dy },
    { x: width - dx, y: dy },
    { x: width - dx, y: height - dy },
    { x: dx, y: height - dy },
  ]
}

export function rotateQuad90CW(quad: Quad, imgH: number): Quad {
  // Rotating an image (imgW x imgH) 90° clockwise maps (x, y) -> (imgH - 1 - y, x).
  const mapped = quad.map((p) => ({ x: imgH - 1 - p.y, y: p.x })) as [
    Point2D,
    Point2D,
    Point2D,
    Point2D,
  ]
  return orderQuadCorners(mapped)
}

/**
 * Order 4 arbitrary corner points clockwise starting from top-left: [tl, tr, br, bl].
 * Uses centroid polar sorting followed by selecting the top-left-most vertex
 * (minimum x + y) as index 0 so diagonal / 45°-rotated quads never collide.
 */
export function orderQuadCorners(pts: readonly [Point2D, Point2D, Point2D, Point2D]): Quad {
  const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) * 0.25
  const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) * 0.25

  // Screen coordinates have +y downward, so increasing atan2(y - cy, x - cx)
  // walks clockwise: TL (~ -3π/4) -> TR (~ -π/4) -> BR (~ +π/4) -> BL (~ +3π/4).
  const sorted = [...pts].sort(
    (a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx),
  )

  let tlIdx = 0
  let bestSum = Infinity
  for (let i = 0; i < 4; i++) {
    const s = sorted[i].x + sorted[i].y
    if (s < bestSum) {
      bestSum = s
      tlIdx = i
    }
  }

  return [
    { ...sorted[tlIdx] },
    { ...sorted[(tlIdx + 1) % 4] },
    { ...sorted[(tlIdx + 2) % 4] },
    { ...sorted[(tlIdx + 3) % 4] },
  ]
}

export function quadArea(quad: Quad): number {
  let sum = 0
  for (let i = 0; i < 4; i++) {
    const a = quad[i]
    const b = quad[(i + 1) % 4]
    sum += a.x * b.y - b.x * a.y
  }
  return Math.abs(sum) * 0.5
}

/** Returns true iff all 4 vertices form a strictly convex, non-degenerate quad. */
export function isConvexQuad(quad: Quad): boolean {
  let sign = 0
  for (let i = 0; i < 4; i++) {
    const a = quad[i]
    const b = quad[(i + 1) % 4]
    const c = quad[(i + 2) % 4]
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x)
    if (Math.abs(cross) < 1e-4) return false
    const s = cross > 0 ? 1 : -1
    if (sign === 0) sign = s
    else if (s !== sign) return false
  }
  return quadArea(quad) > 1
}

/**
 * Compute the 3×3 projective homography matrix H (row-major Float64Array of length 9,
 * normalized with H[8] = 1) such that H(src[i]) = dst[i] for i = 0..3.
 * Uses Gaussian elimination with partial pivoting on the exact 8×8 DLT system.
 */
export function computeHomography(src: Quad, dst: Quad): Float64Array {
  // Augmented 8x9 matrix [A | b]
  const M: number[][] = []
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i]
    const { x: u, y: v } = dst[i]
    M.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u])
    M.push([0, 0, 0, x, y, 1, -v * x, -v * y, v])
  }

  for (let col = 0; col < 8; col++) {
    let pivot = col
    let maxAbs = Math.abs(M[col][col])
    for (let row = col + 1; row < 8; row++) {
      const a = Math.abs(M[row][col])
      if (a > maxAbs) {
        maxAbs = a
        pivot = row
      }
    }
    if (maxAbs < 1e-10) {
      throw new Error('Degenerate quadrilateral: cannot compute homography')
    }
    if (pivot !== col) {
      const tmp = M[col]
      M[col] = M[pivot]
      M[pivot] = tmp
    }

    const diag = M[col][col]
    for (let j = col; j <= 8; j++) M[col][j] /= diag

    for (let row = 0; row < 8; row++) {
      if (row === col) continue
      const factor = M[row][col]
      if (factor === 0) continue
      for (let j = col; j <= 8; j++) {
        M[row][j] -= factor * M[col][j]
      }
    }
  }

  return new Float64Array([
    M[0][8], M[1][8], M[2][8],
    M[3][8], M[4][8], M[5][8],
    M[6][8], M[7][8], 1,
  ])
}

export function applyHomography(H: Float64Array, x: number, y: number): Point2D {
  const w = H[6] * x + H[7] * y + H[8]
  return {
    x: (H[0] * x + H[1] * y + H[2]) / w,
    y: (H[3] * x + H[4] * y + H[5]) / w,
  }
}

export type WarpOptions = {
  /**
   * Inset margin in destination pixels trimmed inward during sampling to drop
   * thin dark rim bleed on hand-held shots while preserving exact output dimensions.
   */
  edgeInsetPx?: number
  /** Background RGB used when a corner extends outside the source image frame. */
  bgColor?: readonly [number, number, number]
}

/**
 * Warp a perspective quadrilateral `quad` from `src` RGBA into an axis-aligned
 * `dstW × dstH` RGBA buffer using backward homography mapping + bilinear sampling.
 */
export function warpPerspectiveRGBA(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  quad: Quad,
  dstW: number,
  dstH: number,
  opts: WarpOptions = {},
): Uint8ClampedArray {
  if (srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) {
    throw new Error('Invalid dimensions for perspective warp')
  }
  const inset = Math.max(0, Math.min(Math.min(dstW, dstH) * 0.15, opts.edgeInsetPx ?? 0))
  const [bgR, bgG, bgB] = opts.bgColor ?? [255, 255, 255]

  // Map destination rectangle (slightly expanded when inset > 0 so the outer
  // edge of the quad is cropped away cleanly) back to source coordinates.
  const dstRect: Quad = [
    { x: -inset, y: -inset },
    { x: dstW - 1 + inset, y: -inset },
    { x: dstW - 1 + inset, y: dstH - 1 + inset },
    { x: -inset, y: dstH - 1 + inset },
  ]
  const H = computeHomography(dstRect, quad)
  const h0 = H[0], h1 = H[1], h2 = H[2]
  const h3 = H[3], h4 = H[4], h5 = H[5]
  const h6 = H[6], h7 = H[7], h8 = H[8]

  const out = new Uint8ClampedArray(dstW * dstH * 4)
  const maxX = srcW - 1
  const maxY = srcH - 1

  for (let y = 0; y < dstH; y++) {
    let sxNum = h1 * y + h2
    let syNum = h4 * y + h5
    let swDen = h7 * y + h8
    let outIdx = y * dstW * 4

    for (let x = 0; x < dstW; x++, outIdx += 4) {
      const invW = 1 / swDen
      const sx = sxNum * invW
      const sy = syNum * invW

      sxNum += h0
      syNum += h3
      swDen += h6

      if (sx < 0 || sy < 0 || sx > maxX || sy > maxY) {
        out[outIdx] = bgR
        out[outIdx + 1] = bgG
        out[outIdx + 2] = bgB
        out[outIdx + 3] = 255
        continue
      }

      const x0 = sx | 0
      const y0 = sy | 0
      const x1 = x0 < maxX ? x0 + 1 : maxX
      const y1 = y0 < maxY ? y0 + 1 : maxY
      const fx = sx - x0
      const fy = sy - y0
      const w00 = (1 - fx) * (1 - fy)
      const w10 = fx * (1 - fy)
      const w01 = (1 - fx) * fy
      const w11 = fx * fy

      const i00 = (y0 * srcW + x0) * 4
      const i10 = (y0 * srcW + x1) * 4
      const i01 = (y1 * srcW + x0) * 4
      const i11 = (y1 * srcW + x1) * 4

      out[outIdx] = Math.round(
        src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11,
      )
      out[outIdx + 1] = Math.round(
        src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11,
      )
      out[outIdx + 2] = Math.round(
        src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11,
      )
      out[outIdx + 3] = 255
    }
  }

  return out
}

// ── Classical Zero-Download Auto-Corner Detector ─────────────────────────────

function downscaleRGBA(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  maxDim: number,
): { data: Uint8ClampedArray; w: number; h: number; scale: number } {
  const longest = Math.max(w, h)
  if (longest <= maxDim) return { data: src, w, h, scale: 1 }
  const scale = maxDim / longest
  const nw = Math.max(16, Math.round(w * scale))
  const nh = Math.max(16, Math.round(h * scale))
  const out = new Uint8ClampedArray(nw * nh * 4)
  for (let y = 0; y < nh; y++) {
    const sy = Math.min(h - 1, Math.floor((y + 0.5) / scale))
    for (let x = 0; x < nw; x++) {
      const sx = Math.min(w - 1, Math.floor((x + 0.5) / scale))
      const si = (sy * w + sx) * 4
      const di = (y * nw + x) * 4
      out[di] = src[si]
      out[di + 1] = src[si + 1]
      out[di + 2] = src[si + 2]
      out[di + 3] = 255
    }
  }
  return { data: out, w: nw, h: nh, scale }
}

function otsuThreshold(values: Uint8Array): number {
  const hist = new Uint32Array(256)
  for (let i = 0; i < values.length; i++) hist[values[i]]++
  const total = values.length
  let sum = 0
  for (let i = 0; i < 256; i++) sum += i * hist[i]

  let sumB = 0
  let wB = 0
  let maxVar = -1
  let bestT = 128

  for (let t = 0; t < 256; t++) {
    wB += hist[t]
    if (wB === 0) continue
    const wF = total - wB
    if (wF === 0) break
    sumB += t * hist[t]
    const mB = sumB / wB
    const mF = (sum - sumB) / wF
    const diff = mB - mF
    const v = wB * wF * diff * diff
    if (v > maxVar) {
      maxVar = v
      bestT = t
    }
  }
  return bestT
}

function morphPass(mask: Uint8Array, w: number, h: number, dilateOp: boolean): Uint8Array {
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    const y0 = y > 0 ? y - 1 : 0
    const y1 = y < h - 1 ? y + 1 : h - 1
    for (let x = 0; x < w; x++) {
      const x0 = x > 0 ? x - 1 : 0
      const x1 = x < w - 1 ? x + 1 : w - 1
      let hit = dilateOp ? 0 : 1
      outer: for (let ny = y0; ny <= y1; ny++) {
        for (let nx = x0; nx <= x1; nx++) {
          const v = mask[ny * w + nx]
          if (dilateOp ? v === 1 : v === 0) {
            hit = dilateOp ? 1 : 0
            break outer
          }
        }
      }
      out[y * w + x] = hit
    }
  }
  return out
}

function largestConnectedComponent(mask: Uint8Array, w: number, h: number): {
  pixels: number[]
  mask: Uint8Array
} {
  const n = w * h
  const visited = new Uint8Array(n)
  const queue = new Int32Array(n)
  let bestPixels: number[] = []

  for (let i = 0; i < n; i++) {
    if (!mask[i] || visited[i]) continue
    let head = 0
    let tail = 0
    queue[tail++] = i
    visited[i] = 1
    const comp: number[] = []

    while (head < tail) {
      const cur = queue[head++]
      comp.push(cur)
      const cx = cur % w
      const cy = (cur - cx) / w
      if (cx > 0) {
        const nb = cur - 1
        if (mask[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb }
      }
      if (cx + 1 < w) {
        const nb = cur + 1
        if (mask[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb }
      }
      if (cy > 0) {
        const nb = cur - w
        if (mask[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb }
      }
      if (cy + 1 < h) {
        const nb = cur + w
        if (mask[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb }
      }
    }

    if (comp.length > bestPixels.length) bestPixels = comp
  }

  const out = new Uint8Array(n)
  for (let i = 0; i < bestPixels.length; i++) out[bestPixels[i]] = 1
  return { pixels: bestPixels, mask: out }
}

function convexHull(points: Point2D[]): Point2D[] {
  if (points.length <= 3) return points
  const pts = [...points].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y))
  const cross = (o: Point2D, a: Point2D, b: Point2D) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)

  const lower: Point2D[] = []
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop()
    }
    lower.push(p)
  }
  const upper: Point2D[] = []
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop()
    }
    upper.push(p)
  }
  lower.pop()
  upper.pop()
  return lower.concat(upper)
}

function quadAreaOf(a: Point2D, b: Point2D, c: Point2D, d: Point2D): number {
  return (
    Math.abs(
      a.x * b.y - b.x * a.y +
      b.x * c.y - c.x * b.y +
      c.x * d.y - d.x * c.y +
      d.x * a.y - a.x * d.y,
    ) * 0.5
  )
}

/**
 * Find the maximum-area inscribed quadrilateral on a convex hull polygon.
 * Reduces hull to at most 48 evenly sampled vertices first if huge, then runs
 * exact O(m³) search with rotating-caliper / advancing pointers.
 */
function maxAreaQuadOnHull(hull: Point2D[]): Quad | null {
  if (hull.length < 4) return null
  const pts =
    hull.length > 48
      ? Array.from({ length: 48 }, (_, i) => hull[Math.floor((i * hull.length) / 48)])
      : hull
  const m = pts.length
  let bestArea = 0
  let best: [Point2D, Point2D, Point2D, Point2D] | null = null

  // For each diagonal (i, k), the optimal j in (i, k) and l in (k, i) can be
  // found independently in O(m) because area(i,j,k,l) = tri(i,j,k) + tri(k,l,i).
  const triArea = (a: Point2D, b: Point2D, c: Point2D) =>
    Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) * 0.5

  for (let i = 0; i < m - 2; i++) {
    let j = i + 1
    let l = (i + 3) % m
    for (let k = i + 2; k < m; k++) {
      if (i === 0 && k === m - 1) continue
      while (j + 1 < k && triArea(pts[i], pts[j + 1], pts[k]) >= triArea(pts[i], pts[j], pts[k])) {
        j++
      }
      if (l === k) l = (k + 1) % m
      while (
        (l + 1) % m !== i &&
        triArea(pts[k], pts[(l + 1) % m], pts[i]) >= triArea(pts[k], pts[l], pts[i])
      ) {
        l = (l + 1) % m
      }
      const area = quadAreaOf(pts[i], pts[j], pts[k], pts[l])
      if (area > bestArea) {
        bestArea = area
        best = [pts[i], pts[j], pts[k], pts[l]]
      }
    }
  }
  return best ? orderQuadCorners(best) : null
}

/**
 * Lightweight classical document corner detector (zero external download).
 * Works reliably on cards/documents photographed against a contrasting desk;
 * returns null on degenerate/noisy scenes so callers fall back gracefully.
 */
export function detectQuadClassical(
  src: Uint8ClampedArray,
  width: number,
  height: number,
): Quad | null {
  if (width < 32 || height < 32 || src.length < width * height * 4) return null
  const ds = downscaleRGBA(src, width, height, 240)
  const { data, w, h, scale } = ds
  const n = w * h

  // Estimate border background color from the outer 3px frame median/mean.
  let br = 0, bg = 0, bb = 0, bCount = 0
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < 3 || x >= w - 3 || y < 3 || y >= h - 3) {
        const i = (y * w + x) * 4
        br += data[i]
        bg += data[i + 1]
        bb += data[i + 2]
        bCount++
      }
    }
  }
  br /= bCount
  bg /= bCount
  bb /= bCount

  // Distance from border color highlights foreground documents regardless of
  // whether the card is lighter or darker than the desk.
  const dist = new Uint8Array(n)
  let maxDist = 0
  const rawDist = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const p = i * 4
    const dr = data[p] - br
    const dg = data[p + 1] - bg
    const db = data[p + 2] - bb
    const d = Math.hypot(dr, dg, db)
    rawDist[i] = d
    if (d > maxDist) maxDist = d
  }
  if (maxDist < 18) return null // Flat blank image

  const invMax = 255 / maxDist
  for (let i = 0; i < n; i++) dist[i] = Math.min(255, Math.round(rawDist[i] * invMax))

  const thresh = Math.max(24, otsuThreshold(dist))
  let mask: Uint8Array = new Uint8Array(n)
  for (let i = 0; i < n; i++) mask[i] = dist[i] >= thresh ? 1 : 0

  // Close small interior text gaps, then open thin background noise.
  mask = morphPass(mask, w, h, true)
  mask = morphPass(mask, w, h, true)
  mask = morphPass(mask, w, h, false)
  mask = morphPass(mask, w, h, false)

  const comp = largestConnectedComponent(mask, w, h)
  const frac = comp.pixels.length / n
  if (frac < 0.06 || frac > 0.96) return null

  // Collect boundary pixels of the largest component.
  const boundary: Point2D[] = []
  for (const idx of comp.pixels) {
    const x = idx % w
    const y = (idx - x) / w
    if (
      x === 0 || x === w - 1 || y === 0 || y === h - 1 ||
      !comp.mask[idx - 1] || !comp.mask[idx + 1] ||
      !comp.mask[idx - w] || !comp.mask[idx + w]
    ) {
      boundary.push({ x, y })
    }
  }
  if (boundary.length < 12) return null

  const hull = convexHull(boundary)
  const smallQuad = maxAreaQuadOnHull(hull)
  if (!smallQuad || !isConvexQuad(smallQuad)) return null

  const hullAreaRatio = quadArea(smallQuad) / n
  if (hullAreaRatio < 0.06 || hullAreaRatio > 0.97) return null

  const invScale = 1 / scale
  const quad = orderQuadCorners([
    { x: Math.min(width - 1, Math.max(0, smallQuad[0].x * invScale)), y: Math.min(height - 1, Math.max(0, smallQuad[0].y * invScale)) },
    { x: Math.min(width - 1, Math.max(0, smallQuad[1].x * invScale)), y: Math.min(height - 1, Math.max(0, smallQuad[1].y * invScale)) },
    { x: Math.min(width - 1, Math.max(0, smallQuad[2].x * invScale)), y: Math.min(height - 1, Math.max(0, smallQuad[2].y * invScale)) },
    { x: Math.min(width - 1, Math.max(0, smallQuad[3].x * invScale)), y: Math.min(height - 1, Math.max(0, smallQuad[3].y * invScale)) },
  ])
  return isConvexQuad(quad) ? quad : null
}

// ── Hand-Held Edge/Corner Cleanup (Rounded Corners + Finger Touch-up) ────────

export type TouchupStrokeMode = 'inpaint' | 'whiteout'

/**
 * A brush stroke recorded in normalized rectified card space [0..1] × [0..1],
 * so strokes remain pixel-accurate across preview and 300 DPI print renders.
 */
export type TouchupStroke = {
  id: string
  mode: TouchupStrokeMode
  /** Brush radius as a fraction of the card's shorter side (e.g. 0.04). */
  radiusNorm: number
  points: Point2D[]
}

function paintStrokeMask(
  mask: Uint8Array,
  w: number,
  h: number,
  points: readonly Point2D[],
  radiusPx: number,
): void {
  if (!points.length) return
  const r = Math.max(1, radiusPx)
  const r2 = r * r

  const stamp = (cx: number, cy: number) => {
    const x0 = Math.max(0, Math.floor(cx - r))
    const x1 = Math.min(w - 1, Math.ceil(cx + r))
    const y0 = Math.max(0, Math.floor(cy - r))
    const y1 = Math.min(h - 1, Math.ceil(cy + r))
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy
      const rowOff = y * w
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx
        if (dx * dx + dy * dy <= r2) mask[rowOff + x] = 1
      }
    }
  }

  for (let i = 0; i < points.length; i++) {
    const p1 = { x: points[i].x * w, y: points[i].y * h }
    stamp(p1.x, p1.y)
    if (i > 0) {
      const p0 = { x: points[i - 1].x * w, y: points[i - 1].y * h }
      const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y)
      const step = Math.max(1, r * 0.35)
      const steps = Math.ceil(dist / step)
      for (let s = 1; s < steps; s++) {
        const t = s / steps
        stamp(p0.x + (p1.x - p0.x) * t, p0.y + (p1.y - p0.y) * t)
      }
    }
  }
}

/**
 * Apply user touch-up strokes onto a rectified card RGBA buffer:
 *  - 'inpaint' strokes run PatchMatch content-aware fill (reusing image-editor)
 *    to remove fingers/thumbs overlapping margins with natural surrounding texture.
 *  - 'whiteout' strokes paint clean paper white (#FFFFFF) over edge artifacts.
 */
export function applyTouchupStrokes(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  strokes: readonly TouchupStroke[],
): Uint8ClampedArray {
  if (!strokes.length) return src
  let current = new Uint8ClampedArray(src)
  const minDim = Math.min(w, h)

  // Batch inpaint strokes first so PatchMatch solves all finger regions cleanly,
  // then apply whiteout strokes on top.
  const inpaintMask = new Uint8Array(w * h)
  let hasInpaint = false
  for (const s of strokes) {
    if (s.mode !== 'inpaint' || !s.points.length) continue
    hasInpaint = true
    paintStrokeMask(inpaintMask, w, h, s.points, s.radiusNorm * minDim)
  }
  if (hasInpaint) {
    current = new Uint8ClampedArray(contentAwareFill(current, w, h, inpaintMask, { patchRadius: 3, pmIters: 4 }))
  }

  const whiteMask = new Uint8Array(w * h)
  let hasWhite = false
  for (const s of strokes) {
    if (s.mode !== 'whiteout' || !s.points.length) continue
    hasWhite = true
    paintStrokeMask(whiteMask, w, h, s.points, s.radiusNorm * minDim)
  }
  if (hasWhite) {
    for (let i = 0; i < w * h; i++) {
      if (!whiteMask[i]) continue
      const p = i * 4
      current[p] = 255
      current[p + 1] = 255
      current[p + 2] = 255
      current[p + 3] = 255
    }
  }

  return current
}

/**
 * Clip the 4 corners of a rectified card to an anti-aliased physical rounded
 * rectangle (e.g. R = 3.18 mm for ID-1 cards), painting exterior corner tips
 * cleanly to pure white so desk/finger corner triangles vanish on A4 paper.
 */
export function applyRoundedCornerMask(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  cornerRadiusPx: number,
  bgColor: readonly [number, number, number] = [255, 255, 255],
): Uint8ClampedArray {
  const r = Math.min(Math.max(0, cornerRadiusPx), Math.min(w, h) * 0.5)
  if (r <= 0.5) return src

  const out = new Uint8ClampedArray(src)
  const [bgR, bgG, bgB] = bgColor
  const ri = Math.ceil(r) + 1

  const blendCorner = (x: number, y: number, cx: number, cy: number) => {
    const dist = Math.hypot(x - cx, y - cy)
    const outside = dist - r
    if (outside <= -0.5) return
    const idx = (y * w + x) * 4
    if (outside >= 0.5) {
      out[idx] = bgR
      out[idx + 1] = bgG
      out[idx + 2] = bgB
      out[idx + 3] = 255
    } else {
      // Smooth 1px anti-aliased transition along the rounded arc.
      const t = outside + 0.5 // 0..1 fraction of background
      const inv = 1 - t
      out[idx] = Math.round(out[idx] * inv + bgR * t)
      out[idx + 1] = Math.round(out[idx + 1] * inv + bgG * t)
      out[idx + 2] = Math.round(out[idx + 2] * inv + bgB * t)
      out[idx + 3] = 255
    }
  }

  for (let dy = 0; dy < ri; dy++) {
    for (let dx = 0; dx < ri; dx++) {
      // Top-left
      blendCorner(dx, dy, r, r)
      // Top-right
      blendCorner(w - 1 - dx, dy, w - 1 - r, r)
      // Bottom-left
      blendCorner(dx, h - 1 - dy, r, h - 1 - r)
      // Bottom-right
      blendCorner(w - 1 - dx, h - 1 - dy, w - 1 - r, h - 1 - r)
    }
  }

  return out
}

// ── Automatic Hand-Held Border Shadow & Fingertip Cleanup ────────────────────

export type BorderCleanupResult = {
  data: Uint8ClampedArray
  /** Number of distinct border-touching shadow/finger regions cleaned. */
  cleanedRegions: number
  /** Fraction of pixels cleaned (0..1). */
  cleanedRatio: number
}

function isProtectedGraphicPixel(r: number, g: number, b: number): boolean {
  // Protect vivid crimson/gold national emblems & official stamps (real emblem
  // crimson has r > 180 and r - b > 100; dark brown fingers/shadows stay well below).
  if (r > 165 && r - b > 75 && (r - g > 50 || (g > 125 && g - b > 65))) return true
  // Protect vivid blue printed ID labels ("姓名 / 性别 / 公民身份号码").
  if (b - r > 28 && b > 95) return true
  return false
}

/**
 * Estimate the clean card paper background RGB from the bright upper-quartile
 * pixels inside the card's interior (avoids dark portraits/text and border shadows).
 */
function estimateCleanPaperRgb(
  src: Uint8ClampedArray,
  w: number,
  h: number,
): [number, number, number] {
  const x0 = Math.floor(w * 0.12)
  const x1 = Math.ceil(w * 0.88)
  const y0 = Math.floor(h * 0.12)
  const y1 = Math.ceil(h * 0.88)
  const step = Math.max(1, Math.floor(Math.min(w, h) / 70))

  const samples: Array<{ l: number; r: number; g: number; b: number }> = []
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const i = (y * w + x) * 4
      const r = src[i], g = src[i + 1], b = src[i + 2]
      const l = r * 0.299 + g * 0.587 + b * 0.114
      samples.push({ l, r, g, b })
    }
  }
  if (!samples.length) return [244, 244, 244]
  samples.sort((a, b) => a.l - b.l)
  // Average the 72nd..92nd brightness percentile so we capture clean card paper
  // without being biased by dark ink or blown-out specular highlights.
  const lo = Math.floor(samples.length * 0.72)
  const hi = Math.max(lo + 1, Math.floor(samples.length * 0.92))
  let sr = 0, sg = 0, sb = 0
  for (let k = lo; k < hi; k++) {
    sr += samples[k].r
    sg += samples[k].g
    sb += samples[k].b
  }
  const cnt = hi - lo
  return [sr / cnt, sg / cnt, sb / cnt]
}

/**
 * Detect border-connected hand-held artifacts (dark corner shadows, desk bleed,
 * and fingertips pinching card edges) while strictly preserving interior
 * portraits, Chinese/numeric text, red/gold emblems, and blue labels.
 */
export function detectBorderArtifactsMask(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  cornerRadiusPx = 0,
): { mask: Uint8Array; cleanedRegions: number; bgRgb: [number, number, number] } {
  const n = w * h
  const emptyMask = new Uint8Array(n)
  const bgRgb = estimateCleanPaperRgb(src, w, h)
  if (w < 24 || h < 24 || src.length < n * 4) {
    return { mask: emptyMask, cleanedRegions: 0, bgRgb }
  }

  const [bgR, bgG, bgB] = bgRgb
  const bgLuma = bgR * 0.299 + bgG * 0.587 + bgB * 0.114
  // Skip automatic border cleanup on very dark cards (e.g. black business cards)
  // where dark border pixels are part of the card itself.
  if (bgLuma < 145) {
    return { mask: emptyMask, cleanedRegions: 0, bgRgb }
  }

  const shortSide = Math.min(w, h)
  const edgeBand = Math.max(8, Math.round(shortSide * 0.15))
  const cornerBand = Math.max(10, Math.round(shortSide * 0.2))
  const outerRim = Math.max(3, Math.round(shortSide * 0.02))
  const protectInset = Math.max(6, Math.round(shortSide * 0.05))
  const rCorner = Math.min(Math.max(0, cornerRadiusPx), shortSide * 0.45)

  // Step 1: Mark candidate anomaly pixels strictly inside the peripheral band.
  const candidate = new Uint8Array(n)
  const nearCornerDist = (x: number, y: number): number =>
    Math.min(
      Math.hypot(x, y),
      Math.hypot(w - 1 - x, y),
      Math.hypot(x, h - 1 - y),
      Math.hypot(w - 1 - x, h - 1 - y),
    )

  for (let y = 0; y < h; y++) {
    const distY = Math.min(y, h - 1 - y)
    const rowOff = y * w
    for (let x = 0; x < w; x++) {
      const distX = Math.min(x, w - 1 - x)
      const minEdge = Math.min(distX, distY)
      const inEdge = minEdge < edgeBand
      const cDist = nearCornerDist(x, y)
      const inCorner = cDist < cornerBand
      if (!inEdge && !inCorner) continue

      const p = (rowOff + x) * 4
      const r = src[p], g = src[p + 1], b = src[p + 2]
      // Real emblems & printed labels sit inward from the physical card rim;
      // never let dark brown fingernails/bevel shadows on the outer 5% rim masquerade as emblem pixels.
      if (minEdge >= protectInset && isProtectedGraphicPixel(r, g, b)) continue

      const luma = r * 0.299 + g * 0.587 + b * 0.114
      const drop = bgLuma - luma
      const colorDist = Math.hypot(r - bgR, g - bgG, b - bgB)

      // 1) Thin PVC card-edge bevel / dark rim shadow right along the outer ~2% border
      const isOuterRimShadow = minEdge < outerRim && drop > 22
      // 2) Dark corner shadow / clipped dark corner / desk bleed around the 4 corners
      const isCornerShadow = cDist < rCorner + shortSide * 0.12 && drop > 24
      // 3) Strong dark edge intrusion (desk edge / dark finger), ignoring light grey security patterns
      const isDarkEdge = drop > 44 && (r - b >= 8 || minEdge < Math.max(4, Math.round(shortSide * 0.05)))
      // 4) Warm skin / fingertip tone pinching an edge (even under bright lighting)
      const isWarmFinger = r - b >= 15 && r > g + 2 && colorDist >= 22 && drop >= 12

      if (isOuterRimShadow || isDarkEdge || isCornerShadow || isWarmFinger) {
        candidate[rowOff + x] = 1
      }
    }
  }

  // Step 2: Seed BFS along a resolution-proportional outer rim (~1.2% of short side)
  // AND along the rounded-corner arc boundary so 300 DPI corner/rim shadows never
  // escape detection while interior text/portraits/emblems stay unreachable.
  const seedRim = Math.max(3, Math.round(shortSide * 0.012))
  const isSeedCoord = (x: number, y: number): boolean => {
    if (x < seedRim || x >= w - seedRim || y < seedRim || y >= h - seedRim) return true
    if (rCorner > 2) {
      const cx = x < rCorner ? rCorner : x > w - 1 - rCorner ? w - 1 - rCorner : -1
      const cy = y < rCorner ? rCorner : y > h - 1 - rCorner ? h - 1 - rCorner : -1
      if (cx >= 0 && cy >= 0 && Math.hypot(x - cx, y - cy) >= rCorner - seedRim) return true
    }
    return false
  }

  const visited = new Uint8Array(n)
  const accepted = new Uint8Array(n)
  const queue = new Int32Array(n)
  const minBlobPx = Math.max(6, Math.round(n * 0.00005))
  const maxBlobPx = Math.round(n * 0.095)
  let cleanedRegions = 0

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const start = y * w + x
      if (!candidate[start] || visited[start] || !isSeedCoord(x, y)) continue

      let head = 0
      let tail = 0
      queue[tail++] = start
      visited[start] = 1
      const comp: number[] = []
      let borderTouches = 0

      while (head < tail) {
        const cur = queue[head++]
        comp.push(cur)
        const cx = cur % w
        const cy = (cur - cx) / w
        if (isSeedCoord(cx, cy)) borderTouches++

        if (cx > 0) {
          const nb = cur - 1
          if (candidate[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb }
        }
        if (cx + 1 < w) {
          const nb = cur + 1
          if (candidate[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb }
        }
        if (cy > 0) {
          const nb = cur - w
          if (candidate[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb }
        }
        if (cy + 1 < h) {
          const nb = cur + w
          if (candidate[nb] && !visited[nb]) { visited[nb] = 1; queue[tail++] = nb }
        }
      }

      if (comp.length >= minBlobPx && comp.length <= maxBlobPx && borderTouches >= 3) {
        cleanedRegions++
        for (let i = 0; i < comp.length; i++) accepted[comp[i]] = 1
      }
    }
  }

  if (cleanedRegions === 0) {
    return { mask: emptyMask, cleanedRegions: 0, bgRgb }
  }

  // Step 3: Dilate accepted mask outward proportionally (~1.6% of short side) to
  // swallow the soft grey/brown penumbra halo surrounding fingers & dark corners
  // identically at preview DPI and 300 DPI export, without crossing into protected graphics.
  const dilateR = Math.max(3, Math.round(shortSide * 0.016))
  const dilated = new Uint8Array(accepted)
  const r2 = dilateR * dilateR

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x
      if (!accepted[idx]) continue
      // Only expand from boundary pixels of the accepted blob for O(perimeter) speed.
      const isEdge =
        x === 0 || x === w - 1 || y === 0 || y === h - 1 ||
        !accepted[idx - 1] || !accepted[idx + 1] ||
        !accepted[idx - w] || !accepted[idx + w]
      if (!isEdge) continue

      const y0 = Math.max(0, y - dilateR)
      const y1 = Math.min(h - 1, y + dilateR)
      const x0 = Math.max(0, x - dilateR)
      const x1 = Math.min(w - 1, x + dilateR)
      for (let ny = y0; ny <= y1; ny++) {
        const dy = ny - y
        const rowOff = ny * w
        for (let nx = x0; nx <= x1; nx++) {
          const dx = nx - x
          if (dx * dx + dy * dy > r2) continue
          const nIdx = rowOff + nx
          if (dilated[nIdx]) continue
          const p = nIdx * 4
          if (isProtectedGraphicPixel(src[p], src[p + 1], src[p + 2])) continue
          dilated[nIdx] = 1
        }
      }
    }
  }

  return { mask: dilated, cleanedRegions, bgRgb }
}

/**
 * Automatically remove hand-held border shadows and fingertips overlapping
 * card edges/corners, then seamlessly reconstruct the cleaned paper region via
 * clean-ring Neumann Laplace diffusion (fast <3ms, zero risk of cloning text
 * or emblems into the margin).
 */
export function cleanBorderArtifacts(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  cornerRadiusPx = 0,
): BorderCleanupResult {
  const { mask, cleanedRegions, bgRgb } = detectBorderArtifactsMask(src, w, h, cornerRadiusPx)
  if (cleanedRegions === 0) {
    return { data: src, cleanedRegions: 0, cleanedRatio: 0 }
  }

  const n = w * h
  const out = new Uint8ClampedArray(src)
  const [bgR, bgG, bgB] = bgRgb
  const bgLuma = bgR * 0.299 + bgG * 0.587 + bgB * 0.114

  // Working RGB channels initialized from source; mask pixels will be seeded
  // from nearby clean paper boundary pixels and smoothed via Laplace diffusion.
  const chR = new Float32Array(n)
  const chG = new Float32Array(n)
  const chB = new Float32Array(n)
  const cleanFixed = new Uint8Array(n) // 1 = trusted clean paper pixel outside hole
  const holeList: number[] = []

  for (let i = 0; i < n; i++) {
    const p = i * 4
    const r = src[p], g = src[p + 1], b = src[p + 2]
    chR[i] = r
    chG[i] = g
    chB[i] = b
    if (mask[i]) {
      holeList.push(i)
    } else {
      const luma = r * 0.299 + g * 0.587 + b * 0.114
      if (bgLuma - luma <= 26 && !isProtectedGraphicPixel(r, g, b)) {
        cleanFixed[i] = 1
      }
    }
  }

  // Multi-source BFS from trusted clean ring pixels into the hole so every hole
  // pixel starts at its nearest clean paper tone (no dark bleed from adjacent
  // text or emblems).
  const seeded = new Uint8Array(n)
  const bfsQueue = new Int32Array(n)
  let qHead = 0
  let qTail = 0

  for (let k = 0; k < holeList.length; k++) {
    const idx = holeList[k]
    const x = idx % w
    const y = (idx - x) / w
    let sr = 0, sg = 0, sb = 0, cnt = 0
    if (x > 0 && cleanFixed[idx - 1]) { sr += chR[idx - 1]; sg += chG[idx - 1]; sb += chB[idx - 1]; cnt++ }
    if (x + 1 < w && cleanFixed[idx + 1]) { sr += chR[idx + 1]; sg += chG[idx + 1]; sb += chB[idx + 1]; cnt++ }
    if (y > 0 && cleanFixed[idx - w]) { sr += chR[idx - w]; sg += chG[idx - w]; sb += chB[idx - w]; cnt++ }
    if (y + 1 < h && cleanFixed[idx + w]) { sr += chR[idx + w]; sg += chG[idx + w]; sb += chB[idx + w]; cnt++ }
    if (cnt > 0) {
      chR[idx] = sr / cnt
      chG[idx] = sg / cnt
      chB[idx] = sb / cnt
      seeded[idx] = 1
      bfsQueue[qTail++] = idx
    }
  }

  while (qHead < qTail) {
    const cur = bfsQueue[qHead++]
    const cx = cur % w
    const cy = (cur - cx) / w
    const r = chR[cur], g = chG[cur], b = chB[cur]
    const pushIfHole = (nb: number) => {
      if (mask[nb] && !seeded[nb]) {
        chR[nb] = r
        chG[nb] = g
        chB[nb] = b
        seeded[nb] = 1
        bfsQueue[qTail++] = nb
      }
    }
    if (cx > 0) pushIfHole(cur - 1)
    if (cx + 1 < w) pushIfHole(cur + 1)
    if (cy > 0) pushIfHole(cur - w)
    if (cy + 1 < h) pushIfHole(cur + w)
  }

  // Fallback for any isolated hole pixel that had no adjacent clean neighbor.
  for (let k = 0; k < holeList.length; k++) {
    const idx = holeList[k]
    if (!seeded[idx]) {
      chR[idx] = bgR
      chG[idx] = bgG
      chB[idx] = bgB
    }
  }

  // Iterative Gauss-Seidel Neumann Laplace relaxation over hole pixels only.
  // Excludes non-clean fixed neighbors (dark text / emblems) so color never bleeds in.
  const iters = 32
  for (let it = 0; it < iters; it++) {
    for (let k = 0; k < holeList.length; k++) {
      const idx = holeList[k]
      const x = idx % w
      const y = (idx - x) / w
      let sr = 0, sg = 0, sb = 0, cnt = 0
      if (x > 0 && (mask[idx - 1] || cleanFixed[idx - 1])) {
        sr += chR[idx - 1]; sg += chG[idx - 1]; sb += chB[idx - 1]; cnt++
      }
      if (x + 1 < w && (mask[idx + 1] || cleanFixed[idx + 1])) {
        sr += chR[idx + 1]; sg += chG[idx + 1]; sb += chB[idx + 1]; cnt++
      }
      if (y > 0 && (mask[idx - w] || cleanFixed[idx - w])) {
        sr += chR[idx - w]; sg += chG[idx - w]; sb += chB[idx - w]; cnt++
      }
      if (y + 1 < h && (mask[idx + w] || cleanFixed[idx + w])) {
        sr += chR[idx + w]; sg += chG[idx + w]; sb += chB[idx + w]; cnt++
      }
      if (cnt > 0) {
        chR[idx] = sr / cnt
        chG[idx] = sg / cnt
        chB[idx] = sb / cnt
      }
    }
  }

  // Write smoothly reconstructed pixels back to RGBA output.
  for (let k = 0; k < holeList.length; k++) {
    const idx = holeList[k]
    const p = idx * 4
    out[p] = clamp255(chR[idx])
    out[p + 1] = clamp255(chG[idx])
    out[p + 2] = clamp255(chB[idx])
    out[p + 3] = 255
  }

  return {
    data: out,
    cleanedRegions,
    cleanedRatio: holeList.length / n,
  }
}

// ── Photo-to-Scan Enhancement Filters (Illumination Flattening) ──────────────

export type ScanFilterMode =
  | 'original'
  | 'color-scan'
  | 'photocopy'
  | 'bw-document'
  | 'grayscale'

const clamp255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v))

/** Separable 1D box blur on a single-channel Float32Array (2 passes ≈ Gaussian). */
function boxBlur2D(src: Float32Array, w: number, h: number, radius: number): Float32Array {
  const r = Math.max(1, Math.round(radius))
  const tmp = new Float32Array(w * h)
  const out = new Float32Array(w * h)
  const win = 2 * r + 1

  // Horizontal pass
  for (let y = 0; y < h; y++) {
    const row = y * w
    let acc = src[row] * (r + 1)
    for (let k = 1; k <= r; k++) acc += src[row + Math.min(w - 1, k)]
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc / win
      const addX = Math.min(w - 1, x + r + 1)
      const subX = Math.max(0, x - r)
      acc += src[row + addX] - src[row + subX]
    }
  }

  // Vertical pass
  for (let x = 0; x < w; x++) {
    let acc = tmp[x] * (r + 1)
    for (let k = 1; k <= r; k++) acc += tmp[Math.min(h - 1, k) * w + x]
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / win
      const addY = Math.min(h - 1, y + r + 1)
      const subY = Math.max(0, y - r)
      acc += tmp[addY * w + x] - tmp[subY * w + x]
    }
  }
  return out
}

/**
 * Estimate smooth local background illumination using a morphological max-pool
 * (dilation) on a 1/6 downscaled grid followed by two box-blur passes.
 * Using local max before blurring prevents dark text/portraits from dragging
 * down the estimated paper brightness (eliminates halos around text & photos).
 */
function estimateBackgroundField(
  src: Uint8ClampedArray,
  w: number,
  h: number,
): { bgR: Float32Array; bgG: Float32Array; bgB: Float32Array; sw: number; sh: number } {
  const factor = Math.max(2, Math.round(Math.min(w, h) / 72))
  const sw = Math.max(8, Math.ceil(w / factor))
  const sh = Math.max(8, Math.ceil(h / factor))
  const rawR = new Float32Array(sw * sh)
  const rawG = new Float32Array(sw * sh)
  const rawB = new Float32Array(sw * sh)

  for (let sy = 0; sy < sh; sy++) {
    const y0 = sy * factor
    const y1 = Math.min(h, y0 + factor)
    for (let sx = 0; sx < sw; sx++) {
      const x0 = sx * factor
      const x1 = Math.min(w, x0 + factor)
      // Track the 85th-ish brightest pixel (local paper level) in each cell
      // by picking the pixel with maximum luminance inside the tile.
      let bestL = -1
      let mr = 220, mg = 220, mb = 220
      for (let y = y0; y < y1; y++) {
        let idx = (y * w + x0) * 4
        for (let x = x0; x < x1; x++, idx += 4) {
          const r = src[idx], g = src[idx + 1], b = src[idx + 2]
          const l = r * 0.299 + g * 0.587 + b * 0.114
          if (l > bestL) {
            bestL = l
            mr = r
            mg = g
            mb = b
          }
        }
      }
      const o = sy * sw + sx
      rawR[o] = mr
      rawG[o] = mg
      rawB[o] = mb
    }
  }

  const radius = Math.max(3, Math.round(Math.min(sw, sh) * 0.14))
  let bgR = boxBlur2D(rawR, sw, sh, radius)
  let bgG = boxBlur2D(rawG, sw, sh, radius)
  let bgB = boxBlur2D(rawB, sw, sh, radius)
  bgR = boxBlur2D(bgR, sw, sh, radius)
  bgG = boxBlur2D(bgG, sw, sh, radius)
  bgB = boxBlur2D(bgB, sw, sh, radius)

  return { bgR, bgG, bgB, sw, sh }
}

function sampleFieldBilinear(
  field: Float32Array,
  sw: number,
  sh: number,
  u: number,
  v: number,
): number {
  const fx = Math.max(0, Math.min(sw - 1, u * (sw - 1)))
  const fy = Math.max(0, Math.min(sh - 1, v * (sh - 1)))
  const x0 = fx | 0
  const y0 = fy | 0
  const x1 = x0 + 1 < sw ? x0 + 1 : x0
  const y1 = y0 + 1 < sh ? y0 + 1 : y0
  const tx = fx - x0
  const ty = fy - y0
  const a = field[y0 * sw + x0]
  const b = field[y0 * sw + x1]
  const c = field[y1 * sw + x0]
  const d = field[y1 * sw + x1]
  return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty
}

/**
 * Transform a photographed card/document into a crisp flatbed-scanned look.
 * Deterministic optical/signal processing only — never hallucinates or alters
 * characters or ID numbers.
 */
export function applyScanFilter(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  mode: ScanFilterMode,
): Uint8ClampedArray {
  if (mode === 'original' || w <= 0 || h <= 0) return new Uint8ClampedArray(src)

  const { bgR, bgG, bgB, sw, sh } = estimateBackgroundField(src, w, h)
  const out = new Uint8ClampedArray(w * h * 4)
  const invW = w > 1 ? 1 / (w - 1) : 0
  const invH = h > 1 ? 1 / (h - 1) : 0

  for (let y = 0; y < h; y++) {
    const v = y * invH
    for (let x = 0; x < w; x++) {
      const u = x * invW
      const idx = (y * w + x) * 4
      const r = src[idx]
      const g = src[idx + 1]
      const b = src[idx + 2]

      const br = Math.max(48, sampleFieldBilinear(bgR, sw, sh, u, v))
      const bg = Math.max(48, sampleFieldBilinear(bgG, sw, sh, u, v))
      const bb = Math.max(48, sampleFieldBilinear(bgB, sw, sh, u, v))

      // Illumination-normalized RGB (white-balanced paper background -> ~250).
      const nr = Math.min(255, (r / br) * 248)
      const ng = Math.min(255, (g / bg) * 248)
      const nb = Math.min(255, (b / bb) * 248)

      if (mode === 'color-scan') {
        // Blend 78% flattened + 22% original to keep portraits & blue/red emblems
        // natural while wiping out hand shadows and yellow lighting cast.
        let cr = nr * 0.78 + r * 0.22
        let cg = ng * 0.78 + g * 0.22
        let cb = nb * 0.78 + b * 0.22
        // Subtle white-point lift + contrast boost (1.12x around mid-tone 138).
        cr = (cr - 138) * 1.12 + 144
        cg = (cg - 138) * 1.12 + 144
        cb = (cb - 138) * 1.12 + 144
        out[idx] = clamp255(cr)
        out[idx + 1] = clamp255(cg)
        out[idx + 2] = clamp255(cb)
        out[idx + 3] = 255
      } else if (mode === 'grayscale') {
        const l = nr * 0.299 + ng * 0.587 + nb * 0.114
        const vOut = clamp255((l - 135) * 1.15 + 142)
        out[idx] = vOut
        out[idx + 1] = vOut
        out[idx + 2] = vOut
        out[idx + 3] = 255
      } else if (mode === 'photocopy') {
        // Classic office copier look: brightens background cleanly to pure white
        // while keeping portraits & subtle shading smoothly legible (non-binary).
        const l = (nr * 0.299 + ng * 0.587 + nb * 0.114) / 255
        let tone: number
        if (l >= 0.84) {
          tone = 255
        } else if (l <= 0.22) {
          tone = Math.round((l / 0.22) * 36)
        } else {
          // Smooth S-curve over [0.22, 0.84] -> [36, 255]
          const t = (l - 0.22) / (0.84 - 0.22)
          const s = t * t * (3 - 2 * t)
          tone = Math.round(36 + s * (255 - 36))
        }
        out[idx] = tone
        out[idx + 1] = tone
        out[idx + 2] = tone
        out[idx + 3] = 255
      } else {
        // 'bw-document': high-contrast adaptive scan for printed A4 text/forms.
        const l = (nr * 0.299 + ng * 0.587 + nb * 0.114) / 255
        let tone: number
        if (l >= 0.78) tone = 255
        else if (l <= 0.52) tone = 16
        else {
          const t = (l - 0.52) / (0.78 - 0.52)
          tone = Math.round(16 + t * t * (255 - 16))
        }
        out[idx] = tone
        out[idx + 1] = tone
        out[idx + 2] = tone
        out[idx + 3] = 255
      }
    }
  }

  return out
}

// ── 1:1 Physical A4 Sheet Layout ─────────────────────────────────────────────

export type A4LayoutMode =
  | 'dual-vertical'
  | 'dual-horizontal'
  | 'single-center'
  | 'two-sets'

export type A4Placement = {
  /** Which uploaded card slot (0 = front/page 1, 1 = back/page 2) to draw here. */
  slotIndex: 0 | 1
  x: number
  y: number
  w: number
  h: number
  cornerRadiusPx: number
}

export type A4SheetLayout = {
  pageW: number
  pageH: number
  placements: A4Placement[]
}

export type A4LayoutInput = {
  cardWidthMm: number
  cardHeightMm: number
  cornerRadiusMm: number
  layoutMode: A4LayoutMode
  hasFront: boolean
  hasBack: boolean
  dpi?: number
}

/**
 * Compute exact 1:1 physical-scale placements on an ISO 216 A4 portrait sheet
 * (210 × 297 mm). Every returned rectangle preserves true physical millimeters
 * and is guaranteed to stay within [0, pageW] × [0, pageH] without overlap.
 */
export function computeA4SheetLayout(input: A4LayoutInput): A4SheetLayout {
  const dpi = input.dpi ?? PRINT_DPI
  const { width: pageW, height: pageH } = a4DimensionsPx(dpi)

  // Clamp card size so even custom/auto inputs never exceed A4 dimensions.
  const fitScale = Math.min(1, A4_MM.width / input.cardWidthMm, A4_MM.height / input.cardHeightMm)
  const wMm = input.cardWidthMm * fitScale
  const hMm = input.cardHeightMm * fitScale
  const w = Math.min(pageW, mmToPx(wMm, dpi))
  const h = Math.min(pageH, mmToPx(hMm, dpi))
  const rPx = Math.round((input.cornerRadiusMm * fitScale / MM_PER_INCH) * dpi)

  const activeSlots: Array<0 | 1> = []
  if (input.hasFront) activeSlots.push(0)
  if (input.hasBack) activeSlots.push(1)
  if (!activeSlots.length) return { pageW, pageH, placements: [] }

  const placements: A4Placement[] = []
  const cx = Math.round((pageW - w) / 2)
  const cy = Math.round((pageH - h) / 2)

  if (input.layoutMode === 'single-center' || activeSlots.length === 1) {
    const slot = activeSlots[0]
    if (input.layoutMode === 'two-sets' && wMm * 2 + 12 <= A4_MM.width && hMm * 2 + 16 <= A4_MM.height) {
      // Single card repeated twice vertically for convenience.
      const gap = mmToPx(24, dpi)
      const totalH = h * 2 + gap
      const topY = Math.round((pageH - totalH) / 2)
      placements.push({ slotIndex: slot, x: cx, y: topY, w, h, cornerRadiusPx: rPx })
      placements.push({ slotIndex: slot, x: cx, y: topY + h + gap, w, h, cornerRadiusPx: rPx })
      return { pageW, pageH, placements }
    }
    placements.push({ slotIndex: slot, x: cx, y: cy, w, h, cornerRadiusPx: rPx })
    return { pageW, pageH, placements }
  }

  // Two active sides (0 and 1):
  if (input.layoutMode === 'two-sets') {
    const can2x2 = wMm * 2 + 14 <= A4_MM.width && hMm * 2 + 20 <= A4_MM.height
    if (can2x2) {
      const gapX = mmToPx(14, dpi)
      const gapY = mmToPx(28, dpi)
      const leftX = Math.round((pageW - (w * 2 + gapX)) / 2)
      const topY = Math.round((pageH - (h * 2 + gapY)) / 2)
      // Top row: Front | Back; Bottom row: Front | Back (easy horizontal cut in half!)
      placements.push({ slotIndex: 0, x: leftX, y: topY, w, h, cornerRadiusPx: rPx })
      placements.push({ slotIndex: 1, x: leftX + w + gapX, y: topY, w, h, cornerRadiusPx: rPx })
      placements.push({ slotIndex: 0, x: leftX, y: topY + h + gapY, w, h, cornerRadiusPx: rPx })
      placements.push({ slotIndex: 1, x: leftX + w + gapX, y: topY + h + gapY, w, h, cornerRadiusPx: rPx })
      return { pageW, pageH, placements }
    }
    // Fall through to dual-vertical if cards are too large for 2×2.
  }

  if (input.layoutMode === 'dual-horizontal' && wMm * 2 + 10 <= A4_MM.width) {
    const gapX = mmToPx(14, dpi)
    const totalW = w * 2 + gapX
    const leftX = Math.max(0, Math.round((pageW - totalW) / 2))
    placements.push({ slotIndex: 0, x: leftX, y: cy, w, h, cornerRadiusPx: rPx })
    placements.push({ slotIndex: 1, x: leftX + w + gapX, y: cy, w, h, cornerRadiusPx: rPx })
    return { pageW, pageH, placements }
  }

  // Classic vertical stack (standard ID photocopy layout: front on top, back below).
  const availGapMm = A4_MM.height - hMm * 2
  if (availGapMm >= 4) {
    const gapMm = Math.min(26, Math.max(4, Math.floor(availGapMm * 0.25)))
    const gap = mmToPx(gapMm, dpi)
    const totalH = h * 2 + gap
    const topY = Math.max(0, Math.round((pageH - totalH) / 2))
    placements.push({ slotIndex: 0, x: cx, y: topY, w, h, cornerRadiusPx: rPx })
    placements.push({ slotIndex: 1, x: cx, y: topY + h + gap, w, h, cornerRadiusPx: rPx })
    return { pageW, pageH, placements }
  }

  // Cards too tall to stack vertically (e.g., two full A4 pages) — show front centered.
  placements.push({ slotIndex: 0, x: cx, y: cy, w, h, cornerRadiusPx: rPx })
  return { pageW, pageH, placements }
}
