/**
 * On-demand browser-local AI document corner detector powered by DocAligner
 * (LCNet100 heatmap_reg, ~4.77 MB, Apache-2.0) running on onnxruntime-web.
 *
 * ZERO traffic is served from this site's own origin:
 *  - ONNX Runtime WASM artifacts load directly from jsDelivr CDN.
 *  - Model weights download on demand from external mirrors (hf-mirror ->
 *    huggingface, or user-supplied URL / local .onnx file), verified against
 *    the pinned SHA-256 hash and cached permanently in browser CacheStorage.
 *  - Every image pixel stays 100% inside the browser; nothing is ever uploaded.
 */

import { isConvexQuad, orderQuadCorners, type Point2D, type Quad } from '@/lib/doc-scanner'

export const DOCALIGNER_INPUT_SIZE = 256
export const DOCALIGNER_MODEL_BYTES = 4_767_987
export const DOCALIGNER_MODEL_SHA256 =
  'f4117b786e3a18470f3865c93f3c2bd69d9b998edd60f385574a5c665e79594e'

export const ORT_WASM_CDN_BASE =
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/'

export const DOCALIGNER_CDN_URLS: readonly string[] = [
  'https://hf-mirror.com/kittypdf/DocAligner-ONNX/resolve/main/docaligner-lcnet100.onnx',
  'https://huggingface.co/kittypdf/DocAligner-ONNX/resolve/main/docaligner-lcnet100.onnx',
]

const CACHE_NAME = 'toolbox-docaligner-v1'
const CACHE_KEY = 'https://cache.local/docaligner-lcnet100.onnx'

export type AiProgressEvent = {
  stage: 'checking-cache' | 'downloading' | 'verifying' | 'initializing' | 'inferring'
  loadedBytes?: number
  totalBytes?: number
  sourceUrl?: string
}

export type AiDetectResult = {
  quad: Quad
  minConfidence: number
  source: 'memory' | 'cache' | 'cdn' | 'local'
}

type OrtModule = typeof import('onnxruntime-web/wasm')
type OrtSession = import('onnxruntime-web/wasm').InferenceSession

let cachedSession: OrtSession | null = null
let cachedSource: 'cache' | 'cdn' | 'local' = 'cache'
let ortModulePromise: Promise<OrtModule> | null = null

/**
 * Resize RGBA image to 256×256 using bilinear sampling and pack into NCHW
 * Float32Array [1, 3, 256, 256] in BGR order scaled to [0, 1], matching
 * upstream `docaligner/heatmap_reg/infer.py`.
 */
export function preprocessDocAlignerBgr(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  size = DOCALIGNER_INPUT_SIZE,
): Float32Array {
  if (srcW <= 0 || srcH <= 0 || rgba.length < srcW * srcH * 4) {
    throw new Error('Invalid image buffer for DocAligner preprocessing')
  }
  const plane = size * size
  const tensor = new Float32Array(3 * plane)
  const scaleX = srcW / size
  const scaleY = srcH / size
  const maxX = srcW - 1
  const maxY = srcH - 1
  const inv255 = 1 / 255

  for (let y = 0; y < size; y++) {
    const sy = Math.max(0, Math.min(maxY, (y + 0.5) * scaleY - 0.5))
    const y0 = sy | 0
    const y1 = y0 < maxY ? y0 + 1 : maxY
    const fy = sy - y0
    const rowOff = y * size

    for (let x = 0; x < size; x++) {
      const sx = Math.max(0, Math.min(maxX, (x + 0.5) * scaleX - 0.5))
      const x0 = sx | 0
      const x1 = x0 < maxX ? x0 + 1 : maxX
      const fx = sx - x0

      const w00 = (1 - fx) * (1 - fy)
      const w10 = fx * (1 - fy)
      const w01 = (1 - fx) * fy
      const w11 = fx * fy

      const i00 = (y0 * srcW + x0) * 4
      const i10 = (y0 * srcW + x1) * 4
      const i01 = (y1 * srcW + x0) * 4
      const i11 = (y1 * srcW + x1) * 4

      const r = rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11
      const g =
        rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11
      const b =
        rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11

      const dstIdx = rowOff + x
      tensor[dstIdx] = b * inv255
      tensor[plane + dstIdx] = g * inv255
      tensor[2 * plane + dstIdx] = r * inv255
    }
  }

  return tensor
}

/**
 * Decode DocAligner's [1, 4, hmH, hmW] corner heatmaps into original image
 * coordinates by taking the weighted centroid of the largest connected region
 * above `threshold` per corner channel (mirrors upstream `postprocess`).
 */
export function decodeDocAlignerHeatmap(
  data: Float32Array | readonly number[],
  channels: number,
  hmH: number,
  hmW: number,
  origW: number,
  origH: number,
  threshold = 0.3,
): { quad: Quad; minConfidence: number } | null {
  if (channels < 4 || hmH <= 0 || hmW <= 0 || origW <= 0 || origH <= 0) return null
  const plane = hmH * hmW
  if (data.length < 4 * plane) return null

  const corners: Point2D[] = []
  let minConfidence = 1
  const visited = new Uint8Array(plane)
  const queue = new Int32Array(plane)

  for (let c = 0; c < 4; c++) {
    const base = c * plane
    visited.fill(0)
    let bestCount = 0
    let bestWeightSum = 0
    let bestXSum = 0
    let bestYSum = 0
    let bestPeak = 0

    for (let idx = 0; idx < plane; idx++) {
      if (visited[idx] || data[base + idx] < threshold) continue
      let head = 0
      let tail = 0
      queue[tail++] = idx
      visited[idx] = 1

      let count = 0
      let wSum = 0
      let xSum = 0
      let ySum = 0
      let peak = 0

      while (head < tail) {
        const cur = queue[head++]
        const val = data[base + cur]
        const cx = cur % hmW
        const cy = (cur - cx) / hmW
        count++
        wSum += val
        xSum += (cx + 0.5) * val
        ySum += (cy + 0.5) * val
        if (val > peak) peak = val

        if (cx > 0) {
          const nb = cur - 1
          if (!visited[nb] && data[base + nb] >= threshold) {
            visited[nb] = 1
            queue[tail++] = nb
          }
        }
        if (cx + 1 < hmW) {
          const nb = cur + 1
          if (!visited[nb] && data[base + nb] >= threshold) {
            visited[nb] = 1
            queue[tail++] = nb
          }
        }
        if (cy > 0) {
          const nb = cur - hmW
          if (!visited[nb] && data[base + nb] >= threshold) {
            visited[nb] = 1
            queue[tail++] = nb
          }
        }
        if (cy + 1 < hmH) {
          const nb = cur + hmW
          if (!visited[nb] && data[base + nb] >= threshold) {
            visited[nb] = 1
            queue[tail++] = nb
          }
        }
      }

      if (count > bestCount || (count === bestCount && wSum > bestWeightSum)) {
        bestCount = count
        bestWeightSum = wSum
        bestXSum = xSum
        bestYSum = ySum
        bestPeak = peak
      }
    }

    if (bestCount === 0 || bestWeightSum <= 0) return null
    minConfidence = Math.min(minConfidence, bestPeak)
    corners.push({
      x: (bestXSum / bestWeightSum) * (origW / hmW),
      y: (bestYSum / bestWeightSum) * (origH / hmH),
    })
  }

  const quad = orderQuadCorners(corners as [Point2D, Point2D, Point2D, Point2D])
  if (!isConvexQuad(quad)) return null
  return { quad, minConfidence }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

async function readModelFromCache(): Promise<Uint8Array | null> {
  if (typeof caches === 'undefined') return null
  try {
    const cache = await caches.open(CACHE_NAME)
    const hit = await cache.match(CACHE_KEY)
    if (!hit) return null
    const buf = await hit.arrayBuffer()
    if (buf.byteLength < 1024) return null
    return new Uint8Array(buf)
  } catch {
    return null
  }
}

async function writeModelToCache(bytes: Uint8Array): Promise<void> {
  if (typeof caches === 'undefined') return
  try {
    const cache = await caches.open(CACHE_NAME)
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    await cache.put(
      CACHE_KEY,
      new Response(copy.buffer, {
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
    )
  } catch {
    // CacheStorage may be disabled in private browsing; continue with memory cache.
  }
}

export async function isAiModelCached(): Promise<boolean> {
  if (cachedSession) return true
  if (typeof caches === 'undefined') return false
  try {
    const cache = await caches.open(CACHE_NAME)
    return Boolean(await cache.match(CACHE_KEY))
  } catch {
    return false
  }
}

export async function clearAiModelCache(): Promise<void> {
  if (cachedSession) {
    try {
      await cachedSession.release()
    } catch {
      /* ignore */
    }
    cachedSession = null
  }
  if (typeof caches !== 'undefined') {
    try {
      await caches.delete(CACHE_NAME)
    } catch {
      /* ignore */
    }
  }
}

async function fetchWithProgress(
  url: string,
  onProgress?: (ev: AiProgressEvent) => void,
): Promise<Uint8Array> {
  const controller = new AbortController()
  const headerTimer = setTimeout(() => controller.abort(), 15_000)
  let res: Response
  try {
    res = await fetch(url, { mode: 'cors', credentials: 'omit', signal: controller.signal })
  } finally {
    clearTimeout(headerTimer)
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`)
  }

  const totalBytes = Number(res.headers.get('content-length')) || DOCALIGNER_MODEL_BYTES
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer())
    onProgress?.({ stage: 'downloading', loadedBytes: buf.byteLength, totalBytes: buf.byteLength, sourceUrl: url })
    return buf
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let loadedBytes = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      loadedBytes += value.byteLength
      onProgress?.({ stage: 'downloading', loadedBytes, totalBytes, sourceUrl: url })
    }
  }

  const merged = new Uint8Array(loadedBytes)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return merged
}

async function loadOrt(): Promise<OrtModule> {
  if (!ortModulePromise) {
    ortModulePromise = import('onnxruntime-web/wasm').then((mod) => {
      // Load WASM artifacts directly from external jsDelivr CDN (zero origin traffic).
      // Single-threaded SIMD runs 256×256 LCNet100 in ~40 ms without spawning a
      // cross-origin Web Worker (which browsers block under COOP/COEP).
      mod.env.wasm.wasmPaths = ORT_WASM_CDN_BASE
      mod.env.wasm.numThreads = 1
      mod.env.wasm.proxy = false
      return mod
    })
  }
  return ortModulePromise
}

async function createSessionFromBytes(bytes: Uint8Array): Promise<OrtSession> {
  const ort = await loadOrt()
  return ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] })
}

/**
 * Load a user-selected local `.onnx` DocAligner model (offline / intranet fallback).
 */
export async function loadAiModelFromFile(file: File): Promise<void> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const session = await createSessionFromBytes(bytes)
  if (cachedSession) {
    try {
      await cachedSession.release()
    } catch {
      /* ignore */
    }
  }
  cachedSession = session
  cachedSource = 'local'
  await writeModelToCache(bytes)
}

async function ensureSession(opts?: {
  onProgress?: (ev: AiProgressEvent) => void
  customUrl?: string
}): Promise<{ session: OrtSession; source: 'memory' | 'cache' | 'cdn' | 'local' }> {
  if (cachedSession) {
    return { session: cachedSession, source: cachedSource === 'local' ? 'local' : 'memory' }
  }

  opts?.onProgress?.({ stage: 'checking-cache' })
  const customUrl = opts?.customUrl?.trim()
  if (!customUrl) {
    const cachedBytes = await readModelFromCache()
    if (cachedBytes) {
      opts?.onProgress?.({ stage: 'initializing' })
      cachedSession = await createSessionFromBytes(cachedBytes)
      cachedSource = 'cache'
      return { session: cachedSession, source: 'cache' }
    }
  }

  const urls = customUrl ? [customUrl] : DOCALIGNER_CDN_URLS
  const errors: string[] = []
  let downloaded: Uint8Array | null = null

  for (const url of urls) {
    try {
      downloaded = await fetchWithProgress(url, opts?.onProgress)
      break
    } catch (e) {
      errors.push(`${url}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  if (!downloaded) {
    throw new Error(errors.join(' | '))
  }

  // Verify byte length and pinned SHA-256 hash for official CDN downloads before caching.
  if (!customUrl) {
    if (downloaded.byteLength !== DOCALIGNER_MODEL_BYTES) {
      throw new Error(
        `Incomplete model download: expected ${DOCALIGNER_MODEL_BYTES} bytes, got ${downloaded.byteLength}`,
      )
    }
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      opts?.onProgress?.({ stage: 'verifying' })
      const actualHash = await sha256Hex(downloaded)
      if (actualHash !== DOCALIGNER_MODEL_SHA256) {
        throw new Error(`Model integrity mismatch: expected ${DOCALIGNER_MODEL_SHA256.slice(0, 12)}, got ${actualHash.slice(0, 12)}`)
      }
    }
  }

  await writeModelToCache(downloaded)
  opts?.onProgress?.({ stage: 'initializing' })
  cachedSession = await createSessionFromBytes(downloaded)
  cachedSource = 'cdn'
  return { session: cachedSession, source: 'cdn' }
}

/**
 * Detect 4 document corners using DocAligner LCNet100 entirely inside the browser.
 * Returns null if the model does not find 4 confident convex corners.
 */
export async function detectQuadWithAi(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  opts?: {
    onProgress?: (ev: AiProgressEvent) => void
    customUrl?: string
    threshold?: number
  },
): Promise<AiDetectResult | null> {
  const { session, source } = await ensureSession(opts)
  opts?.onProgress?.({ stage: 'inferring' })

  const ort = await loadOrt()
  const inputData = preprocessDocAlignerBgr(rgba, width, height, DOCALIGNER_INPUT_SIZE)
  const inputTensor = new ort.Tensor('float32', inputData, [
    1,
    3,
    DOCALIGNER_INPUT_SIZE,
    DOCALIGNER_INPUT_SIZE,
  ])

  const inputName = session.inputNames[0] ?? 'img'
  const outputName = session.outputNames[0] ?? 'heatmap'
  const results = await session.run({ [inputName]: inputTensor })
  const heatmap = results[outputName]
  if (!heatmap || heatmap.dims.length !== 4) return null

  const [, channels, hmH, hmW] = heatmap.dims
  const decoded = decodeDocAlignerHeatmap(
    heatmap.data as Float32Array,
    channels,
    hmH,
    hmW,
    width,
    height,
    opts?.threshold ?? 0.3,
  )
  if (!decoded) return null
  return { ...decoded, source }
}
