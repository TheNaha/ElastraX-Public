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
import { abortable } from '../utils/withTimeout';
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
      const request = router.chatCompletion(messages, undefined, 0, MAX_OUTPUT_TOKENS, undefined, {
        providerFilter: provider => provider.supportsImage,
      });
      const response = signal ? await abortable(request, signal) : await request;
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

async function resolveImage(ctx: MessageContext, attachmentId?: string): Promise<{ buffer: Buffer | null; mimeType: string; tooLarge?: boolean }> {
  const media = await resolveTargetMedia(ctx, { attachmentId }).catch(() => null);
  if (!media || (!media.path && !media.buffer)) return { buffer: null, mimeType: 'image/jpeg' };
  // Refuse non-images and oversize files *before* buffering them: reading a
  // 500 MB attachment into memory just to reject it (or sending a PDF to the
  // vision model as an image data URI) are both worse than the refusal.
  const mimeType = (media.mime || '').toLowerCase();
  // An empty carrier mime is not evidence of an image: `mediaResolve`
  // returns `''` whenever the provider recorded none, and wrapping
  // arbitrary bytes as `data:;base64,…` hand the vision provider a
  // payload it rejects with a generic error instead of the honest
  // no-image refusal. Refuse anything that is not positively an image.
  if (!mimeType.startsWith('image/')) return { buffer: null, mimeType };
  if (media.buffer) {
    return media.buffer.byteLength > MAX_IMAGE_BYTES
      ? { buffer: null, mimeType: media.mime || 'image/jpeg', tooLarge: true }
      : { buffer: media.buffer, mimeType: media.mime || 'image/jpeg' };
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
  return { buffer: bytes, mimeType: media.mime || 'image/jpeg' };
}
