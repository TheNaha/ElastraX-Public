/**
 * @file src/tools/LookTool.ts
 * @description Look at the attached (or quoted) image with the vision model.
 *
 * The agent loop deliberately does not inline quoted/history images (they
 * would bloat every turn's context); this tool is the explicit opt-in: the
 * user asks, the image goes to the model once, and the description is the
 * tool result. Resolves the current message's attachment first, then the
 * quoted message's media.
 */
import { BaseTool, type ToolArgs, type ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { t, normalizeLocale } from '../utils/i18n';
import { logger } from '../utils/logger';
import { getModelRouter } from '../utils/ModelRouter';
import { assistantMessageText, clampTextEnd } from '../utils/textUtils';
import { getErrorMessage } from '../utils/errorUtils';
import { stat } from 'node:fs/promises';

import { loadMediaBytes, resolveTargetMedia } from '../utils/mediaResolve';
import { NoCandidateProvidersError } from '../ai/errors';
import type { AIChatMessage } from '../ai/client';

const log = logger.child({ module: 'LookTool' });
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_OUTPUT_TOKENS = 1_024;
const DEFAULT_PROMPT = 'Describe this image in detail: what is shown, any visible text (transcribe it exactly), and anything notable.';

type LookArgs = ToolArgs & {
  question?: string;
  attachment_id?: string;
};

export class LookTool extends BaseTool<LookArgs> {
  readonly name = 'look';
  readonly description = 'Describe the attached or quoted image (or video frame) using the vision model. Optionally answer a specific question about it.';
  readonly aliases = ['describe', 'see'];
  readonly category = 'utility';
  readonly permissions = 'user';
  override readonly triggerPatterns = [/\b(look at|describe|what('s| is) (in|this)|see this)\b/i];

  get definition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            question: {
              type: 'string',
              description: 'Optional question to answer about the image. Defaults to a general description.',
              greedy: true,
            },
            attachment_id: {
              type: 'string',
              description: 'Optional attachment identifier for multi-attachment messages',
            },
          },
          required: [],
        },
      },
    };
  }

  async execute(args: LookArgs, ctx: MessageContext, signal?: AbortSignal): Promise<string> {
    const lang = normalizeLocale(ctx.language);
    const attachmentId = typeof args.attachment_id === 'string' ? args.attachment_id : undefined;

    // Resolve the image before touching the router: the no-image and
    // oversized refusals must not depend on provider/model state.
    const { buffer, mimeType, tooLarge } = await resolveImage(ctx, attachmentId);
    if (tooLarge) return t(lang, 'look.failed', { msg: 'image too large' });
    if (!buffer || buffer.byteLength === 0) return t(lang, 'look.no_image');

    const router = getModelRouter();

    const question = clampTextEnd(String(args.question ?? '').trim(), 500) || DEFAULT_PROMPT;
    const messages: AIChatMessage[] = [{
      role: 'user',
      content: [
        { type: 'text', text: question },
        { type: 'image_url', image_url: { url: `data:${mimeType};base64,${buffer.toString('base64')}` } },
      ],
    }];

    try {
      // Hard-narrow to image-capable providers: without the filter, router
      // failover could serve a text-only provider, which strips the image to
      // placeholder text — the model would then describe that placeholder
      // instead of failing honestly.
      // The tool signal (turn abort / tool timeout) rides the router into the
      // fetch (pass 28 B-11) — a cancelled turn kills the vision request
      // instead of leaving it running to charge the circuit.
      const request = router.chatCompletion(messages, undefined, 0, MAX_OUTPUT_TOKENS, undefined, {
        providerFilter: provider => provider.supportsImage,
        signal,
      });
      const response = await request;
      const text = assistantMessageText(response);
      if (!text) return t(lang, 'look.failed', { msg: 'empty response' });
      log.debug({ bytes: buffer.byteLength, mimeType }, 'Look completed');
      return t(lang, 'look.result', { text });
    } catch (error) {
      if (error instanceof NoCandidateProvidersError) return t(lang, 'look.not_supported');
      log.warn({ err: error }, 'Look failed');
      return t(lang, 'look.failed', { msg: getErrorMessage(error) });
    }
  }
}

/**
 * Sniff an image mime from magic bytes. Telegram photos arrive with no
 * recorded mime at all (`mediaOf` returns none, the file download's
 * content-type is usually absent too, so the stored mime is
 * `application/octet-stream` whenever the `file-type` sniff in
 * `MediaStorage` misses) — positively refusing on a missing/unknown
 * carrier mime would break every Telegram photo. The bytes themselves
 * are the authority when the carrier says nothing useful: PNG/JPEG/GIF/
 * WebP/BMP signatures are unambiguous. Returns null for anything else
 * (including empty input), which the caller treats as "not an image".
 */
function sniffImageMime(bytes: Buffer): string | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6) {
    const head = bytes.subarray(0, 6).toString('latin1');
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12
    && bytes.subarray(0, 4).toString('latin1') === 'RIFF'
    && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  return null;
}

async function resolveImage(ctx: MessageContext, attachmentId?: string): Promise<{ buffer: Buffer | null; mimeType: string; tooLarge?: boolean }> {
  const media = await resolveTargetMedia(ctx, { attachmentId }).catch(() => null);
  if (!media || (!media.path && !media.buffer)) return { buffer: null, mimeType: 'image/jpeg' };
  // Refuse non-images and oversize files *before* buffering them: reading a
  // 500 MB attachment into memory just to reject it (or sending a PDF to the
  // vision model as an image data URI) are both worse than the refusal.
  // The carrier mime is trimmed once here and used for the data URI as
  // well: a padded `" image/png "` must refuse-or-work cleanly, never
  // produce `data: image/png ;base64,…`.
  const mimeType = (media.mime || '').trim().toLowerCase();
  const declaredNonImage = mimeType !== '' && mimeType !== 'application/octet-stream' && !mimeType.startsWith('image/');
  if (declaredNonImage) return { buffer: null, mimeType };
  if (media.buffer) {
    if (media.buffer.byteLength > MAX_IMAGE_BYTES) {
      return { buffer: null, mimeType: media.mime || 'image/jpeg', tooLarge: true };
    }
    // No usable carrier mime (empty or generic octet-stream): the bytes
    // decide. A PDF sniffed here refuses honestly as no-image instead
    // of being wrapped as `data:;base64,…` for the vision provider.
    if (!mimeType.startsWith('image/')) {
      const sniffed = sniffImageMime(media.buffer);
      if (!sniffed) return { buffer: null, mimeType };
      return { buffer: media.buffer, mimeType: sniffed };
    }
    return { buffer: media.buffer, mimeType };
  }
  const size = await stat(media.path!)
    .then(s => s.size)
    .catch(() => null);
  if (size !== null && size > MAX_IMAGE_BYTES) {
    return { buffer: null, mimeType: media.mime || 'image/jpeg', tooLarge: true };
  }
  const bytes = await loadMediaBytes(media).catch(() => null);
  // `stat` can fail transiently; the size gate then moves after the read
  // (the execute() check remains the final guard either way).
  if (bytes && bytes.byteLength > MAX_IMAGE_BYTES) {
    return { buffer: null, mimeType: media.mime || 'image/jpeg', tooLarge: true };
  }
  if (!mimeType.startsWith('image/')) {
    if (!bytes) return { buffer: null, mimeType };
    const sniffed = sniffImageMime(bytes);
    if (!sniffed) return { buffer: null, mimeType };
    return { buffer: bytes, mimeType: sniffed };
  }
  return { buffer: bytes, mimeType };
}
