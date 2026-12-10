import { Agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import { assertBatchId, oneLineError, waitForBatch, WAIT_TIMEOUT_EXIT } from '../core/batch.js';
import { entryText } from '../core/transcript.js';
import { backendFlagsSchema, openBackendFromInput } from './_shared.js';

export const config = {
  description:
    'Block until a bot replies to a batch: polls the thread with backoff (60 s to 5 min), retries 404/503/timeouts, prints only the first reply after the message that contains the batch id. Exit 8 on timeout.',
  exitCode: 'result',
  render: { maxElapsedMs: 86400000 },
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      batch: { description: 'Batch id the sent message contains', type: 'string' },
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      firstDelay: { description: 'Wait this long before the first check, e.g. 10m (default 0)', type: 'string' },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      limit: { default: 40, description: 'Thread entries read per check (1-200)', type: 'number' },
      target: { type: 'string' },
      timeout: { default: '6h', description: 'Give up after this long: 90s, 30m, 6h (max 23h)', type: 'string' },
    },
    required: ['target', 'batch'],
    type: 'object',
  },
  positionals: ['target'],
} satisfies CliRouteConfig;

const DURATION = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/;
export const parseDuration = (text: string): number => {
  const match = DURATION.exec(text.trim());
  if (!match) throw new Error(`Bad duration "${text}". Use 90s, 30m or 6h.`);
  const unit = { ms: 1, s: 1000, m: 60000, h: 3600000 }[(match[2] ?? 's') as 'ms' | 's' | 'm' | 'h'];
  return Math.round(Number(match[1]) * unit);
};

const duration = (max: number) =>
  z.string().refine((text) => {
    try {
      const ms = parseDuration(text);
      return ms >= 0 && ms <= max;
    } catch {
      return false;
    }
  }, 'Use a duration such as 90s, 30m or 6h (max 23h)');

export const inputSchema = backendFlagsSchema
  .extend({
    batch: z.string().min(1),
    firstDelay: duration(23 * 3600000).optional(),
    limit: z.number().int().min(1).max(200).default(40),
    target: z.string().min(1),
    timeout: duration(23 * 3600000).default('6h'),
  })
  .strict();

export const resultSchema = z
  .object({
    batch: z.string(),
    checks: z.number().int().min(0).optional(),
    error: z.string().optional(),
    exitCode: z.number().int().min(0).max(255),
    reply: z.string().optional(),
    replyId: z.string().optional(),
    status: z.enum(['reply', 'timeout', 'error']),
  })
  .strict();

export default async function wait({ input, signal }: CliRouteProps<typeof inputSchema>) {
  let value: z.infer<typeof resultSchema>;
  let text: string;
  try {
    const batch = assertBatchId(input.batch);
    const backend = await openBackendFromInput(input);
    const out = await waitForBatch({
      id: batch,
      timeoutMs: parseDuration(input.timeout),
      firstDelayMs: input.firstDelay ? parseDuration(input.firstDelay) : 0,
      readThread: async () => (await backend.transcript(input.target, input.limit)).transcript,
      signal,
    });
    if (out.status === 'reply') {
      const reply = entryText(out.entry);
      value = { batch, status: 'reply', reply, ...(out.entry?.id ? { replyId: String(out.entry.id) } : {}), checks: out.checks, exitCode: 0 };
      text = reply;
    } else {
      const why = out.lastError ? `; last error: ${oneLineError(out.lastError)}` : '';
      text = `timeout: no reply to batch ${batch} after ${input.timeout} (${out.checks} checks${why})`;
      value = { batch, status: 'timeout', checks: out.checks, error: text, exitCode: WAIT_TIMEOUT_EXIT };
    }
  } catch (error) {
    text = `error: ${oneLineError(error)}`;
    value = { batch: String(input.batch), status: 'error', error: text, exitCode: 1 };
  }
  return (
    <Agent.Result value={value}>
      <Agent.Text>{text}</Agent.Text>
    </Agent.Result>
  );
}
