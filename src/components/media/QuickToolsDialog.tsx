import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, Download, Upload, Play } from 'lucide-react'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { getFFmpeg, fetchFile, inferMime, run } from '@/lib/ffmpeg'
import {
  AUDIO_BITRATES,
  buildTrimArgs,
  buildCompressArgs,
  buildResizeArgs,
  buildMuteArgs,
  buildTransformArgs,
  buildThumbnailArgs,
  buildExtractAudioArgs,
  buildLoudnormArgs,
  buildConvertArgs,
  buildGifPalettePassArgs,
  buildGifRenderArgs,
  type AudioBitrateK,
  type AudioTrimFormat,
  type Transform,
} from '@/lib/media-ops'

/**
 * Quick single-file operations — the former "operation tabs", folded into a
 * dialog so the timeline editor stays the primary view. Operates on ONE file
 * end-to-end (pick → run → download); never touches the timeline project.
 * Reuses the unit-tested media-ops builders.
 */

type Op =
  | 'trim'
  | 'compress'
  | 'convert'
  | 'gif'
  | 'audio'
  | 'loudnorm'
  | 'resize'
  | 'mute'
  | 'rotate'
  | 'frame'

type QuickMode = 'video' | 'audio'

const VIDEO_OPS: Op[] = ['trim', 'compress', 'convert', 'gif', 'audio', 'loudnorm', 'resize', 'mute', 'rotate', 'frame']
const AUDIO_OPS: Op[] = ['trim', 'audio', 'loudnorm']

type AudioCodec = 'libmp3lame' | 'aac' | 'libopus' | 'flac' | 'pcm_s16le'
const AUDIO_EXT: Record<AudioCodec, string> = {
  libmp3lame: 'mp3',
  aac: 'm4a',
  libopus: 'ogg',
  flac: 'flac',
  pcm_s16le: 'wav',
}

const TRIM_AUDIO_CODEC: Record<Exclude<AudioTrimFormat, 'copy'>, { codec: 'libmp3lame' | 'aac' | 'libopus'; ext: string }> = {
  mp3: { codec: 'libmp3lame', ext: 'mp3' },
  m4a: { codec: 'aac', ext: 'm4a' },
  ogg: { codec: 'libopus', ext: 'ogg' },
}

type TrimMode = 'fast' | 'precise'

const stripExt = (name: string) => name.replace(/\.[^./]+$/, '')
const getExt = (name: string) => name.split('.').pop()?.toLowerCase() ?? 'bin'

// Video container extensions — used as a fallback when a file's MIME type is
// blank so precise (re-encode) trim only kicks in for video (audio stream-copy
// is already sample-accurate, so it never needs re-encoding).
const VIDEO_EXTS = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'ts', 'flv', 'wmv', 'mpg', 'mpeg', '3gp'])
const isVideoFile = (f: File) => f.type.startsWith('video/') || VIDEO_EXTS.has(getExt(f.name))

type Result = { url: string; filename: string; size: number } | null
type Status = { kind: 'idle' } | { kind: 'loading' } | { kind: 'running'; progress: number }

export function QuickToolsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const { t } = useTranslation()
  const [mode, setMode] = useState<QuickMode>('video')
  const [file, setFile] = useState<File | null>(null)
  const [op, setOp] = useState<Op>('trim')
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const [result, setResult] = useState<Result>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  // Option state.
  const [trimStart, setTrimStart] = useState(0)
  const [trimEnd, setTrimEnd] = useState(5)
  const [trimMode, setTrimMode] = useState<TrimMode>('fast')
  const [audioTrimFormat, setAudioTrimFormat] = useState<AudioTrimFormat>('copy')
  const [audioBitrateK, setAudioBitrateK] = useState<AudioBitrateK>(192)
  const [crf, setCrf] = useState(28)
  const [convertTarget, setConvertTarget] = useState<'mp4' | 'webm' | 'mov' | 'mkv'>('mp4')
  const [resizeWidth, setResizeWidth] = useState(1280)
  const [audioCodec, setAudioCodec] = useState<AudioCodec>('libmp3lame')
  const [transform, setTransform] = useState<Transform>('rotate90')
  const [thumbSec, setThumbSec] = useState(0)

  useEffect(() => {
    return () => {
      if (result) URL.revokeObjectURL(result.url)
    }
  }, [result])

  const clearResult = () => {
    setResult((r) => {
      if (r) URL.revokeObjectURL(r.url)
      return null
    })
  }

  const switchMode = (next: QuickMode) => {
    setMode(next)
    const allowed = next === 'audio' ? AUDIO_OPS : VIDEO_OPS
    if (!allowed.includes(op)) setOp('trim')
  }

  const ops = mode === 'audio' ? AUDIO_OPS : VIDEO_OPS
  const isAudioTrim = mode === 'audio' || (file !== null && !isVideoFile(file))
  const busy = status.kind !== 'idle'

  const runOp = async (fn: () => Promise<{ blob: Blob; filename: string }>) => {
    if (!file) {
      toast.error(t('media.quick.errPickFile'))
      return
    }
    if (busy) return
    clearResult()
    setStatus({ kind: 'loading' })
    try {
      await getFFmpeg()
      setStatus({ kind: 'running', progress: 0 })
      const { blob, filename } = await fn()
      setResult({ url: URL.createObjectURL(blob), filename, size: blob.size })
      toast.success(t('media.processingDone'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e), { duration: 8000 })
    } finally {
      setStatus({ kind: 'idle' })
    }
  }

  const onProgress = (r: number) => setStatus({ kind: 'running', progress: r })

  // Single-input/output op via the shared `run` helper.
  const single = (build: (io: { input: string; output: string }) => string[], outExt: string, suffix: string) =>
    runOp(async () => {
      const input = `input.${getExt(file!.name)}`
      const output = `out.${outExt}`
      const { blob } = await run({
        inputs: [{ name: input, data: file! }],
        command: build({ input, output }),
        outputName: output,
        outputMime: inferMime(output),
        onProgress,
      })
      return { blob, filename: `${stripExt(file!.name)}${suffix}.${outExt}` }
    })

  const handlers: Record<Op, () => void> = {
    trim: () => {
      if (!file) {
        toast.error(t('media.quick.errPickFile'))
        return
      }
      if (!(trimEnd > trimStart) || trimStart < 0) {
        toast.error(t('media.quick.errTrimRange'))
        return
      }
      if (isAudioTrim) {
        if (audioTrimFormat === 'copy') {
          single(
            ({ input, output }) => buildTrimArgs({ input, output, startSec: trimStart, endSec: trimEnd }),
            getExt(file.name),
            '_trim',
          )
        } else {
          const target = TRIM_AUDIO_CODEC[audioTrimFormat]
          single(
            ({ input, output }) =>
              buildTrimArgs({
                input,
                output,
                startSec: trimStart,
                endSec: trimEnd,
                audioCodec: target.codec,
                audioBitrateK,
              }),
            target.ext,
            '_trim',
          )
        }
        return
      }
      const reencode = trimMode === 'precise' && isVideoFile(file)
      const outExt = reencode ? 'mp4' : getExt(file.name)
      single(
        ({ input, output }) => buildTrimArgs({ input, output, startSec: trimStart, endSec: trimEnd, reencode }),
        outExt,
        '_trim',
      )
    },
    compress: () => single(({ input, output }) => buildCompressArgs({ input, output, crf, preset: 'medium' }), 'mp4', '_compressed'),
    convert: () => single(({ input, output }) => buildConvertArgs({ input, output, target: convertTarget }), convertTarget, ''),
    audio: () =>
      single(
        ({ input, output }) => buildExtractAudioArgs({ input, output, codec: audioCodec, bitrateK: audioBitrateK }),
        AUDIO_EXT[audioCodec],
        '',
      ),
    loudnorm: () => single(({ input, output }) => buildLoudnormArgs({ input, output }), 'm4a', '_normalized'),
    resize: () => single(({ input, output }) => buildResizeArgs({ input, output, width: resizeWidth }), 'mp4', `_${resizeWidth}w`),
    mute: () => single(({ input, output }) => buildMuteArgs({ input, output }), 'mp4', '_muted'),
    rotate: () => single(({ input, output }) => buildTransformArgs({ input, output, transform }), 'mp4', `_${transform}`),
    frame: () => single(({ input, output }) => buildThumbnailArgs({ input, output, atSec: thumbSec, width: 0 }), 'png', '_frame'),
    gif: () =>
      runOp(async () => {
        const ff = await getFFmpeg()
        const input = `input.${getExt(file!.name)}`
        const palette = 'palette.png'
        const output = 'out.gif'
        try {
          await ff.writeFile(input, await fetchFile(file!))
          if ((await ff.exec(buildGifPalettePassArgs({ input, palette, fps: 12, width: 480 }))) !== 0)
            throw new Error(t('media.errGif'))
          if ((await ff.exec(buildGifRenderArgs({ input, palette, output, fps: 12, width: 480 }))) !== 0)
            throw new Error(t('media.errGif'))
          const data = await ff.readFile(output)
          if (typeof data === 'string') throw new Error(t('media.errUnexpectedString'))
          return { blob: new Blob([new Uint8Array(data)], { type: 'image/gif' }), filename: `${stripExt(file!.name)}.gif` }
        } finally {
          for (const n of [input, palette, output]) {
            try {
              await ff.deleteFile(n)
            } catch {
              /* ignore */
            }
          }
        }
      }),
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <DialogTitle>{t('media.quick.title')}</DialogTitle>
            <Seg
              value={mode}
              onChange={switchMode}
              options={[
                ['video', t('media.quick.modeVideo')],
                ['audio', t('media.quick.modeAudio')],
              ]}
            />
          </div>
          <DialogDescription>{t('media.quick.description')}</DialogDescription>
        </DialogHeader>

        {/* File picker */}
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="flex items-center gap-2 rounded-md border border-dashed border-input px-3 py-2 text-sm text-muted-foreground hover:bg-accent/30"
        >
          <Upload className="h-4 w-4" />
          {file ? (
            <span className="font-mono text-foreground">{file.name}</span>
          ) : (
            t(mode === 'audio' ? 'media.quick.pickAudioFile' : 'media.quick.pickFile')
          )}
        </button>
        <input
          ref={inputRef}
          type="file"
          accept={mode === 'audio' ? 'audio/*' : 'video/*,audio/*'}
          hidden
          onChange={(e) => {
            if (e.target.files?.[0]) {
              const picked = e.target.files[0]
              setFile(picked)
              clearResult()
              if (!isVideoFile(picked) && mode === 'video') {
                switchMode('audio')
              }
            }
            e.target.value = ''
          }}
        />

        {/* Op selector */}
        <div className="flex flex-wrap gap-1.5">
          {ops.map((o) => (
            <button
              key={o}
              type="button"
              onClick={() => setOp(o)}
              className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
                op === o ? 'border-foreground/40 bg-accent text-accent-foreground' : 'border-input text-muted-foreground hover:text-foreground'
              }`}
            >
              {t(`media.quick.op.${o}`)}
            </button>
          ))}
        </div>

        {/* Per-op options */}
        <div className="min-h-[2.25rem] space-y-2 text-sm">
          {op === 'trim' && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
                <Row label={t('media.trimStart')}>
                  <Input
                    type="number"
                    min={0}
                    step={0.5}
                    value={trimStart}
                    onChange={(e) => setTrimStart(Math.max(0, Number(e.target.value)))}
                    className="h-8 w-24 font-mono text-sm"
                  />
                </Row>
                <Row label={t('media.trimEnd')}>
                  <Input
                    type="number"
                    min={0}
                    step={0.5}
                    value={trimEnd}
                    onChange={(e) => setTrimEnd(Math.max(0, Number(e.target.value)))}
                    className="h-8 w-24 font-mono text-sm"
                  />
                </Row>
              </div>
              {isAudioTrim ? (
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
                  <Row label={t('media.audioFormat')}>
                    <Seg
                      value={audioTrimFormat}
                      onChange={setAudioTrimFormat}
                      options={[
                        ['copy', t('media.quick.trimOriginal')],
                        ['mp3', 'MP3'],
                        ['m4a', 'AAC (.m4a)'],
                        ['ogg', 'OGG'],
                      ]}
                    />
                  </Row>
                  {audioTrimFormat !== 'copy' && (
                    <Row label={t('media.audioBitrate')}>
                      <Seg
                        value={String(audioBitrateK)}
                        onChange={(v) => setAudioBitrateK(Number(v) as AudioBitrateK)}
                        options={AUDIO_BITRATES.map((b) => [String(b), `${b}k`] as [string, string])}
                      />
                    </Row>
                  )}
                </div>
              ) : (
                file &&
                isVideoFile(file) && (
                  <Row label={t('media.trimMode')}>
                    <Seg
                      value={trimMode}
                      onChange={setTrimMode}
                      options={[
                        ['fast', t('media.quick.trimFast')],
                        ['precise', t('media.quick.trimPrecise')],
                      ]}
                    />
                  </Row>
                )
              )}
              <p className="text-xs text-muted-foreground">{t('media.quick.trimHint')}</p>
            </div>
          )}
          {op === 'compress' && (
            <Row label={t('media.crf')}>
              <input type="range" min={18} max={34} value={crf} onChange={(e) => setCrf(Number(e.target.value))} className="w-40 accent-primary" />
              <span className="w-6 font-mono text-xs">{crf}</span>
            </Row>
          )}
          {op === 'convert' && (
            <Row label={t('media.convertFormat')}>
              <Seg value={convertTarget} onChange={setConvertTarget} options={[['mp4', 'MP4'], ['webm', 'WebM'], ['mov', 'MOV'], ['mkv', 'MKV']]} />
            </Row>
          )}
          {op === 'resize' && (
            <Row label={t('media.width')}>
              <Seg value={String(resizeWidth)} onChange={(v) => setResizeWidth(Number(v))} options={[['640', '640'], ['1280', '1280'], ['1920', '1920']]} />
            </Row>
          )}
          {op === 'audio' && (
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <Row label={t('media.audioFormat')}>
                <Seg
                  value={audioCodec}
                  onChange={(v) => setAudioCodec(v as AudioCodec)}
                  options={[
                    ['libmp3lame', 'MP3'],
                    ['aac', 'AAC (.m4a)'],
                    ['libopus', 'OGG'],
                    ['flac', 'FLAC'],
                    ['pcm_s16le', 'WAV'],
                  ]}
                />
              </Row>
              {(audioCodec === 'libmp3lame' || audioCodec === 'aac' || audioCodec === 'libopus') && (
                <Row label={t('media.audioBitrate')}>
                  <Seg
                    value={String(audioBitrateK)}
                    onChange={(v) => setAudioBitrateK(Number(v) as AudioBitrateK)}
                    options={AUDIO_BITRATES.map((b) => [String(b), `${b}k`] as [string, string])}
                  />
                </Row>
              )}
            </div>
          )}
          {op === 'rotate' && (
            <Row label={t('media.transform')}>
              <Seg
                value={transform}
                onChange={(v) => setTransform(v as Transform)}
                options={[['rotate90', '⟳90°'], ['rotate180', '180°'], ['rotate270', '⟲90°'], ['flipH', t('media.flipH')], ['flipV', t('media.flipV')]]}
              />
            </Row>
          )}
          {op === 'frame' && (
            <Row label={t('media.atSecond')}>
              <Input type="number" min={0} step={0.5} value={thumbSec} onChange={(e) => setThumbSec(Math.max(0, Number(e.target.value)))} className="h-8 w-24 font-mono text-sm" />
            </Row>
          )}
          {op === 'gif' && <p className="text-xs text-muted-foreground">{t('media.gifDescription')}</p>}
          {op === 'mute' && <p className="text-xs text-muted-foreground">{t('media.quick.muteHint')}</p>}
          {op === 'loudnorm' && <p className="text-xs text-muted-foreground">{t('media.quick.loudnormHint')}</p>}
        </div>

        <div className="flex items-center gap-3">
          <Button onClick={handlers[op]} disabled={busy || !file}>
            {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Play className="mr-1 h-4 w-4" />}
            {t('media.quick.run')}
          </Button>
          {status.kind === 'running' && (
            <div className="h-1.5 w-40 overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-primary transition-all" style={{ width: `${status.progress * 100}%` }} />
            </div>
          )}
          {status.kind === 'loading' && <span className="text-xs text-muted-foreground">{t('media.loadingCore')}</span>}
        </div>

        {result && (
          <a
            href={result.url}
            download={result.filename}
            className="flex items-center gap-2 rounded-md border border-border bg-card/40 px-3 py-2 text-sm hover:bg-accent/30"
          >
            <Download className="h-4 w-4 text-primary" />
            <span className="font-mono">{result.filename}</span>
            <span className="ml-auto text-xs text-muted-foreground">{(result.size / 1024 / 1024).toFixed(2)} MB</span>
          </a>
        )}
      </DialogContent>
    </Dialog>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      {children}
    </div>
  )
}

function Seg<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: [T, string][] }) {
  return (
    <div className="flex flex-wrap rounded-md border border-input text-sm">
      {options.map(([v, label]) => (
        <button
          key={v}
          type="button"
          onClick={() => onChange(v)}
          className={`px-3 py-1 transition-colors ${value === v ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:text-foreground'}`}
        >
          {label}
        </button>
      ))}
    </div>
  )
}
