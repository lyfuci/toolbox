import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  DOCALIGNER_CDN_URLS,
  DOCALIGNER_INPUT_SIZE,
  ORT_WASM_CDN_BASE,
  decodeDocAlignerHeatmap,
  preprocessDocAlignerBgr,
} from '@/lib/doc-scanner-ai'
import { applyRoundedCornerMask, applyScanFilter, warpPerspectiveRGBA } from '@/lib/doc-scanner'

describe('doc-scanner-ai preprocessing & heatmap decoding', () => {
  it('points all runtime WASM and ONNX assets to external CDNs (zero origin traffic)', () => {
    expect(ORT_WASM_CDN_BASE.startsWith('https://cdn.jsdelivr.net/')).toBe(true)
    expect(DOCALIGNER_CDN_URLS.length).toBeGreaterThanOrEqual(2)
    for (const url of DOCALIGNER_CDN_URLS) {
      expect(url.startsWith('https://')).toBe(true)
      expect(url).not.toContain('toolbox.seansun.net')
    }
  })

  it('packs RGBA image into [1, 3, 256, 256] BGR float32 tensor in [0, 1]', () => {
    // 4×4 solid orange-ish pixel (R=255, G=128, B=51).
    const w = 4, h = 4
    const rgba = new Uint8ClampedArray(w * h * 4)
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = 255
      rgba[i * 4 + 1] = 128
      rgba[i * 4 + 2] = 51
      rgba[i * 4 + 3] = 255
    }
    const tensor = preprocessDocAlignerBgr(rgba, w, h, DOCALIGNER_INPUT_SIZE)
    const plane = DOCALIGNER_INPUT_SIZE * DOCALIGNER_INPUT_SIZE
    expect(tensor.length).toBe(3 * plane)
    // Channel 0 = B, Channel 1 = G, Channel 2 = R
    expect(tensor[0]).toBeCloseTo(51 / 255, 5)
    expect(tensor[plane]).toBeCloseTo(128 / 255, 5)
    expect(tensor[2 * plane]).toBeCloseTo(1.0, 5)
  })

  it('extracts 4 ordered corners from largest connected heatmap blobs and ignores noise speckles', () => {
    const hmW = 64, hmH = 64
    const plane = hmW * hmH
    const data = new Float32Array(4 * plane)

    // Expected corner centers in 64x64 heatmap space -> scaled to 640x480 image.
    const peaks: Array<[number, number]> = [
      [10, 12], // TL
      [52, 10], // TR
      [54, 50], // BR
      [8, 52],  // BL
    ]

    peaks.forEach(([px, py], c) => {
      // Paint a 3x3 high-confidence blob around (px, py)
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          data[c * plane + (py + dy) * hmW + (px + dx)] = dx === 0 && dy === 0 ? 0.95 : 0.7
        }
      }
      // Also inject a single stray 1px false-positive spike far away — must be ignored
      // because the 3x3 blob has area 9 > 1.
      data[c * plane + 32 * hmW + 32] = 0.85
    })

    const res = decodeDocAlignerHeatmap(data, 4, hmH, hmW, 640, 480, 0.3)
    expect(res).not.toBeNull()
    expect(res!.minConfidence).toBeCloseTo(0.95, 4)
    expect(res!.quad[0].x).toBeCloseTo((10.5 / hmW) * 640, 1)
    expect(res!.quad[0].y).toBeCloseTo((12.5 / hmH) * 480, 1)
    expect(res!.quad[1].x).toBeCloseTo((52.5 / hmW) * 640, 1)
    expect(res!.quad[2].x).toBeCloseTo((54.5 / hmW) * 640, 1)
    expect(res!.quad[3].y).toBeCloseTo((52.5 / hmH) * 480, 1)
  })

  it('returns null when any corner heatmap falls below confidence threshold', () => {
    const hmW = 32, hmH = 32
    const data = new Float32Array(4 * hmW * hmH)
    // Only populate 3 corners; 4th remains below 0.3.
    data[0 * hmW * hmH + 5 * hmW + 5] = 0.9
    data[1 * hmW * hmH + 5 * hmW + 25] = 0.9
    data[2 * hmW * hmH + 25 * hmW + 25] = 0.9
    data[3 * hmW * hmH + 25 * hmW + 5] = 0.15
    expect(decodeDocAlignerHeatmap(data, 4, hmH, hmW, 320, 240, 0.3)).toBeNull()
  })
})

const realModelPath = process.env.DOCALIGNER_MODEL_PATH
const hasRealModel = Boolean(realModelPath && fs.existsSync(realModelPath))

describe.skipIf(!hasRealModel)('real DocAligner ONNX end-to-end (opt-in via DOCALIGNER_MODEL_PATH)', () => {
  it('detects all 4 corners under thumb occlusion + directional shadow and completes 300 DPI scan pipeline', async () => {
    const ort = await import('onnxruntime-web/wasm')
    ort.env.wasm.numThreads = 1
    ;(ort.env.wasm as { wasmBinary?: Uint8Array }).wasmBinary = fs.readFileSync(
      path.resolve('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm'),
    )
    const session = await ort.InferenceSession.create(fs.readFileSync(realModelPath!), {
      executionProviders: ['wasm'],
    })

    const W = 480
    const H = 360
    const gt = [
      { x: 92, y: 88 },
      { x: 388, y: 66 },
      { x: 406, y: 266 },
      { x: 74, y: 282 },
    ]
    const inPoly = (x: number, y: number) => {
      let inside = false
      for (let i = 0, j = 3; i < 4; j = i++) {
        const a = gt[i]
        const b = gt[j]
        if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) {
          inside = !inside
        }
      }
      return inside
    }
    const rgba = new Uint8ClampedArray(W * H * 4)
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const grain = ((x * 13 + y * 7) % 19) - 9
        let r = 68 + grain
        let g = 58 + grain
        let b = 52 + grain
        if (inPoly(x, y)) {
          const shade = 0.72 + 0.28 * (x / W)
          r = Math.round(236 * shade)
          g = Math.round(240 * shade)
          b = Math.round(244 * shade)
          if (y > 125 && y < 230 && x > 120 && x < 285 && y % 18 < 4) {
            r = 35
            g = 38
            b = 45
          }
          if (x > 300 && x < 368 && y > 110 && y < 215) {
            r = 115
            g = 155
            b = 205
          }
        }
        // Skin-toned thumb overlapping the bottom-left corner (74, 282)
        if (Math.hypot(x - 78, y - 280) < 28) {
          r = 212
          g = 152
          b = 126
        }
        const i = (y * W + x) * 4
        rgba[i] = r
        rgba[i + 1] = g
        rgba[i + 2] = b
        rgba[i + 3] = 255
      }
    }

    const input = preprocessDocAlignerBgr(rgba, W, H)
    const out = await session.run({
      [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, 256, 256]),
    })
    const hm = out[session.outputNames[0]]
    const decoded = decodeDocAlignerHeatmap(
      hm.data as Float32Array,
      hm.dims[1],
      hm.dims[2],
      hm.dims[3],
      W,
      H,
    )
    expect(decoded).not.toBeNull()
    expect(decoded!.minConfidence).toBeGreaterThan(0.5)
    for (let i = 0; i < 4; i++) {
      const err = Math.hypot(decoded!.quad[i].x - gt[i].x, decoded!.quad[i].y - gt[i].y)
      expect(err).toBeLessThan(10)
    }

    const warped = warpPerspectiveRGBA(rgba, W, H, decoded!.quad, 1011, 638, { edgeInsetPx: 6 })
    const scanned = applyScanFilter(warped, 1011, 638, 'color-scan')
    const rounded = applyRoundedCornerMask(scanned, 1011, 638, 38)
    expect(rounded.length).toBe(1011 * 638 * 4)
    expect([rounded[0], rounded[1], rounded[2]]).toEqual([255, 255, 255])
  })
})
