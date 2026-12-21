import { createBrowserRouter } from 'react-router'
import { Layout } from '@/app/Layout'

// Lazy-load each tool route so the initial bundle stays small. Each tool
// becomes its own chunk and only downloads when the user navigates to it.
export const router = createBrowserRouter([
  {
    path: '/',
    Component: Layout,
    children: [
      {
        index: true,
        lazy: async () => ({ Component: (await import('@/pages/Home')).HomePage }),
      },
      {
        path: 'json',
        lazy: async () => ({ Component: (await import('@/pages/Json')).JsonPage }),
      },
      {
        path: 'xml',
        lazy: async () => ({ Component: (await import('@/pages/Xml')).XmlPage }),
      },
      {
        path: 'yaml',
        lazy: async () => ({ Component: (await import('@/pages/Yaml')).YamlPage }),
      },
      {
        path: 'base64',
        lazy: async () => ({ Component: (await import('@/pages/Base64')).Base64Page }),
      },
      {
        path: 'url',
        lazy: async () => ({ Component: (await import('@/pages/Url')).UrlPage }),
      },
      {
        path: 'hex',
        lazy: async () => ({ Component: (await import('@/pages/Hex')).HexPage }),
      },
      {
        path: 'html-entity',
        lazy: async () => ({ Component: (await import('@/pages/HtmlEntity')).HtmlEntityPage }),
      },
      {
        path: 'jwt',
        lazy: async () => ({ Component: (await import('@/pages/Jwt')).JwtPage }),
      },
      {
        path: 'hash',
        lazy: async () => ({ Component: (await import('@/pages/Hash')).HashPage }),
      },
      {
        path: 'hmac',
        lazy: async () => ({ Component: (await import('@/pages/Hmac')).HmacPage }),
      },
      {
        path: 'timestamp',
        lazy: async () => ({ Component: (await import('@/pages/Timestamp')).TimestampPage }),
      },
      {
        path: 'cron',
        lazy: async () => ({ Component: (await import('@/pages/Cron')).CronPage }),
      },
      {
        path: 'dotenv',
        lazy: async () => ({ Component: (await import('@/pages/DotEnv')).DotEnvPage }),
      },
      {
        path: 'slugify',
        lazy: async () => ({ Component: (await import('@/pages/Slugify')).SlugifyPage }),
      },
      {
        path: 'http-status',
        lazy: async () => ({ Component: (await import('@/pages/HttpStatus')).HttpStatusPage }),
      },
      {
        path: 'escape',
        lazy: async () => ({ Component: (await import('@/pages/StringEscape')).StringEscapePage }),
      },
      {
        path: 'chmod',
        lazy: async () => ({ Component: (await import('@/pages/Chmod')).ChmodPage }),
      },
      {
        path: 'json-to-ts',
        lazy: async () => ({ Component: (await import('@/pages/JsonToTs')).JsonToTsPage }),
      },
      {
        path: 'text-stats',
        lazy: async () => ({ Component: (await import('@/pages/TextStats')).TextStatsPage }),
      },
      {
        path: 'unicode',
        lazy: async () => ({ Component: (await import('@/pages/UnicodeInspect')).UnicodeInspectPage }),
      },
      {
        path: 'markdown',
        lazy: async () => ({ Component: (await import('@/pages/Markdown')).MarkdownPage }),
      },
      {
        path: 'color',
        lazy: async () => ({ Component: (await import('@/pages/Color')).ColorPage }),
      },
      {
        path: 'number-base',
        lazy: async () => ({ Component: (await import('@/pages/NumberBase')).NumberBasePage }),
      },
      {
        path: 'csv-json',
        lazy: async () => ({ Component: (await import('@/pages/CsvJson')).CsvJsonPage }),
      },
      {
        path: 'uuid',
        lazy: async () => ({ Component: (await import('@/pages/Uuid')).UuidPage }),
      },
      {
        path: 'password',
        lazy: async () => ({ Component: (await import('@/pages/Password')).PasswordPage }),
      },
      {
        path: 'qr-code',
        lazy: async () => ({ Component: (await import('@/pages/QrCode')).QrCodePage }),
      },
      {
        path: 'lorem',
        lazy: async () => ({ Component: (await import('@/pages/Lorem')).LoremPage }),
      },
      {
        path: 'diff',
        lazy: async () => ({ Component: (await import('@/pages/Diff')).DiffPage }),
      },
      {
        path: 'case',
        lazy: async () => ({ Component: (await import('@/pages/CaseConvert')).CaseConvertPage }),
      },
      {
        path: 'sort-dedupe',
        lazy: async () => ({ Component: (await import('@/pages/SortDedupe')).SortDedupePage }),
      },
      {
        path: 'regex',
        lazy: async () => ({ Component: (await import('@/pages/Regex')).RegexPage }),
      },
      {
        path: 'translate',
        lazy: async () => ({ Component: (await import('@/pages/Translate')).TranslatePage }),
      },
      {
        path: 'ip-info',
        lazy: async () => ({ Component: (await import('@/pages/IpInfo')).IpInfoPage }),
      },
      {
        path: 'dns',
        lazy: async () => ({ Component: (await import('@/pages/Dns')).DnsPage }),
      },
      {
        path: 'cidr',
        lazy: async () => ({ Component: (await import('@/pages/Cidr')).CidrPage }),
      },
      {
        path: 'pdf',
        lazy: async () => ({ Component: (await import('@/pages/Pdf')).PdfPage }),
      },
      {
        path: 'images-to-pdf',
        lazy: async () => ({ Component: (await import('@/pages/ImagesToPdf')).ImagesToPdfPage }),
      },
      {
        path: 'doc-scanner',
        lazy: async () => ({ Component: (await import('@/pages/DocScanner')).DocScannerPage }),
      },
      {
        path: 'image-editor',
        lazy: async () => ({ Component: (await import('@/pages/ImageEditor')).ImageEditorPage }),
      },
      {
        path: 'image-compress',
        lazy: async () => ({ Component: (await import('@/pages/ImageCompress')).ImageCompressPage }),
      },
      {
        path: 'media',
        lazy: async () => ({ Component: (await import('@/pages/Media')).MediaPage }),
      },
    ],
  },
])
