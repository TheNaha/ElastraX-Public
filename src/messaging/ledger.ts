/**
 * @file src/messaging/ledger.ts
 * @description Shared retry policy for the inbox/outbox ledgers.
 *
 * Both ledgers dead-letter after the same number of attempts; defining the
 * cap twice meant the counts could silently diverge, so inbox rows
 * exhausted on a different schedule than outbox rows with no signal.
 * The `fail()` bodies themselves stay per-service: their state SQL differs
 * (`processing` vs `leased`) and the outbox carries an extra not-owned
 * warning, so a generic helper would need a table fragment for two callers.
 */

/** Attempts before a ledger row dead-letters. Shared by inbox and outbox. */
export const LEDGER_MAX_ATTEMPTS = 5;
/** Base delay for ledger retry backoff (`exponentialBackoff` baseMs). */
export const LEDGER_BASE_BACKOFF_MS = 5_000;
