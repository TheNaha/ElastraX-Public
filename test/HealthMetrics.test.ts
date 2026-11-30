import { describe, test, expect } from 'bun:test';

import { HealthMetricsCollector, MAX_TRACKED_MODELS, OTHER_MODEL_KEY } from '../src/utils/HealthMetrics';
import type { MetricsSnapshot } from '../src/utils/HealthMetrics';

describe('HealthMetrics', () => {
  const healthMetrics = new HealthMetricsCollector();

  test('getMetrics returns proper MetricsSnapshot structure', () => {
    const m: MetricsSnapshot = healthMetrics.getMetrics();
    expect(m).toHaveProperty('uptime');
    expect(m).toHaveProperty('messages');
    expect(m).toHaveProperty('llm');
    expect(m).toHaveProperty('providers');
    expect(m).toHaveProperty('tools');
    expect(m).toHaveProperty('queue');
    expect(typeof m.messages.received).toBe('number');
    expect(typeof m.messages.processed).toBe('number');
    expect(typeof m.messages.errors).toBe('number');
  });

  test('recordMessageReceived increments counter', () => {
    const before = healthMetrics.getMetrics().messages.received;
    healthMetrics.recordMessageReceived();
    healthMetrics.recordMessageReceived();
    healthMetrics.recordMessageReceived();
    const after = healthMetrics.getMetrics().messages.received;
    expect(after - before).toBe(3);
  });

  test('recordMessageProcessed increments counter', () => {
    const before = healthMetrics.getMetrics().messages.processed;
    healthMetrics.recordMessageProcessed();
    const after = healthMetrics.getMetrics().messages.processed;
    expect(after - before).toBe(1);
  });

  test('recordMessageError increments counter', () => {
    const before = healthMetrics.getMetrics().messages.errors;
    healthMetrics.recordMessageError();
    const after = healthMetrics.getMetrics().messages.errors;
    expect(after - before).toBe(1);
  });

  test('recordLLMRequest increments llm.requests and tracks provider', () => {
    const before = healthMetrics.getMetrics().llm.requests;
    healthMetrics.recordLLMRequest('test-provider', 200, true);
    const after = healthMetrics.getMetrics();
    expect(after.llm.requests - before).toBe(1);
    expect(after.providers['test-provider']).toBeDefined();
    expect(after.providers['test-provider'].success).toBeGreaterThanOrEqual(1);
  });

  test('recordLLMRequest with failure increments failures', () => {
    const before = healthMetrics.getMetrics().llm.failures;
    healthMetrics.recordLLMRequest('fail-provider', 500, false);
    const after = healthMetrics.getMetrics();
    expect(after.llm.failures - before).toBe(1);
    expect(after.providers['fail-provider'].failures).toBeGreaterThanOrEqual(1);
  });

  test('failed llm requests are included in latency percentiles', () => {
    const isolated = new HealthMetricsCollector();
    isolated.recordLLMRequest('ok-provider', 200, true);
    isolated.recordLLMRequest('fail-provider', 2000, false);

    const metrics = isolated.getMetrics();
    // A timeout is the slowest request there is; dropping failures from the
    // window meant p95/p99 never showed the spike an alert is meant to catch.
    expect(metrics.llm.latencyP50).toBe(200);
    expect(metrics.llm.latencyP95).toBe(2000);
  });

  test('recordToolInvocation increments tool counter', () => {
    healthMetrics.recordToolInvocation('test_tool');
    const m = healthMetrics.getMetrics();
    expect(m.tools['test_tool'].invocations).toBeGreaterThanOrEqual(1);
  });

  test('recordToolError increments tool error counter', () => {
    const before = healthMetrics.getMetrics().tools['test_tool']?.errors || 0;
    healthMetrics.recordToolError('test_tool');
    const after = healthMetrics.getMetrics().tools['test_tool'].errors;
    expect(after - before).toBe(1);
  });

  test('recordToolDuration tracks tool execution latency', () => {
    healthMetrics.recordToolDuration('test_tool', 100);
    healthMetrics.recordToolDuration('test_tool', 200);
    healthMetrics.recordToolDuration('test_tool', 300);
    const m = healthMetrics.getMetrics();
    expect(m.tools['test_tool'].durationP50).toBe(200);
  });

  test('recordTokenUsage tracks prompt, completion, and total tokens', () => {
    healthMetrics.recordTokenUsage('test_model', 10, 20, 35);
    const m = healthMetrics.getMetrics();
    expect(m.tokens['test_model'].prompt).toBeGreaterThanOrEqual(10);
    expect(m.tokens['test_model'].completion).toBeGreaterThanOrEqual(20);
    expect(m.tokens['test_model'].total).toBeGreaterThanOrEqual(35);
    expect(healthMetrics.getPrometheusMetrics()).toContain('type="total"');
  });

  test('recordTokenUsage caps the number of tracked model series', () => {
    const capped = new HealthMetricsCollector();
    const overflow = 10;
    for (let index = 0; index < MAX_TRACKED_MODELS + overflow; index++) {
      // One provider-supplied name per request, the pathological case.
      capped.recordTokenUsage(`model-${index}`, 1, 1, 2);
    }
    const m = capped.getMetrics();
    expect(Object.keys(m.tokens)).toHaveLength(MAX_TRACKED_MODELS + 1);
    // The overflow is folded, not dropped: totals still add up.
    expect(m.tokens[OTHER_MODEL_KEY]?.total).toBe(overflow * 2);
    expect(m.tokens['model-0']?.total).toBe(2);
    const text = capped.getPrometheusMetrics();
    expect(text).toContain(`elastrax_tokens_total{model="${OTHER_MODEL_KEY}",type="total"} ${overflow * 2}`);
  });

  test('recordMessageDuration tracks message processing latency', () => {
    healthMetrics.recordMessageDuration(150);
    const m = healthMetrics.getMetrics();
    expect(m.messageDuration.latencyP50).toBeGreaterThan(0);
  });

  test('percentile calculation with multiple latencies', () => {
    // Record enough latencies to test percentiles
    for (let i = 1; i <= 100; i++) {
      healthMetrics.recordLLMRequest('perc-provider', i * 10, true);
    }
    const m = healthMetrics.getMetrics();
    expect(m.llm.latencyP50).toBeGreaterThan(0);
    expect(m.llm.latencyP95).toBeGreaterThan(m.llm.latencyP50);
    expect(m.llm.latencyP99).toBeGreaterThanOrEqual(m.llm.latencyP95);
  });

  test('getPrometheusMetrics returns properly formatted text', () => {
    const text = healthMetrics.getPrometheusMetrics();
    expect(typeof text).toBe('string');
    expect(text).toContain('elastrax_uptime_seconds');
    expect(text).toContain('elastrax_messages_total');
    expect(text).toContain('elastrax_llm_requests_total');
    expect(text).toContain('elastrax_llm_latency_ms');
    expect(text).toContain('elastrax_queue_rooms');
    expect(text).toContain('# HELP');
    expect(text).toContain('# TYPE');
  });

  test('escapes quotes and backslashes in label values', () => {
    healthMetrics.recordTokenUsage('model"with\\quote', 1, 1, 2);
    const text = healthMetrics.getPrometheusMetrics();
    // An unescaped quote here would terminate the label and make the whole
    // scrape invalid.
    expect(text).toContain('model="model\\"with\\\\quote"');
    const badLine = text.split('\n').find(line => line.includes('elastrax_tokens_total{model="model"'));
    expect(badLine).toBeUndefined();
  });

  test('registerQueueStats integrates queue data into metrics', () => {
    healthMetrics.registerQueueStats(() => ({
      totalRooms: 5,
      totalPending: 10,
      totalRunning: 2,
    }));
    const m = healthMetrics.getMetrics();
    expect(m.queue.totalRooms).toBe(5);
    expect(m.queue.totalPending).toBe(10);
    expect(m.queue.totalRunning).toBe(2);
  });
});
