/**
 * @file src/tools/PairTool.ts
 * @description Owner-only WhatsApp pairing help: send the current linking QR
 * as a scannable PNG image, or request a phone-number pairing code.
 *
 * The QR string only exists while the session is unlinked (Baileys rotates
 * it roughly every 20 s), so when the bot is already connected `/pair qr`
 * says so instead of showing a stale code. The PNG is rasterized from the
 * `qrcode` module matrix through `sharp` at 12 px/module with a 4-module
 * quiet zone — the minimum geometry phone cameras reliably scan.
 */
import QRCode from 'qrcode';
import sharp from 'sharp';
import { BaseTool, type ToolArgs, type ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { t, normalizeLocale } from '../utils/i18n';
import { logger } from '../utils/logger';
import { getPairingProvider } from '../providers/pairingRegistry';
import { getErrorMessage } from '../utils/errorUtils';

const log = logger.child({ module: 'PairTool' });

type PairArgs = ToolArgs & {
  action?: 'qr' | 'code' | string;
  phone?: string;
};

const QR_SCALE = 12;
const QR_MAX_AGE_MS = 45_000;
const QR_QUIET_MODULES = 4;

export class PairTool extends BaseTool<PairArgs> {
  readonly name = 'pair';
  readonly description = 'WhatsApp pairing help (owner): show the linking QR or request a pairing code.';
  readonly aliases = ['qr', 'pairing'];
  readonly category = 'owner';
  readonly permissions = 'owner';
  override readonly mutability = 'admin' as const;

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
              enum: ['qr', 'code'],
              description: '"qr" sends the current linking QR as an image, "code" requests an 8-character phone pairing code.',
            },
            phone: {
              type: 'string',
              description: 'Phone number for action=code, digits only (e.g. 628123456789). Defaults to BOT_OWNER_JID digits when known.',
            },
          },
          required: ['action'],
        },
      },
    };
  }

  async execute(args: PairArgs, ctx: MessageContext): Promise<string> {
    const lang = normalizeLocale(ctx.language);
    if (ctx.platform !== 'whatsapp') return t(lang, 'pair.not_whatsapp');

    const provider = getPairingProvider();
    if (!provider) return t(lang, 'pair.socket_unavailable');

    const cmd = String(args.__command || '').toLowerCase();
    const action = args.action ?? (cmd === 'pairing' ? 'code' : 'qr');

    try {
      if (action === 'code') {
        const phone = normalizePhone(args.phone ?? process.env.BOT_OWNER_JID);
        if (!phone) return t(lang, 'pair.failed', { msg: 'no phone number' });
        const code = await provider.requestPairingCode(phone);
        return t(lang, 'pair.code', { code });
      }
      const current = provider.getPairingQr();
      if (!current) return t(lang, 'pair.already_connected');
      if (Date.now() - current.at > QR_MAX_AGE_MS) return t(lang, 'pair.qr_stale');
      const png = await renderQrPng(current.qr);
      await ctx.sendMedia(png, { mimetype: 'image/png', filename: 'whatsapp-pairing-qr.png' });
      return t(lang, 'pair.instructions', {
        text: 'WhatsApp → Linked devices → Link a device → scan. The QR rotates about every 20 seconds; run /qr again for a fresh one.',
      });
    } catch (error) {
      log.warn({ err: error }, 'Pairing request failed');
      return t(lang, 'pair.failed', { msg: getErrorMessage(error) });
    }
  }
}

/** Rasterize a QR payload to a scannable PNG (12 px/module, 4-module quiet zone). */
export async function renderQrPng(payload: string): Promise<Buffer> {
  const { modules } = await QRCode.create(payload, { errorCorrectionLevel: 'M' });
  const size = modules.size;
  const total = (size + QR_QUIET_MODULES * 2) * QR_SCALE;
  const raw = Buffer.alloc(total * total * 3, 255);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules.get(x, y)) continue;
      for (let dy = 0; dy < QR_SCALE; dy++) {
        const py = (QR_QUIET_MODULES + y) * QR_SCALE + dy;
        for (let dx = 0; dx < QR_SCALE; dx++) {
          const px = (QR_QUIET_MODULES + x) * QR_SCALE + dx;
          const offset = (py * total + px) * 3;
          raw[offset] = 0;
          raw[offset + 1] = 0;
          raw[offset + 2] = 0;
        }
      }
    }
  }
  return sharp(raw, { raw: { width: total, height: total, channels: 3 } }).png().toBuffer();
}

function normalizePhone(value: string | undefined): string {
  if (!value) return '';
  return value.replace(/[^0-9]/g, '').split('@')[0] ?? '';
}
