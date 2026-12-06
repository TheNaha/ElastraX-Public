/**
 * @file src/providers/BotProvider.ts
 * @description Abstract interface that every messaging-platform provider must implement.
 *
 * ElastraX is platform-agnostic by design: the `BotProvider` interface decouples the
 * core AI agent from the specifics of any particular messaging API (WhatsApp, Discord, Telegram, …).
 *
 * To add a new platform:
 *  1. Create a class that implements `BotProvider`.
 *  2. Inside `start()`, connect to the platform and, for every incoming user message,
 *     construct a `MessageContext` and call the registered `messageHandler`.
 *  3. Instantiate the provider in `src/index.ts` and call `onMessage(handleIncomingMessage)`.
 */

import { MessageContext, type PlatformName } from '../core/MessageContext';

/** Implemented by every messaging-platform adapter (WhatsApp, Discord, etc.). */
export type BotProviderStatus =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'backoff'
  | 'not_configured'
  | 'error';

export interface BotProvider {
  /**
   * Name of the provider ('whatsapp' or 'discord')
   */
  name: PlatformName;

  readonly status?: BotProviderStatus;

  readonly lastError?: Error | null;

  readonly isOperational?: boolean;

  /**
   * Start the bot connection
   */
  start(): Promise<void>;

  /**
   * Stop/Gracefully kill the connection
   */
  stop(): Promise<void>;

  /**
   * Register a callback for incoming messages
   */
  onMessage(handler: (ctx: MessageContext) => Promise<void>): void;

  /**
   * Send a plain text message to a specific chat/channel ID.
   * Used by scheduler jobs and webhook inbound delivery.
   *
   * `options.mentions` carries provider mention handles. Providers apply them
   * to the first outbound chunk only (WhatsApp/Discord bind mentions on chunk
   * 0); Telegram ignores them today (IG-04 — known gap, tracked in the
   * 2026-11-08 maintenance audit).
   */
  sendMessage(chatId: string, text: string, signal?: AbortSignal, options?: { mentions?: string[] }): Promise<unknown>;
}

/**
 * Optional WhatsApp-style phone pairing surface. Only the WhatsApp provider
 * implements it; tools that need it narrow with `isPairingProvider` instead of
 * casting to the concrete class, so other platforms answer "not supported"
 * rather than crashing on a missing capability.
 */
export interface PairingProvider {
  /** Latest linking QR string, or null once connected. */
  getPairingQr(): { qr: string; at: number } | null;
  /** Ask WhatsApp for an 8-character pairing code for this phone number. */
  requestPairingCode(phoneNumber: string): Promise<string>;
}

export function isPairingProvider(provider: BotProvider): provider is BotProvider & PairingProvider {
  const candidate = provider as Partial<PairingProvider>;
  return typeof candidate.getPairingQr === 'function' && typeof candidate.requestPairingCode === 'function';
}
