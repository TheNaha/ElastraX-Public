/**
 * Messaging platforms this build can talk to.
 *
 * Deliberately open (`| (string & {})`) so a new provider does not require
 * editing every type that mentions a platform, while still offering completion
 * for the platforms we actually ship. A closed two-value union previously meant
 * adding Telegram meant touching the provider contract, the message context and
 * the permission resolver in three separate edits.
 */
export type PlatformName = 'whatsapp' | 'discord' | 'telegram' | (string & {});

export interface SendMediaOptions {
  caption?: string;
  mimetype?: string;
  filename?: string;
  /** If true, audio is sent as a WhatsApp voice note (PTT) */
  ptt?: boolean;
  durationSeconds?: number;
  /** Path to a file on disk. When set, providers read/stream from disk instead of a buffer. */
  path?: string;
  /** Readable stream. When set, providers pipe from the stream instead of buffering. */
  stream?: NodeJS.ReadableStream;
}

export type SendMediaInput = Buffer | SendMediaOptions;

export type MediaAttachmentOrigin = 'current' | 'quoted';
export type MediaAttachmentState = 'pending' | 'ready' | 'skipped' | 'error';

export interface MediaAttachmentDescriptor {
  id: string;
  index: number;
  origin: MediaAttachmentOrigin;
  providerId?: string;
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
  mediaPath?: string;
  state: MediaAttachmentState;
  error?: string;
}

/**
 * Options for outgoing text messages (reply / sendMessage).
 * Currently supports WhatsApp @mentions.
 */
export interface ReplyOptions {
  /**
   * JIDs to mention.  On WhatsApp the text should contain `@<number>`
   * and this array should list the corresponding full JIDs
   * (e.g. `['628xxx@s.whatsapp.net']`).
   */
  mentions?: string[];
  signal?: AbortSignal;
}

/**
 * Cross-platform contract for the raw provider message object stored on
 * {@link MessageContext}.  Both WhatsApp (Baileys `proto.IMessage`) and
 * Discord (`discord.js Message` + injected `key`) satisfy this structural
 * type.  Platform-specific code should cast to the actual provider type
 * (e.g. `as WAMessage` or `as DiscordMessage`).
 */
export interface RawProviderMessage {
  /** Common key used for cross-platform bot-message detection. */
  key?: {
    id?: string;
    remoteJid?: string;
    fromMe?: boolean;
    participant?: string;
    stanzaId?: string;
  };
  message?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface MessageContext {
  platform: PlatformName;
  /**
   * Raw provider room id (WhatsApp JID, Discord channel id).  This is the only
   * value providers may use for I/O.
   */
  chatId: string;

  /**
   * Canonical, platform-scoped room key — `room:<platform>:<remoteRoomId>`.
   *
   * It is the identity used for every database lookup: inbox/outbox rows, room
   * configuration, and message history. It is *not* always the `chat_rooms`
   * primary key: for a room created before the V8.1 identity migration that
   * primary key is still the raw provider room id, so the two differ for
   * exactly the legacy rows the dual-read path exists to support. Use this
   * field, never `chat_rooms.id`, to address a room.
   *
   * Optional because providers and test fixtures construct contexts directly;
   * production `AppRuntime` resolves and attaches it before the message is
   * admitted to the inbox.
   */
  roomKey?: string;

  /**
   * Tool names that must not run for this message, whatever the room's config
   * allows. Used by scheduled agent runs, where nobody is present to approve a
   * destructive action.
   */
  deniedToolNames?: readonly string[];

  senderId: string;
  senderName: string;
  text: string;
  isGroup: boolean;
  mentionedIds?: string[];

  /**
   * True if the bot itself was explicitly mentioned in the message.
   * Providers must calculate this based on the platform-specific mention syntax/IDs.
   */
  isBotMentioned: boolean;

  /**
   * Whether the sender has a linked media-service account, resolved once per
   * turn by the agent. Tools that list other tools read it directly instead of
   * performing their own lookup. Undefined means "not resolved", which the
   * access predicate treats as "do not hide" — the tool's own check still runs.
   */
  hasBinding?: boolean;

  /**
   * Phone-number JID of the sender (e.g. `6281234567890@s.whatsapp.net`).
   * Present on WhatsApp when the senderId is a LID.
   * Used by AuthService to match `BOT_OWNER_JID` and DB role entries.
   */
  senderPn?: string;

  /**
   * Unix timestamp (ms) of when the message was received by the bot.
   * Used by PingTool to calculate round-trip latency.
   * Populated by providers before emitting the message event.
   */
  receivedAt?: number;

  /**
   * The active language for this chat room ('en' | 'id'). Populated by the agent
   * before invoking tools so that responses can be localized.  Defaults to 'en'.
   */
  language?: string;

  /**
   * Canonical Baileys message type, e.g. 'imageMessage', 'audioMessage', 'conversation'.
   * viewOnce messages are unwrapped to their inner type.
   */
  messageType: string;

  /**
   * True if the message contains an image, video, audio, or document
   */
  hasMedia: boolean;

  /**
   * V7.2 Local cached path of the downloaded media (if applicable)
   */
  mediaPath?: string;

  /**
   * V7.2 Mime type of the media (if applicable)
   */
  mimeType?: string;

  /**
   * A Promise that resolves once lazy media acquisition has completed.
   * Merely constructing a context does not start provider downloads.
   */
  mediaReady: Promise<void>;

  mediaAttachments?: MediaAttachmentDescriptor[];

  selectedAttachmentId?: string;

  selectMediaAttachment?(attachmentId: string): Promise<MediaAttachmentDescriptor>;

  getMediaAttachment?(attachmentId: string): MediaAttachmentDescriptor | undefined;

  /**
   * If this message is a reply to another message, this contains the quoted message context
   */
  quoted?: {
    /** Canonical Baileys message type of the quoted message */
    messageType: string;
    /** Multi-source text: text || caption || contentText || selectedDisplayText || title */
    body: string;
    /** Retained for backwards-compat — same as body */
    text: string;
    senderId: string;
    hasMedia: boolean;
    stanzaId?: string;
    mediaPath?: string;
    mimeType?: string;
    rawMessage: RawProviderMessage;
  };

  /**
   * V7.4 Unique identifier of the message from the provider system
   */
  messageId: string;

  /**
   * Send a text message back to the same chat.
   * @param options  Optional {@link ReplyOptions} — e.g. `{ mentions: ['628xxx@s.whatsapp.net'] }`
   */
  reply(text: string, options?: ReplyOptions): Promise<void>;

  /**
   * Show a "typing..." indicator in the chat (composing presence).
   * On WhatsApp this shows "typing..." under the bot's name.
   * On Discord this shows "Bot is typing..." in the channel.
   */
  sendTyping(): Promise<void>;

  /**
   * Clear the typing indicator. Optional: Discord/Telegram expire it on
   * their own, WhatsApp needs an explicit `paused` presence update.
   */
  stopTyping?(): Promise<void>;

  /**
   * Send a text message and return a key/handle that can be used with `editMessage`.
   * Used for streaming responses — send an initial message, then edit it as chunks arrive.
   * Optional: a synthetic context (a scheduled run, a test double) may have no
   * editable message surface at all, and every caller already treats it as a
   * capability (`typeof ctx.sendMessage === 'function'`).
   * @param options  Optional {@link ReplyOptions} — e.g. `{ mentions: ['628xxx@s.whatsapp.net'] }`
   */
  sendMessage?(text: string, options?: ReplyOptions): Promise<unknown>;
  sendToChat?(chatId: string, text: string, options?: ReplyOptions): Promise<unknown>;

  /**
   * Edit a previously sent message by its key/handle.
   * The key is obtained from `sendMessage()`. Used for streaming response updates.
   */
  editMessage?(key: unknown, text: string): Promise<void>;

  /**
   * React to the message with an emoji (if supported by platform)
   */
  react(emoji: string): Promise<void>;

  /**
   * Download the media buffer from the current OR quoted message (if applicable).
   * Prefer using mediaReady + mediaPath when possible to avoid re-downloading.
   */
  downloadMedia(attachmentId?: string): Promise<Buffer | null>;

  /**
   * Send a binary media file back to the same chat (image, audio, video, document).
   * For WhatsApp stickers, use sendSticker instead.
   * When `options.path` is set, the provider reads from disk to avoid buffering.
   * The legacy `sendMedia(buffer, options)` form is still supported.
   */
  sendMedia(bufferOrOptions: SendMediaInput, options?: SendMediaOptions): Promise<void>;

  /**
   * Send a composed webp sticker natively back to the current chat
   */
  sendSticker(buffer: Buffer): Promise<void>;

  /**
   * Delete a message. Defaults to the current incoming message if no key is provided.
   * On WhatsApp, only the bot's own messages can be deleted for everyone.
   */
  deleteMessage(key?: unknown): Promise<void>;

  /**
   * Forward the current message to another chat JID / channel ID.
   * If `text` is provided, send that text to the target instead of forwarding the current message.
   */
  forwardMessage(targetJid: string, text?: string): Promise<void>;

  /**
   * Action methods for Group Administration
   */
  updateGroupParticipants?: (action: 'add' | 'remove' | 'promote' | 'demote', userIds: string[]) => Promise<void>;

  /**
   * Get the invite link for the current group.
   * Only available in group chats where the bot is an admin.
   */
  getGroupInviteLink?: (chatId: string) => Promise<string>;

  /**
   * Change group settings (e.g., who can send messages).
   * @param chatId  The group chat ID.
   * @param setting 'announcement' (admins only) | 'not_announcement' (everyone)
   */
  setGroupSettings?: (chatId: string, setting: 'announcement' | 'not_announcement') => Promise<void>;

  /**
   * Make the bot leave the current group chat.
   * Only available in group chats.
   */
  leaveGroup?: () => Promise<void>;

  /**
   * Check if the sender has the required permissions.
   * Accepts any role name string (e.g. 'user', 'premium', 'admin', 'owner').
   */
  checkPermissions(required: string): Promise<boolean>;

  /**
   * Resolve the full set of roles the sender holds in this context.
   * Returns an array of role names (always includes 'user').
   * Implementations should cache the result for the lifetime of this context.
   */
  resolveRoles(): Promise<string[]>;

  /**
   * The raw original message metadata/object from the provider.
   * Useful for provider-specific edge cases.
   *
   * Nullable: the scheduled-task path builds a synthetic context with no
   * provider message behind it, and forcing that through a non-null type
   * required a double cast that defeated the type checker at every call site.
   */
  rawMessage: RawProviderMessage | null;

  signal?: AbortSignal;
}
