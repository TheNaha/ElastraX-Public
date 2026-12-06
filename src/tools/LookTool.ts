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
import { abortable } from '../utils/withTimeout';
import { loadMediaBytes, resolveTargetMedia } from '../utils/mediaResolve';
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
    const { buffer, mimeType } = await resolveImage(ctx, attachmentId);
    if (!buffer || buffer.byteLength === 0) return t(lang, 'look.no_image');
    if (buffer.byteLength > MAX_IMAGE_BYTES) return t(lang, 'look.failed', { msg: 'image too large' });

    const router = getModelRouter();
    const provider = router.getProviders().find(p => p.supportsImage);
    if (!provider) return t(lang, 'look.not_supported');

    const question = clampTextEnd(String(args.question ?? '').trim(), 500) || DEFAULT_PROMPT;
    const messages: AIChatMessage[] = [{
      role: 'user',
      content: [
        { type: 'text', text: question },
        { type: 'image_url', image_url: { url: `data:${mimeType};base64,${buffer.toString('base64')}` } },
      ],
    }];

    try {
      const request = router.chatCompletion(messages, undefined, 0, MAX_OUTPUT_TOKENS);
      const response = signal ? await abortable(request, signal) : await request;
      const text = assistantMessageText(response);
      if (!text) return t(lang, 'look.failed', { msg: 'empty response' });
      log.debug({ bytes: buffer.byteLength, mimeType }, 'Look completed');
      return t(lang, 'look.result', { text });
    } catch (error) {
      log.warn({ err: error }, 'Look failed');
      return t(lang, 'look.failed', { msg: getErrorMessage(error) });
    }
  }
}

async function resolveImage(ctx: MessageContext, attachmentId?: string): Promise<{ buffer: Buffer | null; mimeType: string }> {
  const media = await resolveTargetMedia(ctx, { attachmentId }).catch(() => null);
  if (!media?.path) return { buffer: null, mimeType: 'image/jpeg' };
  const bytes = await loadMediaBytes(media).catch(() => null);
  return { buffer: bytes, mimeType: media.mime || 'image/jpeg' };
}
