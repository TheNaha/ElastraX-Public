import { BaseTool, type ToolArgs, ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { StickerUtils } from '../utils/StickerUtils';
import { logger } from '../utils/logger';
import { t } from '../utils/i18n';
import { getErrorMessage } from '../utils/errorUtils';
import { resolveTargetMedia, loadMediaBytes } from '../utils/mediaResolve';
import { clampTextEnd } from '../utils/textUtils';
import { APP_VERSION } from '../config/version';
import { stat } from 'node:fs/promises';

const log = logger.child({ module: 'MakeStickerTool' });

// A sticker is a 320×320 webp (video truncated to a few seconds), so a large
// source buys nothing: cap what gets buffered in memory. The downstream
// converter's 200 MiB hard limit only fires *after* the whole file is
// resident (and it writes that buffer to disk), so the stat gate must come
// before `loadMediaBytes` — the same pre-read shape `LookTool` uses.
const MAX_STICKER_SOURCE_BYTES = 32 * 1024 * 1024;

type StickerArgs = ToolArgs & {
  packname?: string;
  author?: string;
  attachment_id?: string;
};

type RawMediaMessage = {
  message?: {
    imageMessage?: { mimetype?: string };
    videoMessage?: { mimetype?: string };
    documentMessage?: { mimetype?: string };
  };
};

function getRawMimeType(targetMessage: MessageContext | NonNullable<MessageContext['quoted']>): string {
  const rawMessage = targetMessage.rawMessage as RawMediaMessage | undefined;
  return rawMessage?.message?.imageMessage?.mimetype
    || rawMessage?.message?.videoMessage?.mimetype
    || rawMessage?.message?.documentMessage?.mimetype
    || '';
}

export class MakeStickerTool extends BaseTool<StickerArgs> {
  readonly name = 'sticker';
  readonly description = 'Converts an image or short video into a WhatsApp sticker.';
  readonly aliases = ['s', 'makesticker', 'createsticker'];
  readonly category = 'media';
  readonly permissions = 'user';
  override readonly triggerPatterns = [/^image\//i, /^video\//i, /\b(sticker|stiker)\b/i];

  get definition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            // The EXIF payload is written into the webp container; keep it small.
            packname: { type: 'string', maxLength: 128, description: 'Optional name of the sticker pack' },
            author: { type: 'string', maxLength: 128, description: 'Optional author of the sticker' },
            attachment_id: { type: 'string', description: 'Optional attachment identifier for multi-attachment messages' },
          },
          required: [],
        },
      },
    };
  }

  async execute(args: StickerArgs, ctx: MessageContext, signal?: AbortSignal): Promise<string> {
    if (!ctx.hasMedia && !ctx.quoted?.hasMedia) {
      return t(ctx.language, 'sticker.no_media');
    }

    try {
      const targetMessage = ctx.hasMedia ? ctx : ctx.quoted!;
      log.debug({ chatId: ctx.chatId, mime: targetMessage.mimeType }, 'Sticker creation started');

      const canDownload = typeof ctx.downloadMedia === 'function';
      const media = await resolveTargetMedia(ctx, {
        useDownloader: canDownload,
        beforeDownload: () => ctx.react?.('\u23F3').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed')),
        attachmentId: typeof args.attachment_id === 'string' ? args.attachment_id : undefined,
      });
      if (!media) {
        return t(ctx.language, canDownload ? 'sticker.download_failed' : 'sticker.download_not_supported');
      }
      let mime = media.mime;
      if (!mime) {
        mime = getRawMimeType(targetMessage);
      }
      if (media.buffer) {
        if (media.buffer.byteLength > MAX_STICKER_SOURCE_BYTES) {
          return t(ctx.language, 'sticker.too_large');
        }
      } else if (media.path) {
        const size = await stat(media.path).then(s => s.size).catch(() => null);
        if (size !== null && size > MAX_STICKER_SOURCE_BYTES) {
          return t(ctx.language, 'sticker.too_large');
        }
        if (size === null) {
          // Stat failed transiently: refuse rather than buffer an unbounded
          // file just to reject it after allocation.
          return t(ctx.language, 'sticker.download_failed');
        }
      }
      const buffer = await loadMediaBytes(media);
      if (buffer.byteLength > MAX_STICKER_SOURCE_BYTES) {
        return t(ctx.language, 'sticker.too_large');
      }

      let webpBuffer: Buffer;
      if (mime.includes('image')) {
        webpBuffer = await StickerUtils.imageToWebp(buffer, { signal });
      } else if (mime.includes('video')) {
        webpBuffer = await StickerUtils.videoToWebp(buffer, { signal });
      } else {
        try {
          webpBuffer = await StickerUtils.imageToWebp(buffer, { signal });
        } catch {
          return t(ctx.language, 'sticker.unsupported_type', { mime });
        }
      }

      // Clamped as well as schema-bounded: a provider that ignores the schema's
      // maxLength still cannot inflate the webp EXIF payload.
      const packname = clampTextEnd(String(args.packname || 'Generated by'), 128);
      const author = clampTextEnd(String(args.author || `ElastraX v${APP_VERSION}`), 128);
      const stickerBuffer = await StickerUtils.writeExif(webpBuffer, { packname, author });
      log.debug({ chatId: ctx.chatId, stickerSize: stickerBuffer.length }, 'Sticker WebP created');

      if (typeof ctx.sendSticker === 'function') {
        await ctx.sendSticker(stickerBuffer);
      } else {
        // Returning success here told the model the sticker went out when the
        // platform cannot send one at all.
        return t(ctx.language, 'sticker.send_not_supported');
      }

      return t(ctx.language, 'sticker.success');
    } catch (error: unknown) {
      log.error({ err: error, chatId: ctx.chatId }, 'Sticker creation failed');
      return t(ctx.language, 'sticker.error', { msg: getErrorMessage(error) });
    }
  }
}



