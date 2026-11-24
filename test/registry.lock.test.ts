import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { runMutatingTool, resetToolRateLimits, ToolAdmissionError } from '../src/tools/registry';
import type { BaseTool } from '../src/tools/BaseTool';
import type { MessageContext } from '../src/core/MessageContext';

describe('runMutatingTool lock recovery', () => {
  const originalLimit = process.env.TOOL_MUTATION_COST_LIMIT;

  beforeEach(() => resetToolRateLimits());
  afterEach(() => {
    if (originalLimit === undefined) delete process.env.TOOL_MUTATION_COST_LIMIT;
    else process.env.TOOL_MUTATION_COST_LIMIT = originalLimit;
  });

  test('releases the per-key lock after a rejected task', async () => {
    const tool = {
      name: 'lock_recovery_test_tool',
      cost: 1,
      metadata: { access: { mutability: 'local-write' } },
    } as unknown as BaseTool;
    const ctx = { senderId: 'lock-user' } as unknown as MessageContext;

    await expect(runMutatingTool(tool, ctx, async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');

    const result = await runMutatingTool(tool, ctx, async () => 'ok');
    expect(result).toBe('ok');
  });

  test('a rate-limit refusal is a typed admission error, not a generic one', async () => {
    // A bare Error here made the slash path render "internal error" and the
    // model path receive a raw English sentence.
    process.env.TOOL_MUTATION_COST_LIMIT = '1';
    resetToolRateLimits();
    const tool = {
      name: 'admission_test_tool',
      cost: 2,
      metadata: { access: { mutability: 'external-mutation' } },
    } as unknown as BaseTool;
    const ctx = { senderId: 'admission-user' } as unknown as MessageContext;

    await expect(runMutatingTool(tool, ctx, async () => 'ok')).rejects.toBeInstanceOf(ToolAdmissionError);
  });
});
