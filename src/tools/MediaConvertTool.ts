/**
 * @file src/tools/MediaConvertTool.ts
 * @description Media format converter powered by FFmpeg.
 *
 * Converts an attached or quoted media file from one format to another using
 * the FFmpegConverter utility. Users can attach a file and request conversion,
 * or reply to a previously shared file.
 *
 * Supported conversions (non-exhaustive):
 *   Audio: mp3 ↔ ogg ↔ aac ↔ m4a ↔ opus ↔ wav
 *   Video: mp4 ↔ mkv ↔ webm ↔ gif
 *   Image: jpg ↔ png ↔ webp
 *   Cross:  video → audio (extract audio track)
 *
 * Works conversationally ("convert this to mp3") and via slash command:
 *   /convert [target_format]   — attach or reply to a media file
 *
 * Slash command aliases: /convert, /cv
 */

import { BaseTool, type ToolArgs, ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { FFmpegConverter, FFMPEG_PRESETS } from '../utils/FFmpegConverter';
import { t, normalizeLocale } from '../utils/i18n';
import { logger } from '../utils/logger';
import { safeErrorMessage } from '../utils/errorUtils';
import { resolveTargetMedia, loadMediaBytes } from '../utils/mediaResolve';
import { EXT_MIME, extensionFor } from '../utils/mimeTypes';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeFile, rm } from 'node:fs/promises';
import { getTempRoot } from '../utils/mediaShared';

const log = logger.child({ module: 'MediaConvertTool' });

type ConvertFormat = 'mp3' | 'mp4' | 'ogg' | 'aac' | 'opus' | 'm4a' | 'wav' | 'webm' | 'mkv' | 'gif' | 'png' | 'jpg' | 'webp';
type MediaConvertArgs = ToolArgs & {
  format?: string;
  attachment_id?: string;
  /** Scale video to a target resolution (e.g. "720p", "1080p", or "640x480"). */
  resolution?: string;
  /** Set the output frame rate (e.g. "30", "24"). */
  fps?: string;
  /** Quality: CRF for video (lower=better, e.g. "23"), or bitrate for audio (e.g. "128k"). */
  quality?: string;
  /** Encoding preset: ultrafast, superfast, veryfast, faster, fast, medium, slow, slower, veryslow. */
  preset?: string;
};

// The preset list lives in FFmpegConverter next to its allowlist
// (`FFMPEG_PRESETS`): a second copy here drifted risk-free only until the two
// disagreed, at which point the schema accepted values the converter rejected.

const FORMAT_ARGS: Record<ConvertFormat, string[]> = {
  mp3: ['-vn', '-acodec', 'libmp3lame', '-q:a', '2'],
  ogg: ['-vn', '-acodec', 'libvorbis'],
  aac: ['-vn', '-acodec', 'aac'],
  opus: ['-vn', '-acodec', 'libopus'],
  m4a: ['-vn', '-acodec', 'aac'],
  wav: ['-vn', '-acodec', 'pcm_s16le'],
  mp4: ['-vcodec', 'libx264', '-acodec', 'aac', '-movflags', 'faststart'],
  webm: ['-vcodec', 'libvpx-vp9', '-acodec', 'libopus'],
  mkv: ['-vcodec', 'copy', '-acodec', 'copy'],
  gif: ['-vf', 'fps=10,scale=320:-1:flags=lanczos', '-loop', '0'],
  png: ['-vframes', '1'],
  jpg: ['-vframes', '1'],
  webp: ['-vcodec', 'libwebp', '-lossless', '0', '-quality', '80'],
};

const FORMAT_MIME: Record<ConvertFormat, string> = Object.fromEntries(
  (Object.keys(FORMAT_ARGS) as ConvertFormat[]).map((fmt) => [fmt, EXT_MIME[fmt]]),
) as Record<ConvertFormat, string>;

/**
 * Build additional ffmpeg arguments from optional quality parameters.
 * Merges filter chains with any existing `-vf` arguments.
 */
function buildConvertArgs(
  fmt: ConvertFormat,
  resolution: string | undefined,
  fps: string | undefined,
  quality: string | undefined,
  preset: string | undefined,
): string[] {
  const extraArgs: string[] = [];
  const filters: string[] = [];

  if (resolution) {
    const match = resolution.match(/^(\d+)x(\d+)$/);
    if (match) {
      filters.push(`scale=${match[1]}:${match[2]}`);
    } else {
      const heightMatch = resolution.match(/^(\d+)p$/);
      if (heightMatch) {
        // -2 keeps the aspect ratio, width auto-scaled
        filters.push(`scale=-2:${heightMatch[1]}`);
      }
    }
  }

  if (fps) {
    // The schema pattern is the only guard on every other path; `resolution` and
    // `quality` are also checked here, and `fps` is interpolated straight into an
    // ffmpeg filter chain. Reject anything that is not a sane frame rate.
    if (!/^\d{1,3}$/.test(fps) || Number(fps) < 1 || Number(fps) > 240) {
      throw new Error('fps must be an integer between 1 and 240.');
    }
    filters.push(`fps=${fps}`);
  }

  if (filters.length > 0) {
    extraArgs.push('-vf', filters.join(','));
  }

  if (quality) {
    const isVideo = ['mp4', 'mkv', 'webm', 'gif'].includes(fmt);
    if (isVideo) {
      // CRF mode: lower = better quality
      const crf = Number.parseInt(quality, 10);
      if (!Number.isNaN(crf) && crf >= 0 && crf <= 63) {
        extraArgs.push('-crf', String(crf));
      }
    } else {
      // Audio bitrate (e.g. "128k", "64k")
      if (/^\d+[kKmM]?$/.test(quality)) {
        extraArgs.push('-b:a', quality);
      }
    }
  }

  if (preset && ['mp4', 'mkv', 'webm'].includes(fmt)) {
    // The schema enum constrains a conforming model; check here too so a
    // direct execute() fails with this message instead of the converter's
    // generic allowlist rejection.
    if (!(FFMPEG_PRESETS as readonly string[]).includes(preset)) {
      throw new Error(`preset must be one of: ${FFMPEG_PRESETS.join(', ')}.`);
    }
    extraArgs.push('-preset', preset);
  }

  return extraArgs;
}

/**
 * Merge a format's base ffmpeg args with the quality overrides.
 *
 * ffmpeg honours only the *last* `-vf` for an output stream, so appending a
 * second one silently dropped the format's own chain: `/convert gif
 * resolution=720p` lost the `fps=10,scale=320:-1` palette chain entirely. The
 * override filters are folded into the base chain (base first, override last so
 * the user's scale/fps wins) so exactly one `-vf` reaches ffmpeg.
 */
function mergeFfmpegArgs(baseArgs: readonly string[], extraArgs: readonly string[]): string[] {
  const extraFilterIndex = extraArgs.indexOf('-vf');
  if (extraFilterIndex === -1) return [...baseArgs, ...extraArgs];
  const baseFilterIndex = baseArgs.indexOf('-vf');
  const extraFilter = extraArgs[extraFilterIndex + 1];
  if (extraFilter === undefined) return [...baseArgs, ...extraArgs];
  if (baseFilterIndex === -1 || baseFilterIndex + 1 >= baseArgs.length) {
    return [...baseArgs, ...extraArgs];
  }
  const merged = [...baseArgs];
  merged[baseFilterIndex + 1] = `${baseArgs[baseFilterIndex + 1]},${extraFilter}`;
  return [
    ...merged,
    ...extraArgs.filter((_, index) => index !== extraFilterIndex && index !== extraFilterIndex + 1),
  ];
}

export class MediaConvertTool extends BaseTool<MediaConvertArgs> {
  readonly name = 'convert_media';
  readonly description = 'Convert attached/quoted media to a different format (audio, video, image).';
  readonly aliases = ['convert', 'cv'];
  readonly category = 'media';
  readonly permissions = 'user';
  override readonly triggerPatterns = [/^image\//i, /^video\//i, /^audio\//i, /\b(convert|konversi|ubah|change format)\b/i];

  get definition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            format: {
              type: 'string',
              enum: Object.keys(FORMAT_ARGS),
              description: 'Target output format to convert to.',
            },
            attachment_id: {
              type: 'string',
              description: 'Optional attachment identifier when the message contains multiple attachments.',
            },
            resolution: {
              type: 'string',
              pattern: '^(\\d+x\\d+|\\d+p)$',
              description: 'Scale to a target resolution (e.g. "720p", "1080p", "640x480").',
            },
            fps: {
              type: 'string',
              pattern: '^\\d+$',
              description: 'Set the output frame rate (e.g. "30", "24").',
            },
            quality: {
              type: 'string',
              description: 'Quality: CRF for video (e.g. "23"), or bitrate for audio (e.g. "128k").',
            },
            preset: {
              type: 'string',
              enum: [...FFMPEG_PRESETS],
              description: 'Encoding speed preset. Slower = better compression. Only for video codecs that support it.',
            },
          },
          required: ['format'],
        },
      },
    };
  }

  async execute(args: MediaConvertArgs, ctx: MessageContext, signal?: AbortSignal): Promise<string> {
    const lang = normalizeLocale(ctx.language);
    const targetFmt = (args.format || '').toLowerCase() as ConvertFormat;

    // Security: Validate the requested format safely to prevent prototype pollution
    if (!Object.prototype.hasOwnProperty.call(FORMAT_ARGS, targetFmt)) {
      return t(lang, 'convert.unsupported', { to: targetFmt });
    }

    if (!ctx.sendMedia) return t(lang, 'convert.not_supported');

    // Resolve media: current message > quoted message > on-demand download.
    // Inside the guard: `resolveTargetMedia` throws for an attachment id that no
    // descriptor matches (`await ctx.mediaReady` can reject as well), and the
    // model hallucinates `attachment_id` values readily, so it escaped `execute`
    // as an unhandled tool error instead of a localized message.
    let media: Awaited<ReturnType<typeof resolveTargetMedia>>;
    try {
      media = await resolveTargetMedia(ctx, {
        useDownloader: Boolean(ctx.downloadMedia),
        beforeDownload: () => ctx.react?.('📥').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed')),
        attachmentId: typeof args.attachment_id === 'string' ? args.attachment_id : undefined,
      });
    } catch (error: unknown) {
      log.warn({ err: error, chatId: ctx.chatId }, 'Media conversion could not resolve its source');
      return t(lang, 'convert.no_media');
    }
    if (!media) return t(lang, 'convert.no_media');

    try {
      await ctx.react?.('⚙️').catch(err => log.warn({ err, chatId: ctx.chatId }, 'Reaction failed'));
      await ctx.reply(t(lang, 'convert.starting'));

      const extIn = extensionFor(media.mime || 'video/mp4');
      const baseArgs = FORMAT_ARGS[targetFmt];
      const extraArgs = buildConvertArgs(targetFmt, args.resolution, args.fps, args.quality, args.preset);
      const ffmpegArgs = mergeFfmpegArgs(baseArgs, extraArgs);

      log.info({ from: extIn, to: targetFmt, resolution: args.resolution, fps: args.fps, quality: args.quality, preset: args.preset, chatId: ctx.chatId }, 'Media conversion started');

      // Path-based: no input buffer, no output buffer — the file goes straight to sendMedia.
      const outPath = path.join(getTempRoot(), `convert-${crypto.randomUUID()}.${targetFmt}`);
      if (media.path) {
        await FFmpegConverter.convertPath(media.path, outPath, ffmpegArgs, targetFmt, {
          signal: signal ?? ctx.signal,
        });
      } else {
        // Fallback for buffer-only sources: write once, then convert from path.
        const inputPath = path.join(getTempRoot(), `convert-in-${crypto.randomUUID()}.${extIn}`);
        await writeFile(inputPath, await loadMediaBytes(media), { mode: 0o600 });
        try {
          await FFmpegConverter.convertPath(inputPath, outPath, ffmpegArgs, targetFmt, {
            signal: signal ?? ctx.signal,
          });
        } finally {
          await rm(inputPath, { force: true });
        }
      }

      log.debug({ from: extIn, to: targetFmt, outPath }, 'Media conversion completed');

      try {
        await ctx.sendMedia({ path: outPath, mimetype: FORMAT_MIME[targetFmt], filename: `converted.${targetFmt}` });
      } finally {
        await rm(outPath, { force: true });
      }

      return t(lang, 'convert.success');
    } catch (error: unknown) {
      log.error({ err: error, targetFmt, chatId: ctx.chatId }, 'Media conversion failed');
      return t(lang, 'convert.error', { msg: safeErrorMessage(error, 200) });
    }
  }
}
