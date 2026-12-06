import type {
  MediaAttachment,
  MediaParser,
  ParsedMedia,
  Scope,
} from '../../../packages/contracts/src/index.js';
import { unicodePrefix } from '../../../packages/contracts/src/json.js';
import type { State } from '../../../packages/core/src/state.js';
import type { AIRuntime } from '../../../packages/ai-runtime/src/index.js';
import { assertPublicUrl } from '../../tools/src/index.js';

const IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

function detectImageMime(bytes: Buffer): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
  )
    return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8)
    return 'image/jpeg';
  if (
    bytes.length >= 6 &&
    (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      bytes.subarray(0, 6).toString('ascii') === 'GIF89a')
  )
    return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';
  return undefined;
}

async function readBoundedBytes(response: Response, maxBytes: number) {
  if (!response.body) throw new Error('media_empty_response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('media_too_large');
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function createVisionMediaParser(
  state: State,
  ai: AIRuntime,
  options: {
    fetcher?: typeof fetch;
    validateUrl?: (url: string) => Promise<string>;
  } = {},
): MediaParser {
  const fetcher = options.fetcher ?? fetch;
  const validateUrl = options.validateUrl ?? assertPublicUrl;
  return {
    id: 'media-vision',
    pluginId: 'media-vision',
    supports(attachment: MediaAttachment) {
      if (
        !state.config.media.enabled ||
        state.config.disabledPlugins.includes('media-vision') ||
        !state.config.routes.vision
      )
        return false;
      const mime = attachment.type.split(';')[0]!.trim().toLowerCase();
      return IMAGE_MIMES.has(mime) || mime === 'image';
    },
    async parse(
      attachment: MediaAttachment,
      scope: Scope,
    ): Promise<ParsedMedia | null> {
      const safeUrl = await validateUrl(attachment.url);
      const response = await fetcher(safeUrl, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.any([scope.signal, AbortSignal.timeout(10000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`media_http_${response.status}`);
      }
      const bytes = await readBoundedBytes(
        response,
        state.config.media.maxBytes,
      );
      const mime = detectImageMime(bytes);
      if (!mime) throw new Error('media_invalid_image');
      const raw = await ai.describeImage(
        {
          mime,
          dataBase64: bytes.toString('base64'),
          prompt: '请客观简短描述图片内容与可见文字。',
        },
        { ...scope, pluginId: 'media-vision' },
      );
      const summary = unicodePrefix(
        raw.trim(),
        state.config.media.maxSummaryChars,
      );
      if (!summary) return null;
      return { type: mime, summary };
    },
  };
}
