import { BaseTool, type ToolArgs, type ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { t } from '../utils/i18n';
import { logger } from '../utils/logger';
import { getErrorMessage } from '../utils/errorUtils';
import { resolveTargetMedia, loadMediaBytes } from '../utils/mediaResolve';
import { mediaStorageDeps } from '../utils/mediaShared';
import {
  ingestRoomDocument,
  listRoomDocuments,
  retrieveRoomKnowledge,
  removeRoomDocument,
  formatRoomKnowledge,
} from '../utils/roomKnowledge';
import { extractPdfText, PdfTextExtractionUnavailableError } from '../utils/pdfText';
import { transcribeImage, readOcrConfig } from '../utils/ocr';

const log = logger.child({ module: 'KnowledgeTool' });

type KnowledgeArgs = ToolArgs & {
  action?: 'index' | 'search' | 'list' | 'remove';
  query?: string;
  document_id?: string;
  title?: string;
};

const MAX_INDEX_BYTES = 6 * 1024 * 1024;

export class KnowledgeTool extends BaseTool<KnowledgeArgs> {
  readonly name = 'knowledge';
  readonly description = "Manage this room's shared document knowledge base: index an attached or quoted document, search it, list indexed documents, or remove one. Use it when the user shares a document for later reference, or asks what a previously shared document said.";
  readonly aliases = ['kb', 'docs', 'knowledge_base'];
  readonly category = 'productivity';
  readonly permissions = 'user';
  override readonly groupOnly = true;
  override readonly triggerPatterns = [/\b(remember this|save this (doc|file|pdf)|index this|knowledge ?base|what did (i|we) (say|send) about)\b/i];
  override readonly mutability = 'local-write' as const;
  override readonly cost = 2;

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
              enum: ['index', 'search', 'list', 'remove'],
              description: 'index: store an attached/quoted document; search: find relevant excerpts; list: show indexed documents; remove: delete a document (or all when no id is given).',
            },
            query: {
              type: 'string',
              description: 'Question or keywords to search the knowledge base for. Required for action=search.',
            },
            document_id: {
              type: 'string',
              description: 'Document id from action=list. Omit on action=remove to clear the whole room knowledge base.',
            },
            title: {
              type: 'string',
              description: 'Optional label for the stored document. Defaults to the attached file name.',
            },
          },
          required: ['action'],
        },
      },
    };
  }

  async execute(args: KnowledgeArgs, ctx: MessageContext): Promise<string> {
    // The knowledge base is room state, so an ownerless DM has no room key to
    // scope it to and must not silently fall back to a per-user store.
    if (!ctx.roomKey) return t(ctx.language, 'kb.no_room');

    // The knowledge base is *shared room* state: writing to it or clearing it
    // affects every member, so those actions need the same admin gate the
    // sibling room-scoped writer (`MemoryTool`) already applies. Reads stay
    // open to any member.
    if (args.action === 'index' || args.action === 'remove') {
      if (!(await ctx.checkPermissions('admin'))) {
        return t(ctx.language, 'memory.no_group_permission');
      }
    }

    try {
      switch (args.action) {
        case 'index':
          return await this.index(args, ctx);
        case 'search': {
          const query = typeof args.query === 'string' ? args.query.trim() : '';
          if (!query) return t(ctx.language, 'kb.query_required');
          const hits = await retrieveRoomKnowledge({ roomKey: ctx.roomKey, query, limit: 5 });
          if (hits.length === 0) return t(ctx.language, 'kb.no_results');
          return formatRoomKnowledge(hits);
        }
        case 'list': {
          const documents = await listRoomDocuments(ctx.roomKey);
          if (documents.length === 0) return t(ctx.language, 'kb.empty');
          const lines = documents.map(doc => `• ${doc.source} — ${doc.chunks} chunk(s) — id: ${doc.documentId}`);
          return [t(ctx.language, 'kb.list_header'), ...lines].join('\n');
        }
        case 'remove': {
          const rawDocumentId = args.document_id as unknown;
          // An *omitted* `document_id` (undefined, or JSON `null`) means "clear
          // the whole room knowledge base" and stays that way. Anything present is
          // coerced to a string: a present-but-blank id is refused, because it used
          // to collapse into the "omitted" branch and wipe every document — and a
          // number (a model sending `document_id: 5`) used to do the same through
          // `typeof !== 'string'`.
          const omitted = rawDocumentId === undefined || rawDocumentId === null;
          const documentId = omitted ? '' : String(rawDocumentId).trim();
          if (!omitted && documentId === '') {
            return t(ctx.language, 'kb.usage');
          }
          const removed = await removeRoomDocument(ctx.roomKey, documentId || undefined);
          log.info({ chatId: ctx.chatId, documentId: documentId || '(all)', removed }, 'Removed room knowledge');
          return documentId
            ? t(ctx.language, 'kb.removed', { count: removed })
            : t(ctx.language, 'kb.cleared', { count: removed });
        }
        default:
          return t(ctx.language, 'kb.usage');
      }
    } catch (error: unknown) {
      log.error({ err: error, chatId: ctx.chatId }, 'Knowledge base operation failed');
      return t(ctx.language, 'kb.error', { msg: getErrorMessage(error) });
    }
  }

  private async index(args: KnowledgeArgs, ctx: MessageContext): Promise<string> {
    // Re-checked here: execute() already returned for a missing roomKey, but the
    // narrowing does not carry into this method.
    if (!ctx.roomKey) return t(ctx.language, 'kb.no_room');
    const hasTarget = ctx.hasMedia || Boolean(ctx.quoted?.hasMedia);
    if (!hasTarget) return t(ctx.language, 'kb.no_document');

    const target = ctx.hasMedia ? ctx : ctx.quoted!;
    const canDownload = typeof ctx.downloadMedia === 'function';
    const media = await resolveTargetMedia(ctx, {
      useDownloader: canDownload,
      beforeDownload: () => ctx.react?.('⏳'),
    });
    if (!media) return t(ctx.language, canDownload ? 'kb.download_failed' : 'kb.download_not_supported');

    // Check the size before buffering: provider media is allowed up to 200 MB,
    // so reading first meant the whole file was resident before the 6 MB guard
    // ran. The guard must bound what the process allocates (PDFTool does the
    // same).
    if (media.path) {
      const info = await mediaStorageDeps.stat(media.path).catch(() => null);
      if (info && info.size > MAX_INDEX_BYTES) {
        return t(ctx.language, 'kb.too_large', { mb: Math.round(MAX_INDEX_BYTES / (1024 * 1024)) });
      }
    }

    const buffer = await loadMediaBytes(media);
    if (buffer.byteLength === 0) return t(ctx.language, 'kb.empty_document');
    if (buffer.byteLength > MAX_INDEX_BYTES) {
      return t(ctx.language, 'kb.too_large', { mb: Math.round(MAX_INDEX_BYTES / (1024 * 1024)) });
    }

    const mime = media.mime || target.mimeType || '';
    const isPdf = mime.includes('pdf') || /\.pdf$/i.test(media.path ?? '') || (args.title ?? '').toLowerCase().endsWith('.pdf');
    const ocrConfig = readOcrConfig();

    /** Transcribe an image (or a text-less PDF) with the vision model. */
    const viaOcr = async (): Promise<string> => {
      if (!ocrConfig.enabled) return '';
      await ctx.react?.('👀').catch((err) => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed'));
      const { text } = await transcribeImage(buffer, mime || 'image/jpeg', { config: ocrConfig, signal: ctx.signal });
      return text;
    };

    let text: string;
    if (isPdf) {
      // Fall back to vision when there is no text layer (a scan), or when the
      // deployment has no PDF text extractor at all. Both use the same guarded
      // path: a failing vision call is reported with `kb.ocr_failed`, the same
      // as an image — it used to escape to the outer catch and surface the raw
      // provider error through `kb.error`.
      let extractionUnavailable = false;
      try {
        text = await extractPdfText(buffer);
      } catch (error: unknown) {
        if (error instanceof PdfTextExtractionUnavailableError) {
          extractionUnavailable = true;
        } else {
          log.debug({ err: error }, 'PDF text extraction failed');
        }
        text = '';
      }
      if (!text.trim() && ocrConfig.enabled) {
        try {
          text = await viaOcr();
        } catch (error: unknown) {
          log.warn({ err: error }, 'PDF transcription failed');
          return t(ctx.language, 'kb.ocr_failed', { msg: getErrorMessage(error) });
        }
      } else if (!text.trim() && extractionUnavailable) {
        // A deployment with no PDF text extractor at all: saying so beats the
        // generic "no text could be extracted", which reads as if the document
        // were blank.
        return t(ctx.language, 'kb.pdf_unsupported');
      }
    } else if (mime.startsWith('text/') || /\.(txt|md|markdown|csv|json|log)$/i.test(media.path ?? '')) {
      text = buffer.toString('utf8');
    } else if (mime.startsWith('image/')) {
      if (!ocrConfig.enabled) return t(ctx.language, 'kb.image_unsupported');
      try {
        text = await viaOcr();
      } catch (error: unknown) {
        log.warn({ err: error }, 'Image transcription failed');
        return t(ctx.language, 'kb.ocr_failed', { msg: getErrorMessage(error) });
      }
    } else {
      return t(ctx.language, 'kb.unsupported_type', { mime: mime || 'unknown' });
    }

    if (!text.trim()) {
      return mime.startsWith('image/') ? t(ctx.language, 'kb.ocr_no_text') : t(ctx.language, 'kb.no_text');
    }

    const source = (args.title ?? '').trim() || basenameOf(media.path) || 'document';
    const result = await ingestRoomDocument({ roomKey: ctx.roomKey, source, text });
    return t(ctx.language, 'kb.indexed', {
      source: result.source,
      chunks: result.chunkCount,
      embedded: result.embedded,
    });
  }
}

function basenameOf(path: string | null | undefined): string {
  if (!path) return '';
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}
