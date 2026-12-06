/**
 * @file src/providers/pairingRegistry.ts
 * @description Live pairing-capable provider lookup for tools.
 *
 * Tools only receive a `MessageContext`, which deliberately carries no
 * provider handle. The WhatsApp pairing tool needs the live socket's QR /
 * pairing-code surface, so `AppRuntime` registers the pairing-capable
 * provider here at boot (and unregisters it on stop), mirroring the sender
 * registration the scheduler and webhook server already use.
 */
import type { PairingProvider } from './BotProvider';

let current: PairingProvider | null = null;

export function registerPairingProvider(provider: PairingProvider | null): void {
  current = provider;
}

export function getPairingProvider(): PairingProvider | null {
  return current;
}

/** Test seam: reset between cases. */
export function resetPairingProvider(): void {
  current = null;
}
