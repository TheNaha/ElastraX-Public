/**
 * @file src/tools/TranslateTool.ts
 * @description Language translation tool powered by the configured LLM.
 *
 * Translates text using the same LLM already powering the bot — no extra API
 * key or dependency needed. The LLM is instructed to return only the translated
 * text, nothing else.
 *
 * If the user replies to a message, the quoted message body is used as the
 * source text (allowing translate-by-reply). If text is directly provided,
 * that takes priority.
 *
 * Works conversationally ("translate this to Spanish") and via slash command:
 *   /translate [target_lang] [optional: text]  — or reply to a message.
 *
 * Slash command aliases: /translate, /tr
 */

import { BaseTool, type ToolArgs, ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { t, localeDisplayName, normalizeLocale } from '../utils/i18n';
import { logger } from '../utils/logger';
import { getModelRouter } from '../utils/ModelRouter';
import { ParameterValidator } from './ParameterValidator';
import { getErrorMessage } from '../utils/errorUtils';
import { assistantMessageText, clampTextEnd } from '../utils/textUtils';

const log = logger.child({ module: 'TranslateTool' });

/** Must match the `query` schema `maxLength`. */
const TRANSLATE_MAX_CHARS = 4000;

const LANGUAGE_MAP: Record<string, string> = {
  'en': 'English',
  'english': 'English',
  'id': 'Indonesian',
  'indonesian': 'Indonesian',
  'indonesia': 'Indonesian',
  'es': 'Spanish',
  'spanish': 'Spanish',
  'fr': 'French',
  'french': 'French',
  'de': 'German',
  'german': 'German',
  'ja': 'Japanese',
  'japanese': 'Japanese',
  'jp': 'Japanese',
  'ko': 'Korean',
  'korean': 'Korean',
  'kr': 'Korean',
  'zh': 'Chinese',
  'chinese': 'Chinese',
  'cn': 'Chinese',
  'ru': 'Russian',
  'russian': 'Russian',
  'pt': 'Portuguese',
  'portuguese': 'Portuguese',
  'br': 'Portuguese',
  'ar': 'Arabic',
  'arabic': 'Arabic',
  'it': 'Italian',
  'italian': 'Italian',
  'nl': 'Dutch',
  'dutch': 'Dutch',
  'tr': 'Turkish',
  'turkish': 'Turkish',
  'th': 'Thai',
  'thai': 'Thai',
  'vi': 'Vietnamese',
  'vietnamese': 'Vietnamese',
  'ms': 'Malay',
  'malay': 'Malay',
  'my': 'Burmese',
};
type TranslateArgs = ToolArgs & {
  query?: string;
};

export class TranslateTool extends BaseTool<TranslateArgs> {
  readonly name = 'translate';
  readonly description = 'Translate text to a specified language or the room default. Translates quoted message if no text given.';
  readonly aliases = ['translate', 'tr'];
  readonly category = 'utility';
  readonly permissions = 'user';
  override readonly triggerPatterns = [/\b(translate|terjemahkan|artikan|meaning|apa artinya)\b/i];

  get definition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              // A read-mutability tool is outside the mutation cost bucket, so
              // this is the only bound on how much text one call can buy: an
              // unbounded query (or a quoted message) became one unbounded paid
              // LLM request per invocation. 4000 characters is far above a
              // sentence and far below an abuse payload.
              maxLength: 4000,
              description: 'The target language (optional) followed by text, OR just the text to translate.',
            },
          },
          required: [],
        },
      },
    };
  }

  async execute(args: TranslateArgs, ctx: MessageContext): Promise<string> {
    const lang = normalizeLocale(ctx.language);
    const query = args.query ? String(args.query).trim() : '';

    // Determine default target language based on room language
    let targetLang = localeDisplayName(lang);
    let sourceText = '';

    const tokens = ParameterValidator.parseCommandString(query);

    if (tokens.length > 0) {
      const firstTokenLower = tokens[0].toLowerCase();

      // Security: Validate the language token safely to prevent prototype pollution
      if (Object.prototype.hasOwnProperty.call(LANGUAGE_MAP, firstTokenLower)) {
        // First token is a language -> Use it
        targetLang = LANGUAGE_MAP[firstTokenLower];
        // The rest is the source text
        sourceText = tokens.slice(1).join(' ');
      } else {
        // First token is NOT a language -> Treat whole query as text
        sourceText = query;
      }
    }

    // If no text provided (or it was just the language code), check for quoted message
    if (!sourceText && ctx.quoted) {
      sourceText = ctx.quoted.text || ctx.quoted.body;
    }

    if (!sourceText.trim()) {
      return t(lang, 'translate.no_text');
    }

    // `maxLength` on the schema bounds `query`, but the quoted fallback above is
    // the user's reply target and is not validated against it. Cap the resolved
    // text here too: this is a read-mutability tool, so this call is outside the
    // mutation cost bucket and the only bound on one paid request.
    if (sourceText.length > TRANSLATE_MAX_CHARS) {
      sourceText = clampTextEnd(sourceText, TRANSLATE_MAX_CHARS);
    }

    try {
      await ctx.react?.('🌐').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed'));

      log.debug({ targetLang, sourceLength: sourceText.length, chatId: ctx.chatId }, 'Translation requested');

      const aiMsg = await getModelRouter().chatCompletion([
        {
          role: 'system',
          content: `You are a professional translator. Translate the following text to ${targetLang}. Output ONLY the translated text. Do NOT add explanations, notes, or quotes around the result.`,
        },
        {
          role: 'user',
          content: sourceText,
        },
      ], undefined, 0.3);

      const translated = assistantMessageText(aiMsg);
      if (!translated) throw new Error(t(lang, 'translate.empty_result'));

      return t(lang, 'translate.success', {
        from: 'auto',
        to: targetLang,
        result: translated,
      });
    } catch (error: unknown) {
      log.error({ err: error, targetLang, chatId: ctx.chatId }, 'Translation failed');
      return t(lang, 'translate.error', { msg: getErrorMessage(error) });
    }
  }
}
