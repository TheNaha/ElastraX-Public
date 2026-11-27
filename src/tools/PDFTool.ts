import { BaseTool, type ToolArgs, ToolDefinition, type ToolCommandGrammar } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { FlowHandler, type FlowProcessor } from '../core/FlowHandler';
import { t } from '../utils/i18n';
import { logger } from '../utils/logger';
import { getErrorMessage } from '../utils/errorUtils';
import { readFile, stat } from 'fs/promises';
import { existsSync } from 'fs';
import { resolveTargetMedia } from '../utils/mediaResolve';
import { extractPdfText, PdfTextExtractionUnavailableError } from '../utils/pdfText';
import { clampTextEnd } from '../utils/textUtils';

const log = logger.child({ module: 'PDFTool' });

const ACTIONS = [
  'info', 'compress', 'merge', 'split', 'rotate',
  'remove_pages', 'add_page_numbers', 'add_watermark',
  'img_to_pdf', 'to_text', 'flatten', 'edit_metadata',
] as const;
type PDFAction = (typeof ACTIONS)[number];

const DONE_WORDS = ['done', 'selesai', 'finish', 'ok', 'beres', 'jadi'];
const MAX_COLLECT_FILES = 20;
const COLLECT_TTL = 300;
const MAX_PDF_BYTES = 100 * 1024 * 1024;
/** Per-image cap for `img_to_pdf`; a phone photo is a few MiB, so 32 is generous. */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
/** Total bytes embedded by one `img_to_pdf` run (20 images × 32 MiB is not ok). */
const MAX_IMAGES_TOTAL_BYTES = 128 * 1024 * 1024;

export function validatePdfPageRange(total: number, startValue: unknown, endValue: unknown): { start: number; end: number } | null {
  if (!Number.isInteger(total) || total < 1) return null;
  const start = Number(startValue);
  const end = Number(endValue);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > total) return null;
  return { start, end };
}



export function parsePdfPageList(value: unknown, total: number): number[] | null {
  if (typeof value !== 'string' || value.trim() === '' || !Number.isInteger(total) || total < 1) return null;
  const parts = value.split(',').map((entry) => Number(entry.trim()));
  if (parts.length === 0 || parts.some((page) => !Number.isInteger(page) || page < 1 || page > total)) return null;
  return [...new Set(parts)].sort((a, b) => a - b);
}

function hasPdfSignature(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && new TextDecoder().decode(bytes.slice(0, 5)) === '%PDF-';
}

/**
 * Reduce `text` to the characters `font` can encode.
 *
 * `pdf-lib`'s standard fonts are WinAnsi-only and `drawText` throws for anything
 * outside their character set (emoji, CJK, …). Line breaks in a watermark would
 * also be meaningless, so they become spaces; the result is collapsed and
 * trimmed so a partially-encodable label still reads cleanly.
 */
function encodableText(font: { getCharacterSet(): number[] }, text: string): string {
  const charset = new Set(font.getCharacterSet());
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code === undefined) continue;
    if (char === '\n' || char === '\r' || char === '\t') {
      out += ' ';
      continue;
    }
    if (charset.has(code)) out += char;
  }
  return out.replace(/\s+/g, ' ').trim();
}

type PDFArgs = ToolArgs & {
  action?: PDFAction | string;
  start_page?: number;
  end_page?: number;
  pages?: string;
  degrees?: number;
  watermark_text?: string;
  title?: string;
  author?: string;
  subject?: string;
};

export class PDFTool extends BaseTool<PDFArgs> {
  readonly name = 'pdf_tool';
  readonly description =
    'PDF toolkit: info, compress, merge, split, rotate, remove pages, page numbers, watermark, image-to-PDF, extract text, flatten forms, edit metadata.';
  readonly aliases = ['pdf'];
  override readonly triggerPatterns = [/application\/pdf/i, /\b(pdf|merge|gabung|gambar ke pdf)\b/i];
  readonly category = 'utility';
  readonly permissions = 'user';
  override readonly mutability = 'local-write' as const;
  override readonly cost = 2;
  override readonly commandGrammar: ToolCommandGrammar = {
    discriminator: 'action',
    variants: [
      { value: 'info', arguments: [] },
      { value: 'compress', arguments: [] },
      { value: 'merge', arguments: [] },
      { value: 'split', arguments: [{ name: 'start_page', kind: 'integer', required: true }, { name: 'end_page', kind: 'integer', required: true }] },
      { value: 'rotate', arguments: [{ name: 'degrees', kind: 'integer', required: true }] },
      { value: 'remove_pages', arguments: [{ name: 'pages', kind: 'string', required: true }] },
      { value: 'add_page_numbers', arguments: [] },
      { value: 'add_watermark', arguments: [{ name: 'watermark_text', kind: 'string', required: true }] },
      { value: 'img_to_pdf', arguments: [] },
      { value: 'to_text', arguments: [] },
      { value: 'flatten', arguments: [] },
      { value: 'edit_metadata', arguments: [{ name: 'author', kind: 'string' }, { name: 'title', kind: 'string' }, { name: 'subject', kind: 'string' }] },
    ],
  };

  get definition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: [...ACTIONS],
              description:
                'Operation: info | compress | merge (quote one PDF, attach another) | split (start_page, end_page) | rotate (degrees) | remove_pages (pages) | add_page_numbers | add_watermark (watermark_text) | img_to_pdf (attach image) | to_text | flatten | edit_metadata (author, title, subject)',
            },
            start_page: { type: 'integer', minimum: 1, description: 'split: first page (1-based inclusive)' },
            end_page: { type: 'integer', minimum: 1, description: 'split: last page (1-based inclusive)' },
            pages: {
              type: 'string',
              description: 'remove_pages: comma-separated 1-based page numbers, e.g. "1,3,5"',
            },
            degrees: { type: 'integer', enum: [90, 180, 270], description: 'rotate: clockwise degrees (90, 180, or 270)' },
            watermark_text: {
              type: 'string',
              // Bounded: the text is laid out once per page of a <=100 MiB PDF, so
              // an unbounded string multiplies the work by the page count.
              maxLength: 200,
              description: 'add_watermark: diagonal text overlay (max 200 characters)',
            },
            title: { type: 'string', maxLength: 256, description: 'edit_metadata: document title' },
            author: { type: 'string', maxLength: 256, description: 'edit_metadata: document author' },
            subject: { type: 'string', maxLength: 256, description: 'edit_metadata: document subject' },
          },
          required: ['action'],
        },
      },
    };
  }

  private async sendPdf(
    ctx: MessageContext,
    bytes: Uint8Array,
    filename: string,
  ): Promise<void> {
    if (!ctx.sendMedia) {
      throw new Error('PDFTool: sendMedia is not supported by the current provider');
    }
    await ctx.sendMedia(Buffer.from(bytes), {
      mimetype: 'application/pdf',
      filename,
    });
  }

  async execute(args: PDFArgs, ctx: MessageContext): Promise<string> {
    const lang = ctx.language ?? 'en';
    const action = String(args.action || 'info') as PDFAction;

    // Actions with special media requirements handle their own media. They must
    // still run inside the guarded block: `img_to_pdf`/`merge` resolve media and
    // persist flow state, and a failure there used to throw out of `execute`
    // instead of returning a localized error like every other action.
    try {
      if (action === 'img_to_pdf') return await this.imgToPdf(ctx, lang);
      if (action === 'merge') return await this.mergePdfs(ctx, lang);
    } catch (error: unknown) {
      log.error({ err: error, action, chatId: ctx.chatId }, 'PDF action failed');
      return t(lang, 'pdf.error', { msg: getErrorMessage(error) });
    }

    let media: Awaited<ReturnType<typeof resolveTargetMedia>>;
    try {
      // `resolveTargetMedia` awaits `ctx.mediaReady`, which rejects when the
      // provider download failed. Outside the guard that rejection escaped
      // `execute` instead of becoming a localized error like every other action.
      media = await resolveTargetMedia(ctx);
    } catch (error: unknown) {
      log.error({ err: error, action, chatId: ctx.chatId }, 'PDF media resolution failed');
      return t(lang, 'pdf.error', { msg: getErrorMessage(error) });
    }
    if (!media?.path) return t(lang, 'pdf.no_file');
    if (!isPdf(media.mime, media.path)) return t(lang, 'pdf.not_pdf');

    try {
      const { PDFDocument, StandardFonts, degrees: degreesOf, rgb } = await import('pdf-lib');

      // Check the size before buffering: provider media is allowed up to 200 MB,
      // so reading first meant the whole file was already resident when the guard
      // ran. The guard must bound what the process allocates, not only what
      // pdf-lib parses.
      const statInfo = await stat(media.path).catch(() => null);
      if (statInfo && statInfo.size > MAX_PDF_BYTES) {
        return t(lang, 'pdf.error', { msg: t(lang, 'pdf.too_large') });
      }
      const pdfBytes = await readFile(media.path);
      if (pdfBytes.byteLength > MAX_PDF_BYTES) {
        return t(lang, 'pdf.error', { msg: t(lang, 'pdf.too_large') });
      }
      if (!hasPdfSignature(pdfBytes)) return t(lang, 'pdf.not_pdf');
      const sizeKb = Math.round(pdfBytes.length / 1024);

      log.debug({ action, sizeKb, chatId: ctx.chatId }, 'PDF loaded');

      switch (action) {
        case 'info': {
          const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          return t(lang, 'pdf.info', {
            pages: String(doc.getPageCount()),
            size: String(sizeKb),
          });
        }

        case 'compress': {
          if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
          await ctx.react?.('⏳');
          const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          const compressed = await doc.save({ useObjectStreams: true });
          if (compressed.length >= pdfBytes.length) {
            return t(lang, 'pdf.already_optimized');
          }
          const savedKb = Math.round(compressed.length / 1024);
          const pct = Math.round((1 - compressed.length / pdfBytes.length) * 100);
          await this.sendPdf(ctx, compressed, 'compressed.pdf');
          return t(lang, 'pdf.compress_done', {
            from: String(sizeKb),
            to: String(savedKb),
            pct: String(pct),
          });
        }

        case 'split': {
          if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
          const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          const total = doc.getPageCount();
          const range = validatePdfPageRange(total, args.start_page, args.end_page);
          if (!range) return t(lang, 'pdf.invalid_pages');
          const { start, end } = range;
          await ctx.react?.('⏳');
          const newDoc = await PDFDocument.create();
          const indices = Array.from({ length: end - start + 1 }, (_, i) => start - 1 + i);
          const pages = await newDoc.copyPages(doc, indices);
          for (const p of pages) newDoc.addPage(p);
          const splitBytes = await newDoc.save();
          await this.sendPdf(ctx, splitBytes, `pages_${start}-${end}.pdf`);
          return t(lang, 'pdf.split_done', {
            start: String(start),
            end: String(end),
            pages: String(indices.length),
          });
        }

        case 'rotate': {
          if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
          const deg = Number(args.degrees);
          if (![90, 180, 270].includes(deg)) return t(lang, 'pdf.invalid_degrees');
          await ctx.react?.('⏳');
          const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          for (const page of doc.getPages()) {
            page.setRotation(degreesOf(page.getRotation().angle + deg));
          }
          const rotated = await doc.save();
          await this.sendPdf(ctx, rotated, `rotated_${deg}.pdf`);
          return t(lang, 'pdf.rotate_done', { degrees: String(deg) });
        }

        case 'remove_pages': {
          if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
          const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          const total = doc.getPageCount();
          const toRemove = parsePdfPageList(args.pages, total);
          if (!toRemove) return t(lang, 'pdf.invalid_pages');
          if (toRemove.length >= total) return t(lang, 'pdf.cannot_remove_all');
          await ctx.react?.('⏳');
          const sorted = [...toRemove].sort((a, b) => b - a);
          for (const pageNum of sorted) doc.removePage(pageNum - 1);
          const result = await doc.save();
          await this.sendPdf(ctx, result, 'pages_removed.pdf');
          return t(lang, 'pdf.remove_done', {
            removed: String(sorted.length),
            remaining: String(doc.getPageCount()),
          });
        }

        case 'add_page_numbers': {
          if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
          await ctx.react?.('⏳');
          const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          const font = await doc.embedFont(StandardFonts.Helvetica);
          const pages = doc.getPages();
          for (let i = 0; i < pages.length; i++) {
            const page = pages[i];
            const { width } = page.getSize();
            const text = String(i + 1);
            const tw = font.widthOfTextAtSize(text, 12);
            page.drawText(text, {
              x: (width - tw) / 2,
              y: 20,
              size: 12,
              font,
              color: rgb(0, 0, 0),
            });
          }
          const numbered = await doc.save();
          await this.sendPdf(ctx, numbered, 'numbered.pdf');
          return t(lang, 'pdf.page_numbers_done', { pages: String(pages.length) });
        }

        case 'add_watermark': {
          if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
          // Clamped as well as schema-bounded: a provider that ignores schema
          // hints still cannot hand over an unbounded string.
          const requested = String(args.watermark_text || 'WATERMARK').slice(0, 200);
          await ctx.react?.('⏳');
          const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          const font = await doc.embedFont(StandardFonts.HelveticaBold);
          // The standard fonts are WinAnsi-encoded, and `drawText` throws for a
          // character they cannot encode (an emoji, CJK, …), which surfaced as a
          // raw "WinAnsi cannot encode" error instead of a watermark or a
          // localized refusal.
          const wmText = encodableText(font, requested);
          if (!wmText) return t(lang, 'pdf.watermark_unencodable');
          for (const page of doc.getPages()) {
            const { width, height } = page.getSize();
            const fontSize = Math.min(width, height) / 8;
            const tw = font.widthOfTextAtSize(wmText, fontSize);
            const rad = (45 * Math.PI) / 180;
            page.drawText(wmText, {
              x: (width - tw * Math.cos(rad)) / 2,
              y: (height - tw * Math.sin(rad)) / 2,
              size: fontSize,
              font,
              color: rgb(0.75, 0.75, 0.75),
              opacity: 0.3,
              rotate: degreesOf(45),
            });
          }
          const watermarked = await doc.save();
          await this.sendPdf(ctx, watermarked, 'watermarked.pdf');
          return t(lang, 'pdf.watermark_done');
        }

        case 'to_text': {
          await ctx.react?.('⏳');
          try {
            const text = await extractPdfText(pdfBytes);
            if (!text) return t(lang, 'pdf.no_text');
            return text.length > 4000 ? clampTextEnd(text, 4000) + t(lang, 'pdf.truncated') : text;
          } catch (error: unknown) {
            if (error instanceof PdfTextExtractionUnavailableError) {
              return `${t(lang, 'pdf.parse_not_installed')}${t(lang, 'pdf.parse_install_hint')}`;
            }
            throw error;
          }
        }

        case 'flatten': {
          if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
          await ctx.react?.('⏳');
          const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          const form = doc.getForm();
          const fields = form.getFields();
          if (fields.length === 0) return t(lang, 'pdf.no_forms');
          form.flatten();
          const flattened = await doc.save();
          await this.sendPdf(ctx, flattened, 'flattened.pdf');
          return t(lang, 'pdf.flatten_done');
        }

        case 'edit_metadata': {
          if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
          if (!args.title && !args.author && !args.subject) {
            return t(lang, 'pdf.metadata_missing');
          }
          const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          if (args.title) doc.setTitle(args.title);
          if (args.author) doc.setAuthor(args.author);
          if (args.subject) doc.setSubject(args.subject);
          const updated = await doc.save();
          await this.sendPdf(ctx, updated, 'metadata_updated.pdf');
          return t(lang, 'pdf.metadata_done');
        }

        default:
          return t(lang, 'pdf.error', { msg: t(lang, 'pdf.unknown_action', { action }) });
      }
    } catch (error: unknown) {
      log.error({ err: error, action, chatId: ctx.chatId }, 'PDF operation failed');
      return t(lang, 'pdf.error', { msg: getErrorMessage(error).slice(0, 200) });
    }
  }

  /** Merge PDFs: instant if two attached, otherwise start collection flow. */
  private async mergePdfs(ctx: MessageContext, lang: string): Promise<string> {
    if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
    await ctx.mediaReady;

    // Only the *current* message's attachment is downloaded by `mediaReady`;
    // every provider skips the quoted one while the current message has media
    // (`whatsapp.ts` picks `currentSource || (!hasMedia ? quotedSource : null)`,
    // Telegram does the same, Discord downloads only `defaultDescriptor`). The
    // documented "quote one PDF, attach another" fast path therefore never had
    // its `ctx.quoted.mediaPath`, and the quoted PDF was silently dropped into
    // the collection flow. Selecting the quoted descriptor forces its download
    // and reflects the path onto `ctx.quoted`. Capture the current path first:
    // selecting the quoted attachment swaps the context's selected path too.
    const attachedPath = ctx.mediaPath;
    if (!ctx.quoted?.mediaPath && ctx.quoted?.hasMedia && ctx.selectMediaAttachment) {
      const quotedDescriptor = ctx.mediaAttachments?.find(descriptor => descriptor.origin === 'quoted');
      if (quotedDescriptor) {
        await ctx.selectMediaAttachment(quotedDescriptor.id).catch((error: unknown) => {
          // A size-capped or failed quoted download degrades to the collection
          // flow below instead of failing the whole action.
          log.debug({ err: error, chatId: ctx.chatId }, 'Quoted PDF could not be downloaded for merge');
        });
      }
    }

    const file1 = ctx.quoted?.mediaPath;
    const file2 = attachedPath;
    const hasTwoFiles = file1 && file2 && existsSync(file1) && existsSync(file2);

    // Fast path: quote one PDF + attach another → instant merge
    if (hasTwoFiles) {
      return this.doMerge(ctx, lang, [file1, file2]);
    }

    // Collect the first file if one is attached
    const files: string[] = [];
    const singleFile = file2 ?? file1;
    if (singleFile && existsSync(singleFile)) files.push(singleFile);

    // Start collection flow
    await FlowHandler.setSession(
      ctx.senderId,
      'pdf_merge_collect',
      { flow: 'pdf_merge_collect', step: 'collecting', roomId: ctx.chatId, data: { files, chatId: ctx.chatId } },
      ctx.platform,
      COLLECT_TTL,
      ctx.chatId,
    );

    const countMsg = files.length === 1
      ? t(lang, 'pdf.merge_collect_started_one')
      : t(lang, 'pdf.merge_collect_started');
    return countMsg;
  }

  /** Execute the actual merge from an array of file paths. */
  private async doMerge(ctx: MessageContext, lang: string, filePaths: string[]): Promise<string> {
    try {
      const { PDFDocument } = await import('pdf-lib');
      await ctx.react?.('⏳');
      const merged = await PDFDocument.create();
      if (filePaths.length > MAX_COLLECT_FILES) return t(lang, 'pdf.error', { msg: t(lang, 'pdf.too_many_files') });
      for (const fp of filePaths) {
        const info = await stat(fp).catch(() => null);
        if (info && info.size > MAX_PDF_BYTES) throw new Error(t(lang, 'pdf.merge_invalid'));
        const bytes = await readFile(fp);
        if (bytes.byteLength > MAX_PDF_BYTES || !hasPdfSignature(bytes)) throw new Error(t(lang, 'pdf.merge_invalid'));
        const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
        if (src.getPageCount() < 1) throw new Error(t(lang, 'pdf.merge_no_pages'));
        const pages = await merged.copyPages(src, src.getPageIndices());
        for (const p of pages) merged.addPage(p);
      }
      if (merged.getPageCount() < 1) throw new Error(t(lang, 'pdf.merge_empty'));
      const mergedBytes = await merged.save();
      await this.sendPdf(ctx, mergedBytes, 'merged.pdf');
      return t(lang, 'pdf.merge_done', { pages: String(merged.getPageCount()) });
    } catch (error: unknown) {
      log.error({ err: error, chatId: ctx.chatId }, 'PDF merge failed');
      return t(lang, 'pdf.error', { msg: getErrorMessage(error).slice(0, 200) });
    }
  }

  /** Convert image(s) to PDF: instant for one image, collection flow for multiple. */
  private async imgToPdf(ctx: MessageContext, lang: string): Promise<string> {
    if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
    const media = await resolveTargetMedia(ctx);

    const isImageInput = !!media && media.path !== undefined && isImage(media.mime, media.path);

    if (isImageInput && media?.path) {
      // Single image → instant convert
      return this.doImgToPdf(ctx, lang, [media.path]);
    }

    // No image attached → start collection flow
    await FlowHandler.setSession(
      ctx.senderId,
      'pdf_img_collect',
      { flow: 'pdf_img_collect', step: 'collecting', roomId: ctx.chatId, data: { files: [], mimes: [], chatId: ctx.chatId } },
      ctx.platform,
      COLLECT_TTL,
      ctx.chatId,
    );
    return t(lang, 'pdf.img_collect_started');
  }

  /** Build a PDF from an array of image file paths. */
  private async doImgToPdf(
    ctx: MessageContext,
    lang: string,
    filePaths: string[],
    mimeTypes?: string[],
  ): Promise<string> {
    try {
      const { PDFDocument } = await import('pdf-lib');
      await ctx.react?.('⏳');
      const doc = await PDFDocument.create();
      let totalBytes = 0;
      for (let i = 0; i < filePaths.length; i++) {
        // Bound what the process allocates, like `execute` and `doMerge` do. The
        // collector can hold MAX_COLLECT_FILES paths, each up to the provider cap.
        const info = await stat(filePaths[i]).catch(() => null);
        if (!info || info.size > MAX_IMAGE_BYTES) {
          log.warn({ path: filePaths[i], size: info?.size }, 'pdf img_to_pdf rejected an oversized image');
          return t(lang, 'pdf.error', { msg: t(lang, 'pdf.too_large') });
        }
        totalBytes += info.size;
        if (totalBytes > MAX_IMAGES_TOTAL_BYTES) {
          log.warn({ totalBytes, count: filePaths.length }, 'pdf img_to_pdf exceeded the total image budget');
          return t(lang, 'pdf.error', { msg: t(lang, 'pdf.too_large') });
        }
        const imgBytes = await readFile(filePaths[i]);
        const mime = mimeTypes?.[i] || '';
        const isPng = mime.includes('png') || filePaths[i].toLowerCase().endsWith('.png');
        const image = isPng ? await doc.embedPng(imgBytes) : await doc.embedJpg(imgBytes);
        const page = doc.addPage([image.width, image.height]);
        page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
      }
      const pdfBytes = await doc.save();
      await this.sendPdf(ctx, pdfBytes, 'images.pdf');
      return t(lang, 'pdf.img_to_pdf_done', { pages: String(filePaths.length) });
    } catch (error: unknown) {
      log.error({ err: error, chatId: ctx.chatId }, 'img_to_pdf failed');
      return t(lang, 'pdf.error', { msg: getErrorMessage(error).slice(0, 200) });
    }
  }
}

// ─── Flow processors for multi-file collection ─────────────────────────

/** Helper: check if the user typed a "done" trigger. */
function isDone(text: string): boolean {
  return DONE_WORDS.includes(text.trim().toLowerCase());
}

function isImage(mime: string, path: string): boolean {
  return /image\/(jpeg|jpg|png)/i.test(mime) || /\.(jpe?g|png)$/i.test(path);
}

function isPdf(mime: string, path: string): boolean {
  return mime.includes('pdf') || path.toLowerCase().endsWith('.pdf');
}

// ── Image collection flow ──────────────────────────────────────────────
export const pdfImgCollectFlowProcessor: FlowProcessor = async (ctx, flowData, flowId) => {
  const lang = ctx.language ?? 'en';
  const boundRoom = flowData.roomId ?? (typeof flowData.data.chatId === 'string' ? flowData.data.chatId : undefined);
  if (boundRoom && boundRoom !== ctx.chatId) {
    await FlowHandler.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
    await ctx.reply(t(lang, 'flow.stale_cleared'));
    return;
  }
  const files = (flowData.data.files ?? []) as string[];
  const mimes = (flowData.data.mimes ?? []) as string[];

  if (isDone(ctx.text) && files.length > 0) {
    await FlowHandler.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
    const tool = new PDFTool();
    const result = await tool['doImgToPdf'](ctx, lang, files, mimes);
    await ctx.reply(result);
    return;
  }

  if (isDone(ctx.text) && files.length === 0) {
    await ctx.reply(t(lang, 'pdf.img_collect_empty'));
    return;
  }

  const media = await resolveTargetMedia(ctx);
  if (!media?.path || !isImage(media.mime, media.path)) {
    await ctx.reply(t(lang, 'pdf.img_collect_hint', { count: String(files.length) }));
    return;
  }

  if (files.length >= MAX_COLLECT_FILES) {
    await ctx.reply(t(lang, 'pdf.collect_max', { max: String(MAX_COLLECT_FILES) }));
    return;
  }

  files.push(media.path);
  mimes.push(media.mime);
  await FlowHandler.setSession(
    ctx.senderId,
    flowId,
    { flow: 'pdf_img_collect', step: 'collecting', roomId: ctx.chatId, data: { ...flowData.data, files, mimes } },
    ctx.platform,
    COLLECT_TTL,
    ctx.chatId,
  );
  await ctx.react?.('📄');
  await ctx.reply(t(lang, 'pdf.img_collect_added', { count: String(files.length) }));
};

// ── PDF merge collection flow ──────────────────────────────────────────
export const pdfMergeCollectFlowProcessor: FlowProcessor = async (ctx, flowData, flowId) => {
  const lang = ctx.language ?? 'en';
  const boundRoom = flowData.roomId ?? (typeof flowData.data.chatId === 'string' ? flowData.data.chatId : undefined);
  if (boundRoom && boundRoom !== ctx.chatId) {
    await FlowHandler.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
    await ctx.reply(t(lang, 'flow.stale_cleared'));
    return;
  }
  const files = (flowData.data.files ?? []) as string[];

  if (isDone(ctx.text) && files.length >= 2) {
    await FlowHandler.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
    const tool = new PDFTool();
    const result = await tool['doMerge'](ctx, lang, files);
    await ctx.reply(result);
    return;
  }

  if (isDone(ctx.text)) {
    await ctx.reply(t(lang, 'pdf.merge_collect_need_more', { count: String(files.length) }));
    return;
  }

  const media = await resolveTargetMedia(ctx);
  if (!media?.path || !isPdf(media.mime, media.path)) {
    await ctx.reply(t(lang, 'pdf.merge_collect_hint', { count: String(files.length) }));
    return;
  }

  if (files.length >= MAX_COLLECT_FILES) {
    await ctx.reply(t(lang, 'pdf.collect_max', { max: String(MAX_COLLECT_FILES) }));
    return;
  }

  files.push(media.path);
  await FlowHandler.setSession(
    ctx.senderId,
    flowId,
    { flow: 'pdf_merge_collect', step: 'collecting', roomId: ctx.chatId, data: { ...flowData.data, files } },
    ctx.platform,
    COLLECT_TTL,
    ctx.chatId,
  );
  await ctx.react?.('📄');
  await ctx.reply(t(lang, 'pdf.merge_collect_added', { count: String(files.length) }));
};

