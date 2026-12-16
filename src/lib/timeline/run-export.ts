import { getFFmpeg, fetchFile, inferMime } from '@/lib/ffmpeg'
import type { AudioExportFormat } from '@/lib/media-ops'
import { buildTimelineExport } from './export-graph'
import type { Project } from './model'

export type ExportInput = { sourceId: string; file: File; hasAudio: boolean; hasVideo: boolean }

/**
 * Browser export: composite the whole timeline into MP4 (or an audio file when
 * audio-only) via ffmpeg.wasm. Uses the same pure builder validated against
 * system ffmpeg in tests. Only the sources actually referenced by a clip are
 * written to the virtual FS.
 */
export async function runTimelineExport(
  project: Project,
  inputs: ExportInput[],
  opts: {
    crf?: number
    preset?: string
    audioOnly?: boolean
    audioFormat?: AudioExportFormat
    audioBitrateK?: number
    rangeStart?: number
    rangeEnd?: number
    onProgress?: (r: number) => void
    onLog?: (line: { type: string; message: string }) => void
  } = {},
): Promise<{ blob: Blob; filename: string; mime: string }> {
  const used = new Set<string>()
  for (const tr of project.tracks) for (const c of tr.clips) used.add(c.sourceId)
  const inputFiles = inputs
    .filter((i) => used.has(i.sourceId))
    .map((i, idx) => ({ ...i, name: `in${idx}.${extOf(i.file.name)}` }))

  if (inputFiles.length === 0) throw new Error('emptyTimeline')

  const hasVideoClip =
    !opts.audioOnly &&
    project.tracks.some(
      (t) =>
        t.kind === 'video' &&
        !t.hidden &&
        t.clips.some((c) => {
          const src = inputFiles.find((f) => f.sourceId === c.sourceId)
          return src && src.hasVideo
        }),
    )

  const audioFormat = opts.audioFormat ?? 'm4a'
  const output = hasVideoClip ? 'timeline.mp4' : `timeline.${audioFormat}`
  const mime = inferMime(output)

  const { args } = buildTimelineExport(
    project,
    inputFiles.map((f) => ({ sourceId: f.sourceId, name: f.name, hasAudio: f.hasAudio, hasVideo: f.hasVideo })),
    {
      output,
      crf: opts.crf,
      preset: opts.preset,
      audioOnly: opts.audioOnly,
      audioFormat,
      audioBitrateK: opts.audioBitrateK,
      rangeStart: opts.rangeStart,
      rangeEnd: opts.rangeEnd,
    },
  )

  const ff = await getFFmpeg()
  const handleProgress = ({ progress }: { progress: number }) =>
    opts.onProgress?.(Math.max(0, Math.min(1, progress)))
  if (opts.onProgress) ff.on('progress', handleProgress)
  const handleLog = (line: { type: string; message: string }) => opts.onLog?.(line)
  if (opts.onLog) ff.on('log', handleLog)
  try {
    for (const f of inputFiles) await ff.writeFile(f.name, await fetchFile(f.file))
    const code = await ff.exec(args)
    if (code !== 0) throw new Error(`ffmpeg exited ${code}`)
    const data = await ff.readFile(output)
    if (typeof data === 'string') throw new Error('unexpected string output')
    return { blob: new Blob([new Uint8Array(data)], { type: mime }), filename: output, mime }
  } finally {
    if (opts.onProgress) ff.off('progress', handleProgress)
    if (opts.onLog) ff.off('log', handleLog)
    for (const f of inputFiles) {
      try {
        await ff.deleteFile(f.name)
      } catch {
        /* ignore */
      }
    }
    try {
      await ff.deleteFile(output)
    } catch {
      /* ignore */
    }
  }
}

function extOf(name: string): string {
  return name.split('.').pop()?.toLowerCase() ?? 'bin'
}
