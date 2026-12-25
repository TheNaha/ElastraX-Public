import { BaseTool, type ToolArgs, ToolDefinition, type ToolCommandGrammar } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { FlowHandler, type FlowProcessor } from '../core/FlowHandler';
import { t, normalizeLocale } from '../utils/i18n';
import { logger } from '../utils/logger';
import { getErrorMessage, safeErrorMessage } from '../utils/errorUtils';
import { readFile, stat, rm } from 'fs/promises';
import { existsSync as nodeExistsSync } from 'fs';
import { resolveTargetMedia } from '../utils/mediaResolve';
import { extractPdfText } from '../utils/pdfText';
import { clampTextEnd } from '../utils/textUtils';
import { GSConverter } from '../utils/GSConverter';
import sharp from 'sharp';
import { PDFParse } from 'pdf-parse';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { readOcrConfig, transcribeImage } from '../utils/ocr';
import { join } from 'path';
import { randomBytes } from 'node:crypto';
import { getTempRoot } from '../utils/mediaShared';
import { parseStrictInteger } from '../config/runtime';

const log = logger.child({ module: 'PDFTool' });

/**
 * Test seam for the direct `existsSync` checks in `mergePdfs`. Tests patch by
 * plain assignment and restore in `afterEach`; never `spyOn(fs, …)` — a
 * restored stub on the shared native module leaks into other files.
 */
export const pdfToolDeps = {
  existsSync: nodeExistsSync,
};
const existsSync = (path: string): boolean => pdfToolDeps.existsSync(path);

const ACTIONS = [
  'info', 'compress', 'merge', 'split', 'rotate',
  'remove_pages', 'add_page_numbers', 'add_watermark',
  'img_to_pdf', 'to_text', 'flatten', 'edit_metadata',
] as const;
type PDFAction = (typeof ACTIONS)[number];

/** Outcome of a PDF operation: `ok` gates whether a collect flow may clear. */
type PdfOperationOutcome = { ok: boolean; message: string };

const DONE_WORDS = ['done', 'selesai', 'finish', 'ok', 'beres', 'jadi'];
const MAX_COLLECT_FILES = 20;
const COLLECT_TTL = 300;
const MAX_PDF_BYTES = 100 * 1024 * 1024;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_IMAGES_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_MERGE_TOTAL_BYTES = 200 * 1024 * 1024;
/** Rasterise-mode page ceiling for `compress` (see the rasterise path). */
const PDF_RASTER_MAX_PAGES = 200;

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
  mode?: 'lossless' | 'raster' | 'gs' | 'gs_printer' | 'gs_ebook' | 'gs_screen' | 'gs_prepress';
  quality?: number;
  max_pages?: number;
};

export class PDFTool extends BaseTool<PDFArgs> {
  readonly name = 'pdf_tool';
  readonly description =
    'PDF toolkit: info, compress (lossless/raster/gs modes), merge, split, rotate, remove pages, page numbers, watermark, image-to-PDF, extract text (with OCR), flatten forms, edit metadata.';
  readonly aliases = ['pdf'];
  override readonly triggerPatterns = [/application\/pdf/i, /\b(pdf|merge|gabung|gambar ke pdf)\b/i];
  readonly category = 'utility';
  readonly permissions = 'user';
  override readonly mutability = 'local-write' as const;
  override readonly cost = 2;
  override readonly commandGrammar: ToolCommandGrammar = {
    discriminator: 'action',
    variants: [
      { value: 'info', arguments: [{ name: 'attachment_id', kind: 'string' }] },
      { value: 'compress', arguments: [{ name: 'mode', kind: 'string' }, { name: 'quality', kind: 'integer' }, { name: 'attachment_id', kind: 'string' }] },
      { value: 'merge', arguments: [{ name: 'attachment_id', kind: 'string' }] },
      { value: 'split', arguments: [{ name: 'start_page', kind: 'integer', required: true }, { name: 'end_page', kind: 'integer', required: true }, { name: 'attachment_id', kind: 'string' }] },
      { value: 'rotate', arguments: [{ name: 'degrees', kind: 'integer', required: true }, { name: 'attachment_id', kind: 'string' }] },
      { value: 'remove_pages', arguments: [{ name: 'pages', kind: 'string', required: true }, { name: 'attachment_id', kind: 'string' }] },
      { value: 'add_page_numbers', arguments: [{ name: 'attachment_id', kind: 'string' }] },
      { value: 'add_watermark', arguments: [{ name: 'watermark_text', kind: 'string', required: true }, { name: 'attachment_id', kind: 'string' }] },
      { value: 'img_to_pdf', arguments: [{ name: 'attachment_id', kind: 'string' }] },
      { value: 'to_text', arguments: [{ name: 'max_pages', kind: 'integer' }, { name: 'attachment_id', kind: 'string' }] },
      { value: 'flatten', arguments: [{ name: 'attachment_id', kind: 'string' }] },
      { value: 'edit_metadata', arguments: [{ name: 'author', kind: 'string' }, { name: 'title', kind: 'string' }, { name: 'subject', kind: 'string' }, { name: 'attachment_id', kind: 'string' }] },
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
                'Operation: info | compress (mode: lossless|raster|gs|gs_printer|gs_ebook|gs_screen|gs_prepress, quality: 30-95 for raster) | merge (quote one PDF, attach another) | split (start_page, end_page) | rotate (degrees) | remove_pages (pages) | add_page_numbers | add_watermark (watermark_text) | img_to_pdf (attach image) | to_text (max_pages: 1-50) | flatten | edit_metadata (author, title, subject)',
            },
            attachment_id: {
              type: 'string',
              description: 'Optional media registry id (from <recent_media>) to operate on instead of the current/quoted attachment',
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
              maxLength: 200,
              description: 'add_watermark: diagonal text overlay (max 200 characters)',
            },
            title: { type: 'string', maxLength: 256, description: 'edit_metadata: document title' },
            author: { type: 'string', maxLength: 256, description: 'edit_metadata: document author' },
            subject: { type: 'string', maxLength: 256, description: 'edit_metadata: document subject' },
            mode: {
              type: 'string',
              enum: ['lossless', 'raster', 'gs', 'gs_printer', 'gs_ebook', 'gs_screen', 'gs_prepress'],
              description: 'compress: lossless (default, re-save) | raster (JPEG, drops text) | gs | gs_printer (300dpi) | gs_ebook (150dpi) | gs_screen (72dpi) | gs_prepress (300dpi+color)',
            },
            quality: {
              type: 'integer',
              description: 'compress raster: JPEG quality 30-95 (default 60)',
            },
            max_pages: {
              type: 'integer',
              minimum: 1,
              maximum: 50,
              description: 'to_text: max pages to OCR (default 10)',
            },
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
    const lang = normalizeLocale(ctx.language);
    const action = String(args.action || 'info') as PDFAction;

    try {
      const attachmentId = typeof args.attachment_id === 'string' && args.attachment_id.trim()
        ? args.attachment_id
        : undefined;
      if (action === 'img_to_pdf') return await this.imgToPdf(ctx, lang, attachmentId);
      if (action === 'merge') return await this.mergePdfs(ctx, lang, attachmentId);
    } catch (error: unknown) {
      log.error({ err: error, action, chatId: ctx.chatId }, 'PDF action failed');
      return t(lang, 'pdf.error', { msg: getErrorMessage(error) });
    }

    let media: Awaited<ReturnType<typeof resolveTargetMedia>>;
    try {
      media = await resolveTargetMedia(ctx, {
        attachmentId: typeof args.attachment_id === 'string' ? args.attachment_id : undefined,
        prefer: args.attachment_id ? undefined : 'recent',
        mimeFilter: 'application/pdf',
      });
    } catch (error: unknown) {
      log.error({ err: error, action, chatId: ctx.chatId }, 'PDF media resolution failed');
      return t(lang, 'pdf.error', { msg: getErrorMessage(error) });
    }
    if (!media?.path) return t(lang, 'pdf.no_file');
    if (!isPdf(media.mime, media.path)) return t(lang, 'pdf.not_pdf');

    try {
      const { degrees: degreesOf, rgb } = await import('pdf-lib');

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
          const isEncrypted = doc.isEncrypted;
          return t(lang, 'pdf.info', {
            pages: String(doc.getPageCount()),
            size: String(sizeKb),
            encrypted: isEncrypted ? 'yes' : 'no',
          });
        }

        case 'compress': {
          if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
          await ctx.react?.('⏳').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed'));
          const mode = args.mode ?? 'lossless';
          const quality = Math.min(95, Math.max(30, args.quality ?? 60));
          if (mode === 'raster') {
            return await this.compressRaster(ctx, lang, pdfBytes, sizeKb, quality);
          }
          if (mode.startsWith('gs')) {
            return await this.compressGS(ctx, lang, pdfBytes, media.path, sizeKb, mode);
          }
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
          await ctx.react?.('⏳').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed'));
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
          await ctx.react?.('⏳').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed'));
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
          await ctx.react?.('⏳').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed'));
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
          await ctx.react?.('⏳').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed'));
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
          const requested = clampTextEnd(String(args.watermark_text || 'WATERMARK'), 200);
          await ctx.react?.('⏳').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed'));
          const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
          const font = await doc.embedFont(StandardFonts.HelveticaBold);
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
          await ctx.react?.('⏳').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed'));
          const maxPages = Math.min(args.max_pages ?? 10, 50);
          const text = await extractPdfText(pdfBytes);
          if (text) {
            return text.length > 4000 ? clampTextEnd(text, 4000) + t(lang, 'pdf.truncated') : text;
          }
          return await this.ocrPdfPages(ctx, lang, pdfBytes, maxPages);
        }

        case 'flatten': {
          if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
          await ctx.react?.('⏳').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed'));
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
          // Enforce the declared 256-char cap in execute too: the schema only
          // constrains a conforming model, and watermark_text already clamps.
          if (args.title) doc.setTitle(clampTextEnd(args.title, 256));
          if (args.author) doc.setAuthor(clampTextEnd(args.author, 256));
          if (args.subject) doc.setSubject(clampTextEnd(args.subject, 256));
          const updated = await doc.save();
          await this.sendPdf(ctx, updated, 'metadata_updated.pdf');
          return t(lang, 'pdf.metadata_done');
        }

        default:
          return t(lang, 'pdf.error', { msg: t(lang, 'pdf.unknown_action', { action }) });
      }
    } catch (error: unknown) {
      log.error({ err: error, action, chatId: ctx.chatId }, 'PDF operation failed');
      return t(lang, 'pdf.error', { msg: safeErrorMessage(error, 200) });
    }
  }

  private async compressRaster(
    ctx: MessageContext,
    lang: string,
    pdfBytes: Buffer,
    sizeKb: number,
    quality: number,
  ): Promise<string> {
    try {
      const parser = new PDFParse({ data: Buffer.from(pdfBytes) });
      let doc: PDFDocument | undefined;
      try {
        // `PDF_RASTER_MAX_PAGES` lowers the 200-page ceiling (never
        // raises it): rasterising is a memory/CPU multiplier per page,
        // so an operator may tighten but not loosen. Strict-integer
        // syntax (shared with `env.ts` validation): hex/float/junk forms
        // fall back to the ceiling instead of being silently coerced by
        // `Number()`. Values above the ceiling clamp down as before.
        const requestedPages = parseStrictInteger(process.env.PDF_RASTER_MAX_PAGES ?? '');
        const maxPages = Math.min(
          requestedPages !== null && requestedPages > 0 ? requestedPages : PDF_RASTER_MAX_PAGES,
          PDF_RASTER_MAX_PAGES,
        );
        const info = await parser.getInfo();
        const total = info.total ?? 0;
        if (total > maxPages) {
          return t(lang, 'pdf.error', { msg: t(lang, 'pdf.too_many_pages', { max: String(maxPages) }) });
        }
        const screenshots = await parser.getScreenshot({ imageBuffer: true });
        doc = await PDFDocument.create();
        let totalPixels = 0;
        for (const page of screenshots.pages) {
          const png = Buffer.from(page.data!);
          const jpeg = await sharp(png).jpeg({ quality }).toBuffer();
          const img = await doc.embedJpg(jpeg);
          totalPixels += img.width * img.height;
          if (totalPixels > 50_000_000) {
            return t(lang, 'pdf.error', { msg: t(lang, 'pdf.too_many_pixels') });
          }
          const p = doc.addPage([img.width, img.height]);
          p.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
        }
        const out = await doc.save();
        if (out.length >= pdfBytes.length) {
          return t(lang, 'pdf.already_optimized');
        }
        const savedKb = Math.round(out.length / 1024);
        const pct = Math.round((1 - out.length / pdfBytes.length) * 100);
        await this.sendPdf(ctx, out, 'compressed.pdf');
        return t(lang, 'pdf.compress_done', {
          from: String(sizeKb),
          to: String(savedKb),
          pct: String(pct),
        }) + t(lang, 'pdf.raster_warning');
      } finally {
        await parser.destroy?.();
      }
    } catch (error: unknown) {
      log.error({ err: error, chatId: ctx.chatId }, 'raster compress failed');
      return t(lang, 'pdf.error', { msg: safeErrorMessage(error, 200) });
    }
  }

  private async compressGS(
    ctx: MessageContext,
    lang: string,
    pdfBytes: Buffer,
    inputPath: string,
    sizeKb: number,
    mode: string,
  ): Promise<string> {
    try {
      const settingsMap: Record<string, string> = {
        gs_printer: '-dPDFSETTINGS=/printer',
        gs_ebook: '-dPDFSETTINGS=/ebook',
        gs_screen: '-dPDFSETTINGS=/screen',
        gs_prepress: '-dPDFSETTINGS=/prepress',
        gs: '-dPDFSETTINGS=/default',
      };
      const setting = settingsMap[mode] ?? '-dPDFSETTINGS=/default';
      // The configured temp root (`ELASTRAX_TEMP_DIR`), like every other
      // conversion path; a bare `tmpdir()` ignored the operator's setting and
      // could write to a different filesystem than the destination.
      // A millisecond timestamp collided for two concurrent compressions: the
      // rename overwrote the other call's output and its `finally` rm deleted
      // the file before the second read.
      const outPath = join(getTempRoot(), `elastrax-gs-out-${Date.now()}-${randomBytes(8).toString('hex')}.pdf`);
      try {
        await GSConverter.convert(inputPath, outPath, [setting], { timeoutMs: 120_000 });
        const info = await stat(outPath);
        if (info.size >= pdfBytes.length) {
          return t(lang, 'pdf.already_optimized');
        }
        const outBytes = await readFile(outPath);
        const savedKb = Math.round(outBytes.length / 1024);
        const pct = Math.round((1 - outBytes.length / pdfBytes.length) * 100);
        await this.sendPdf(ctx, outBytes, 'compressed.pdf');
        return t(lang, 'pdf.compress_done', {
          from: String(sizeKb),
          to: String(savedKb),
          pct: String(pct),
        });
      } finally {
        await rm(outPath, { force: true }).catch(() => undefined);
      }
    } catch (error: unknown) {
      log.error({ err: error, chatId: ctx.chatId }, 'GS compress failed');
      const msg = getErrorMessage(error);
      if (msg.includes('PROCESS_SPAWN_FAILED')) {
        return t(lang, 'pdf.gs_not_found') + t(lang, 'pdf.gs_fallback');
      }
      if (msg.includes('PROCESS_TIMEOUT')) {
        return t(lang, 'pdf.gs_timeout');
      }
      if (msg.includes('PROCESS_OUTPUT_LIMIT')) {
        return t(lang, 'pdf.gs_output_limit');
      }
      return t(lang, 'pdf.gs_failed', { msg: safeErrorMessage(msg, 200) });
    }
  }

  private async ocrPdfPages(
    ctx: MessageContext,
    lang: string,
    pdfBytes: Buffer,
    maxPages: number,
  ): Promise<string> {
    const ocrConfig = readOcrConfig();
    if (!ocrConfig.enabled) return t(lang, 'pdf.ocr_disabled');
    try {
      const parser = new PDFParse({ data: Buffer.from(pdfBytes) });
      try {
        const screenshots = await parser.getScreenshot({ imageBuffer: true, first: maxPages });
        const texts: string[] = [];
        for (const page of screenshots.pages) {
          const png = Buffer.from(page.data!);
          const { text } = await transcribeImage(png, 'image/png', { config: ocrConfig, signal: ctx.signal });
          if (text) texts.push(text);
        }
        const joined = texts.join('\n\n');
        return joined.length > 4000 ? clampTextEnd(joined, 4000) + t(lang, 'pdf.truncated') : joined || t(lang, 'pdf.no_text');
      } finally {
        await parser.destroy?.();
      }
    } catch (error: unknown) {
      log.warn({ err: error, chatId: ctx.chatId }, 'PDF OCR failed');
      return t(lang, 'pdf.ocr_failed', { msg: safeErrorMessage(error, 200) });
    }
  }

  private async mergePdfs(ctx: MessageContext, lang: string, attachmentId?: string): Promise<string> {
    if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
    await ctx.mediaReady;

    // The grammar accepts `attachment_id` for merge; ignoring it silently
    // merged whatever happened to be the current/quoted attachment.
    const attachedPath = attachmentId
      ? (await resolveTargetMedia(ctx, { attachmentId, prefer: undefined, mimeFilter: 'application/pdf' }))?.path
      : ctx.mediaPath;
    if (!ctx.quoted?.mediaPath && ctx.quoted?.hasMedia && ctx.selectMediaAttachment) {
      const quotedDescriptor = ctx.mediaAttachments?.find(descriptor => descriptor.origin === 'quoted');
      if (quotedDescriptor) {
        await ctx.selectMediaAttachment(quotedDescriptor.id).catch((error: unknown) => {
          log.debug({ err: error, chatId: ctx.chatId }, 'Quoted PDF could not be downloaded for merge');
        });
      }
    }

    const file1 = ctx.quoted?.mediaPath;
    const file2 = attachedPath;
    const hasTwoFiles = file1 && file2 && existsSync(file1) && existsSync(file2);

    if (hasTwoFiles) {
      return (await this.doMerge(ctx, lang, [file1, file2])).message;
    }

    const files: string[] = [];
    const singleFile = file2 ?? file1;
    if (singleFile && existsSync(singleFile)) files.push(singleFile);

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

  private async doMerge(ctx: MessageContext, lang: string, filePaths: string[]): Promise<PdfOperationOutcome> {
    try {
      const merged = await PDFDocument.create();
      if (filePaths.length > MAX_COLLECT_FILES) {
        return { ok: false, message: t(lang, 'pdf.error', { msg: t(lang, 'pdf.too_many_files') }) };
      }
      let totalBytes = 0;
      for (const fp of filePaths) {
        const info = await stat(fp).catch(() => null);
        if (info && info.size > MAX_PDF_BYTES) throw new Error(t(lang, 'pdf.merge_invalid'));
        totalBytes += info?.size ?? 0;
        if (totalBytes > MAX_MERGE_TOTAL_BYTES) {
          return { ok: false, message: t(lang, 'pdf.error', { msg: t(lang, 'pdf.merge_too_large') }) };
        }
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
      return { ok: true, message: t(lang, 'pdf.merge_done', { pages: String(merged.getPageCount()) }) };
    } catch (error: unknown) {
      log.error({ err: error, chatId: ctx.chatId }, 'PDF merge failed');
      return { ok: false, message: t(lang, 'pdf.error', { msg: safeErrorMessage(error, 200) }) };
    }
  }

  private async imgToPdf(ctx: MessageContext, lang: string, attachmentId?: string): Promise<string> {
    if (!ctx.sendMedia) return t(lang, 'pdf.not_supported');
    const media = attachmentId
      ? await resolveTargetMedia(ctx, { attachmentId, prefer: undefined })
      : await resolveTargetMedia(ctx);

    const isImageInput = !!media && media.path !== undefined && isImage(media.mime, media.path);

    if (isImageInput && media?.path) {
      return (await this.doImgToPdf(ctx, lang, [media.path])).message;
    }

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

  private async doImgToPdf(
    ctx: MessageContext,
    lang: string,
    filePaths: string[],
    mimeTypes?: string[],
  ): Promise<PdfOperationOutcome> {
    try {
      const doc = await PDFDocument.create();
      let totalBytes = 0;
      for (let i = 0; i < filePaths.length; i++) {
        const info = await stat(filePaths[i]).catch(() => null);
        if (!info || info.size > MAX_IMAGE_BYTES) {
          log.warn({ path: filePaths[i], size: info?.size }, 'pdf img_to_pdf rejected an oversized image');
          return { ok: false, message: t(lang, 'pdf.error', { msg: t(lang, 'pdf.too_large') }) };
        }
        totalBytes += info.size;
        if (totalBytes > MAX_IMAGES_TOTAL_BYTES) {
          log.warn({ totalBytes, count: filePaths.length }, 'pdf img_to_pdf exceeded the total image budget');
          return { ok: false, message: t(lang, 'pdf.error', { msg: t(lang, 'pdf.too_large') }) };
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
      return { ok: true, message: t(lang, 'pdf.img_to_pdf_done', { pages: String(filePaths.length) }) };
    } catch (error: unknown) {
      log.error({ err: error, chatId: ctx.chatId }, 'img_to_pdf failed');
      return { ok: false, message: t(lang, 'pdf.error', { msg: safeErrorMessage(error, 200) }) };
    }
  }
}

function isDone(text: string): boolean {
  return DONE_WORDS.includes(text.trim().toLowerCase());
}

function isImage(mime: string, path: string): boolean {
  return /image\/(jpeg|jpg|png)/i.test(mime) || /\.(jpe?g|png)$/i.test(path);
}

function isPdf(mime: string, path: string): boolean {
  return mime.includes('pdf') || path.toLowerCase().endsWith('.pdf');
}

export const pdfImgCollectFlowProcessor: FlowProcessor = async (ctx, flowData, flowId) => {
  const lang = normalizeLocale(ctx.language);
  const boundRoom = flowData.roomId ?? (typeof flowData.data.chatId === 'string' ? flowData.data.chatId : undefined);
  if (boundRoom && boundRoom !== ctx.chatId) {
    await FlowHandler.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
    await FlowHandler.notify(ctx, t(lang, 'flow.stale_cleared'));
    return;
  }
  // Copy before mutating: the arrays live inside the cached session object, so
  // pushing in place dirtied it even when `setSession` later rejected (version
  // conflict), leaving torn memory state with no writeSession.
  const files = [...((flowData.data.files ?? []) as string[])];
  const mimes = [...((flowData.data.mimes ?? []) as string[])];

  if (isDone(ctx.text) && files.length > 0) {
    // Run the operation before clearing: a failure used to destroy the whole
    // collection (clear ran first), forcing a re-collect. Keep the session so
    // the done-word can be retried; clear only on success.
    const tool = new PDFTool();
    const outcome = await tool['doImgToPdf'](ctx, lang, files, mimes);
    if (outcome.ok) await FlowHandler.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
    await FlowHandler.notify(ctx, outcome.message);
    return;
  }

  if (isDone(ctx.text) && files.length === 0) {
    await FlowHandler.notify(ctx, t(lang, 'pdf.img_collect_empty'));
    return;
  }

  const media = await resolveTargetMedia(ctx);
  if (!media?.path || !isImage(media.mime, media.path)) {
    await FlowHandler.notify(ctx, t(lang, 'pdf.img_collect_hint', { count: String(files.length) }));
    return;
  }

  if (files.length >= MAX_COLLECT_FILES) {
    await FlowHandler.notify(ctx, t(lang, 'pdf.collect_max', { max: String(MAX_COLLECT_FILES) }));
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
  await ctx.react?.('📄').catch(err => log.debug({ err }, '[PDFTool] Collect reaction failed'));
  await FlowHandler.notify(ctx, t(lang, 'pdf.img_collect_added', { count: String(files.length) }));
};

export const pdfMergeCollectFlowProcessor: FlowProcessor = async (ctx, flowData, flowId) => {
  const lang = normalizeLocale(ctx.language);
  const boundRoom = flowData.roomId ?? (typeof flowData.data.chatId === 'string' ? flowData.data.chatId : undefined);
  if (boundRoom && boundRoom !== ctx.chatId) {
    await FlowHandler.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
    await FlowHandler.notify(ctx, t(lang, 'flow.stale_cleared'));
    return;
  }
  // Copy before mutating, same as the image collector.
  const files = [...((flowData.data.files ?? []) as string[])];

  if (isDone(ctx.text) && files.length >= 2) {
    // Same ordering as the image collector: run before clearing so a failure
    // keeps the collection retryable instead of destroying it.
    const tool = new PDFTool();
    const outcome = await tool['doMerge'](ctx, lang, files);
    if (outcome.ok) await FlowHandler.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
    await FlowHandler.notify(ctx, outcome.message);
    return;
  }

  if (isDone(ctx.text)) {
    await FlowHandler.notify(ctx, t(lang, 'pdf.merge_collect_need_more', { count: String(files.length) }));
    return;
  }

  const media = await resolveTargetMedia(ctx);
  if (!media?.path || !isPdf(media.mime, media.path)) {
    await FlowHandler.notify(ctx, t(lang, 'pdf.merge_collect_hint', { count: String(files.length) }));
    return;
  }

  if (files.length >= MAX_COLLECT_FILES) {
    await FlowHandler.notify(ctx, t(lang, 'pdf.collect_max', { max: String(MAX_COLLECT_FILES) }));
    return;
  }

  const info = await stat(media.path).catch(() => null);
  let currentTotal = 0;
  for (const fp of files) {
    const s = await stat(fp).catch(() => null);
    currentTotal += s?.size ?? 0;
  }
  if (info && currentTotal + info.size > MAX_MERGE_TOTAL_BYTES) {
    await FlowHandler.notify(ctx, t(lang, 'pdf.error', { msg: t(lang, 'pdf.merge_too_large') }));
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
  await ctx.react?.('📄').catch(err => log.debug({ err }, '[PDFTool] Collect reaction failed'));
  await FlowHandler.notify(ctx, t(lang, 'pdf.merge_collect_added', { count: String(files.length) }));
};