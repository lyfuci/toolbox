import { describe, it, expect } from 'vitest'
import {
  A4_MM,
  DOC_PRESETS,
  PRINT_DPI,
  a4DimensionsPx,
  applyHomography,
  applyRoundedCornerMask,
  applyScanFilter,
  applyTouchupStrokes,
  cleanBorderArtifacts,
  computeA4SheetLayout,
  computeHomography,
  computeOutputPx,
  defaultQuad,
  detectQuadClassical,
  getDocPreset,
  isConvexQuad,
  mmToPt,
  mmToPx,
  orderQuadCorners,
  rotateQuad90CW,
  warpPerspectiveRGBA,
  type Quad,
} from '@/lib/doc-scanner'
import { buildPdf, PAGE_SIZES_PT } from '@/lib/images-to-pdf'

function makeSolidRGBA(w: number, h: number, r: number, g: number, b: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4)
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = r
    buf[i * 4 + 1] = g
    buf[i * 4 + 2] = b
    buf[i * 4 + 3] = 255
  }
  return buf
}

function pointInPoly(x: number, y: number, poly: Quad): boolean {
  let inside = false
  for (let i = 0, j = 3; i < 4; j = i++) {
    const xi = poly[i].x, yi = poly[i].y
    const xj = poly[j].x, yj = poly[j].y
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside
    }
  }
  return inside
}

describe('doc-scanner geometry & homography', () => {
  it('orders scrambled and 45-degree rotated corners clockwise from top-left', () => {
    const scrambled: Quad = [
      { x: 200, y: 150 },
      { x: 20, y: 30 },
      { x: 20, y: 150 },
      { x: 200, y: 30 },
    ]
    expect(orderQuadCorners(scrambled)).toEqual([
      { x: 20, y: 30 },
      { x: 200, y: 30 },
      { x: 200, y: 150 },
      { x: 20, y: 150 },
    ])

    // 45° rotated diamond — all 4 distinct points survive without collision.
    const diamond: Quad = [
      { x: 100, y: 0 },
      { x: 200, y: 100 },
      { x: 100, y: 200 },
      { x: 0, y: 100 },
    ]
    const ordered = orderQuadCorners([diamond[2], diamond[0], diamond[3], diamond[1]])
    expect(isConvexQuad(ordered)).toBe(true)
    expect(new Set(ordered.map((p) => `${p.x},${p.y}`)).size).toBe(4)
  })

  it('rejects concave and collinear quads', () => {
    const concave: Quad = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 30, y: 30 },
      { x: 0, y: 100 },
    ]
    expect(isConvexQuad(concave)).toBe(false)

    const collinear: Quad = [
      { x: 0, y: 0 },
      { x: 50, y: 50 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ]
    expect(isConvexQuad(collinear)).toBe(false)
    expect(() =>
      computeHomography(collinear, [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
        { x: 0, y: 10 },
      ]),
    ).toThrow()
  })

  it('maps all 4 source corners to target corners with < 1e-6 error', () => {
    const src: Quad = [
      { x: 42, y: 65 },
      { x: 260, y: 40 },
      { x: 285, y: 192 },
      { x: 24, y: 205 },
    ]
    const dst: Quad = [
      { x: 0, y: 0 },
      { x: 199, y: 0 },
      { x: 199, y: 119 },
      { x: 0, y: 119 },
    ]
    const H = computeHomography(src, dst)
    for (let i = 0; i < 4; i++) {
      const p = applyHomography(H, src[i].x, src[i].y)
      expect(p.x).toBeCloseTo(dst[i].x, 6)
      expect(p.y).toBeCloseTo(dst[i].y, 6)
    }
  })

  it('recovers a perspective-warped 4-quadrant card accurately', () => {
    const dstW = 120
    const dstH = 80
    // Build a ground-truth 4-colored card image: TL=red, TR=green, BR=blue, BL=yellow.
    const truth = new Uint8ClampedArray(dstW * dstH * 4)
    for (let y = 0; y < dstH; y++) {
      for (let x = 0; x < dstW; x++) {
        const i = (y * dstW + x) * 4
        const right = x >= dstW / 2
        const bottom = y >= dstH / 2
        truth[i] = !bottom && !right ? 240 : bottom && !right ? 240 : 20
        truth[i + 1] = !bottom && right ? 240 : bottom && !right ? 240 : 20
        truth[i + 2] = bottom && right ? 240 : 20
        truth[i + 3] = 255
      }
    }

    // Project truth into a tilted 240x180 photo using exact inverse mapping.
    const srcW = 240
    const srcH = 180
    const quad: Quad = [
      { x: 52, y: 42 },
      { x: 196, y: 28 },
      { x: 212, y: 148 },
      { x: 34, y: 156 },
    ]
    const rect: Quad = [
      { x: 0, y: 0 },
      { x: dstW - 1, y: 0 },
      { x: dstW - 1, y: dstH - 1 },
      { x: 0, y: dstH - 1 },
    ]
    const H_photoToCard = computeHomography(quad, rect)
    const photo = makeSolidRGBA(srcW, srcH, 50, 45, 40)
    for (let y = 0; y < srcH; y++) {
      for (let x = 0; x < srcW; x++) {
        const p = applyHomography(H_photoToCard, x, y)
        const cx = Math.round(p.x)
        const cy = Math.round(p.y)
        if (cx >= 0 && cx < dstW && cy >= 0 && cy < dstH) {
          const si = (cy * dstW + cx) * 4
          const di = (y * srcW + x) * 4
          photo[di] = truth[si]
          photo[di + 1] = truth[si + 1]
          photo[di + 2] = truth[si + 2]
          photo[di + 3] = 255
        }
      }
    }

    const rectified = warpPerspectiveRGBA(photo, srcW, srcH, quad, dstW, dstH)
    const sample = (x: number, y: number) => {
      const i = (y * dstW + x) * 4
      return [rectified[i], rectified[i + 1], rectified[i + 2]]
    }
    // Check centers of all 4 quadrants match ground truth within tolerance.
    expect(sample(30, 20)[0]).toBeGreaterThan(220) // TL red
    expect(sample(90, 20)[1]).toBeGreaterThan(220) // TR green
    expect(sample(90, 60)[2]).toBeGreaterThan(220) // BR blue
    expect(sample(30, 60)[0]).toBeGreaterThan(220) // BL yellow (R+G)
    expect(sample(30, 60)[1]).toBeGreaterThan(220)
  })

  it('fills out-of-frame virtual corners cleanly with white and trims dark rim via edgeInsetPx', () => {
    // 60x40 white card with a 2px black border.
    const w = 60, h = 40
    const src = makeSolidRGBA(w, h, 250, 250, 250)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (x < 2 || x >= w - 2 || y < 2 || y >= h - 2) {
          const i = (y * w + x) * 4
          src[i] = src[i + 1] = src[i + 2] = 0
        }
      }
    }
    const fullQuad: Quad = [
      { x: 0, y: 0 },
      { x: w - 1, y: 0 },
      { x: w - 1, y: h - 1 },
      { x: 0, y: h - 1 },
    ]
    const trimmed = warpPerspectiveRGBA(src, w, h, fullQuad, w, h, { edgeInsetPx: 3 })
    // Outer corners of trimmed output should now sample interior white, not the black border!
    expect(trimmed[0]).toBeGreaterThan(230)
    expect(trimmed[(w - 1) * 4]).toBeGreaterThan(230)

    // Virtual corner dragged outside source frame fills with pure white.
    const outsideQuad: Quad = [
      { x: -10, y: -10 },
      { x: w - 1, y: 0 },
      { x: w - 1, y: h - 1 },
      { x: 0, y: h - 1 },
    ]
    const ext = warpPerspectiveRGBA(src, w, h, outsideQuad, w, h)
    expect([ext[0], ext[1], ext[2], ext[3]]).toEqual([255, 255, 255, 255])
  })

  it('returns to original quad after four 90-degree clockwise rotations', () => {
    let w = 200, h = 120
    const orig = defaultQuad(w, h)
    let q = orig
    for (let i = 0; i < 4; i++) {
      q = rotateQuad90CW(q, h)
      const nextW = h
      h = w
      w = nextW
    }
    for (let i = 0; i < 4; i++) {
      expect(q[i].x).toBeCloseTo(orig[i].x, 4)
      expect(q[i].y).toBeCloseTo(orig[i].y, 4)
    }
  })
})

describe('classical auto-corner detection', () => {
  it('locates a tilted light card on a dark background accurately', () => {
    const w = 240, h = 180
    const gt: Quad = [
      { x: 46, y: 40 },
      { x: 198, y: 32 },
      { x: 208, y: 142 },
      { x: 36, y: 150 },
    ]
    const img = makeSolidRGBA(w, h, 45, 38, 32)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (pointInPoly(x, y, gt)) {
          const i = (y * w + x) * 4
          img[i] = 240
          img[i + 1] = 242
          img[i + 2] = 245
        }
      }
    }
    const detected = detectQuadClassical(img, w, h)
    expect(detected).not.toBeNull()
    for (let i = 0; i < 4; i++) {
      expect(Math.hypot(detected![i].x - gt[i].x, detected![i].y - gt[i].y)).toBeLessThan(6)
    }
  })

  it('returns null gracefully on a blank uniform image', () => {
    const blank = makeSolidRGBA(120, 90, 200, 200, 200)
    expect(detectQuadClassical(blank, 120, 90)).toBeNull()
  })
})

describe('hand-held corner mask, touch-up & scan filters', () => {
  it('masks all 4 rounded corner tips cleanly to white while keeping interior intact', () => {
    const w = 100, h = 64
    const dark = makeSolidRGBA(w, h, 30, 40, 50)
    const masked = applyRoundedCornerMask(dark, w, h, 10)
    const px = (x: number, y: number) => {
      const i = (y * w + x) * 4
      return [masked[i], masked[i + 1], masked[i + 2]]
    }
    expect(px(0, 0)).toEqual([255, 255, 255])
    expect(px(w - 1, 0)).toEqual([255, 255, 255])
    expect(px(0, h - 1)).toEqual([255, 255, 255])
    expect(px(w - 1, h - 1)).toEqual([255, 255, 255])
    expect(px(50, 32)).toEqual([30, 40, 50])
  })

  it('removes a fingertip artifact with whiteout and PatchMatch inpaint strokes', () => {
    const w = 80, h = 50
    // Light blue card background with an orange fingertip blob at the right edge.
    const card = makeSolidRGBA(w, h, 220, 232, 245)
    for (let y = 18; y <= 32; y++) {
      for (let x = 66; x < w; x++) {
        const i = (y * w + x) * 4
        card[i] = 215
        card[i + 1] = 140
        card[i + 2] = 110
      }
    }

    const whited = applyTouchupStrokes(card, w, h, [
      { id: 's1', mode: 'whiteout', radiusNorm: 0.2, points: [{ x: 0.92, y: 0.5 }] },
    ])
    const wi = (25 * w + 73) * 4
    expect([whited[wi], whited[wi + 1], whited[wi + 2]]).toEqual([255, 255, 255])

    const inpainted = applyTouchupStrokes(card, w, h, [
      { id: 's2', mode: 'inpaint', radiusNorm: 0.22, points: [{ x: 0.92, y: 0.5 }] },
    ])
    // Inpainted fingertip pixel should recover the light blue background (B > 220, G > 210).
    expect(inpainted[wi + 2]).toBeGreaterThan(220)
    expect(inpainted[wi + 1]).toBeGreaterThan(210)
  })

  it('flattens directional lighting shadow and produces neutral grayscale for photocopy', () => {
    const w = 160, h = 100
    const img = new Uint8ClampedArray(w * h * 4)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        // Paper brightness ramps from shadowed 110 on left to bright 220 on right.
        const paper = 110 + (x / (w - 1)) * 110
        const isText = y >= 45 && y <= 52 && x >= 25 && x <= 135 && x % 10 < 4
        const v = isText ? paper * 0.25 : paper
        const i = (y * w + x) * 4
        img[i] = Math.round(v)
        img[i + 1] = Math.round(v * 0.97)
        img[i + 2] = Math.round(v * 0.92) // warm phone cast
        img[i + 3] = 255
      }
    }

    const colorScan = applyScanFilter(img, w, h, 'color-scan')
    const leftPaper = colorScan[(20 * w + 15) * 4]
    const rightPaper = colorScan[(20 * w + 145) * 4]
    // Shadow gap reduced from 110 down to < 35 and both sides lifted bright.
    expect(Math.abs(rightPaper - leftPaper)).toBeLessThan(35)
    expect(leftPaper).toBeGreaterThan(205)

    const copy = applyScanFilter(img, w, h, 'photocopy')
    const pIdx = (20 * w + 15) * 4
    expect(copy[pIdx]).toBe(copy[pIdx + 1])
    expect(copy[pIdx + 1]).toBe(copy[pIdx + 2])
    expect(copy[pIdx]).toBeGreaterThanOrEqual(240)
    const textIdx = (48 * w + 31) * 4
    expect(copy[textIdx]).toBeLessThan(90)
  })

  it('automatically removes border fingertips and corner shadows while preserving red emblem and interior text', () => {
    const w = 220, h = 140
    // Clean bright scanned ID card paper (~244, 246, 248)
    const card = makeSolidRGBA(w, h, 244, 246, 248)

    // 1) Top-center warm thumb pinching the top edge (y = 0..16, x = 80..135)
    for (let y = 0; y < 16; y++) {
      for (let x = 80; x < 135; x++) {
        if (Math.hypot((x - 107) / 28, y / 16) <= 1) {
          const i = (y * w + x) * 4
          card[i] = 188
          card[i + 1] = 162
          card[i + 2] = 148
        }
      }
    }

    // 2) Top-left dark corner shadow extending inside the rounded corner (x + y < 22)
    for (let y = 0; y < 22; y++) {
      for (let x = 0; x < 22; x++) {
        if (x + y < 20) {
          const i = (y * w + x) * 4
          card[i] = 110
          card[i + 1] = 98
          card[i + 2] = 90
        }
      }
    }

    // 3) Vivid red/gold national emblem nearby (x = 24..54, y = 20..52) — MUST stay untouched!
    for (let y = 20; y < 52; y++) {
      for (let x = 24; x < 54; x++) {
        const i = (y * w + x) * 4
        card[i] = 225
        card[i + 1] = 80
        card[i + 2] = 40
      }
    }

    // 4) Interior black text (x = 70..160, y = 60..72) — MUST stay untouched!
    for (let y = 60; y < 72; y++) {
      for (let x = 70; x < 160; x++) {
        const i = (y * w + x) * 4
        card[i] = 25
        card[i + 1] = 28
        card[i + 2] = 32
      }
    }

    const res = cleanBorderArtifacts(card, w, h, 8)
    expect(res.cleanedRegions).toBeGreaterThanOrEqual(2)

    // Top-center thumb & top-left corner shadow should be restored to bright clean paper (>230)
    const thumbPx = (6 * w + 107) * 4
    expect(res.data[thumbPx]).toBeGreaterThan(230)
    expect(res.data[thumbPx + 1]).toBeGreaterThan(230)
    expect(res.data[thumbPx + 2]).toBeGreaterThan(230)

    const cornerPx = (10 * w + 8) * 4
    expect(res.data[cornerPx]).toBeGreaterThan(230)

    // Red emblem & interior black text MUST remain completely intact
    const emblemPx = (35 * w + 38) * 4
    expect([res.data[emblemPx], res.data[emblemPx + 1], res.data[emblemPx + 2]]).toEqual([225, 80, 40])
    const textPx = (65 * w + 100) * 4
    expect([res.data[textPx], res.data[textPx + 1], res.data[textPx + 2]]).toEqual([25, 28, 32])
  })

  it('cleans thin dark-brown outer-rim bevel slivers consistently at full 300 DPI resolution', () => {
    const w = 1011, h = 638
    const card = makeSolidRGBA(w, h, 246, 247, 248)
    // Thin reddish-brown fingernail/rim sliver right along y = 1..6 (previously missed by fixed 3px seed / loose red guard)
    for (let y = 1; y <= 6; y++) {
      for (let x = 420; x <= 520; x++) {
        const i = (y * w + x) * 4
        card[i] = 141
        card[i + 1] = 104
        card[i + 2] = 95
      }
    }
    // Thin dark corner bevel inside the 38px rounded corner arc (x = 18..42, y = 2..8)
    for (let y = 2; y <= 8; y++) {
      for (let x = 18; x <= 42; x++) {
        const i = (y * w + x) * 4
        card[i] = 114
        card[i + 1] = 103
        card[i + 2] = 99
      }
    }
    const res = cleanBorderArtifacts(card, w, h, 38)
    expect(res.cleanedRegions).toBeGreaterThanOrEqual(2)
    expect(res.data[(3 * w + 470) * 4]).toBeGreaterThan(232)
    expect(res.data[(5 * w + 30) * 4]).toBeGreaterThan(232)
  })
})

describe('physical presets, 1:1 A4 layout & PDF export contract', () => {
  it('computes exact 300 DPI pixel sizes for ISO ID-1 card and A4 sheet', () => {
    const a4 = a4DimensionsPx(PRINT_DPI)
    expect(a4).toEqual({ width: 2480, height: 3508 })

    const id = computeOutputPx(getDocPreset('id-card'), undefined, PRINT_DPI)
    expect(id.width).toBe(1011)
    expect(id.height).toBe(638)
    expect(mmToPx(3.18, PRINT_DPI)).toBe(38)
  })

  it('preserves exact 1:1 physical millimeter proportions on A4 for every fixed preset', () => {
    for (const preset of DOC_PRESETS) {
      if (preset.widthMm === null || preset.heightMm === null) continue
      const layout = computeA4SheetLayout({
        cardWidthMm: preset.widthMm,
        cardHeightMm: preset.heightMm,
        cornerRadiusMm: preset.cornerRadiusMm,
        layoutMode: preset.dualSided ? 'dual-vertical' : 'single-center',
        hasFront: true,
        hasBack: preset.dualSided,
        dpi: PRINT_DPI,
      })
      expect(layout.placements.length).toBeGreaterThanOrEqual(1)
      const expectedW = Math.round((preset.widthMm / A4_MM.width) * layout.pageW)
      const expectedH = Math.round((preset.heightMm / A4_MM.height) * layout.pageH)
      for (const p of layout.placements) {
        expect(Math.abs(p.w - expectedW)).toBeLessThanOrEqual(1)
        expect(Math.abs(p.h - expectedH)).toBeLessThanOrEqual(1)
        expect(p.x).toBeGreaterThanOrEqual(0)
        expect(p.y).toBeGreaterThanOrEqual(0)
        expect(p.x + p.w).toBeLessThanOrEqual(layout.pageW)
        expect(p.y + p.h).toBeLessThanOrEqual(layout.pageH)
      }
    }
  })

  it('lays out 2 full ID card sets (4 placements) on A4 without overlap', () => {
    const id = getDocPreset('id-card')
    const layout = computeA4SheetLayout({
      cardWidthMm: id.widthMm!,
      cardHeightMm: id.heightMm!,
      cornerRadiusMm: id.cornerRadiusMm,
      layoutMode: 'two-sets',
      hasFront: true,
      hasBack: true,
      dpi: PRINT_DPI,
    })
    expect(layout.placements).toHaveLength(4)
    for (let i = 0; i < layout.placements.length; i++) {
      const a = layout.placements[i]
      expect(a.x).toBeGreaterThanOrEqual(0)
      expect(a.y).toBeGreaterThanOrEqual(0)
      expect(a.x + a.w).toBeLessThanOrEqual(layout.pageW)
      expect(a.y + a.h).toBeLessThanOrEqual(layout.pageH)
      for (let j = i + 1; j < layout.placements.length; j++) {
        const b = layout.placements[j]
        const overlaps =
          a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
        expect(overlaps).toBe(false)
      }
    }
  })

  it('generates an exact A4 PDF MediaBox [0 0 595.28 841.89] via buildPdf', () => {
    const a4PtW = mmToPt(A4_MM.width)
    const a4PtH = mmToPt(A4_MM.height)
    expect(a4PtW).toBeCloseTo(PAGE_SIZES_PT.a4[0], 1)
    expect(a4PtH).toBeCloseTo(PAGE_SIZES_PT.a4[1], 1)

    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9])
    const pdf = buildPdf(
      [
        {
          width: 2480,
          height: 3508,
          data: fakeJpeg,
          filter: 'DCTDecode',
          layout: {
            pageW: PAGE_SIZES_PT.a4[0],
            pageH: PAGE_SIZES_PT.a4[1],
            x: 0,
            y: 0,
            w: PAGE_SIZES_PT.a4[0],
            h: PAGE_SIZES_PT.a4[1],
          },
        },
      ],
      { title: 'ID Card A4 Scan' },
    )
    const text = new TextDecoder('latin1').decode(pdf)
    expect(text.startsWith('%PDF-1.4\n')).toBe(true)
    expect(text).toContain('/MediaBox [0 0 595.28 841.89]')
    expect(text).toContain('595.28 0 0 841.89 0 0 cm')
  })
})
