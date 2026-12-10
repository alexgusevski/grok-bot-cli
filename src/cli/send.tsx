import { Agent, agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import {
  grokSendOperation,
  assertManagedSendOptions,
  routeFields,
  relayResultSchema,
} from '../core/relay/routes.js';
import { buildEnvelope, withEnvelopeHeader } from '../core/codex-bridge.js';
import { envCodexThreadId, withCodexSender } from '../core/sender-prefix.js';
import { outcomeFromError } from '../core/codex/contract.js';
import { saveHistory } from '../core/history.js';
import { assertBatchId, recordSent, safeSend, sentBatchIds, withBatchHeader } from '../core/batch.js';
import {
  backendFlagsSchema,
  failureDocumentSchema,
  openBackendFromInput,
} from './_shared.js';

export const config = {
  // Gateway calls may take up to GROK_BOT_GATEWAY_TIMEOUT_MS (180 s) while the box wakes.
  render: { maxElapsedMs: 900000 },
  description: 'Send a message to a Grok Bot bot or group by name or id.',
  exitCode: 'result',
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      replyMode: { type: 'string', enum: ['auto', 'manual'] },
      codexThreadId: { type: 'string' },
      bindingId: { type: 'string' },
      expectedCwd: { type: 'string' },
      requestId: { type: 'string' },
      correlationId: {
        description: 'Stable correlation id for multi-hop replies',
        type: 'string',
      },
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      batch: { description: 'Batch id: prepends "BATCH <id> · …ignore this copy", records it in ~/.grok-bot-cli/sent.jsonl, refuses a repeat, and on 503/timeout checks the thread before resending (max 40 min)', type: 'string' },
      envelope: { description: 'Prepend the [gbot …] header', type: 'boolean' },
      force: { description: 'With --batch: send even if this batch id was already sent', type: 'boolean' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      historyDir: {
        description: 'Directory containing history.jsonl',
        type: 'string',
      },
      hop: {
        description: 'Hop count; refused at GROK_BOT_MAX_HOPS',
        type: 'number',
      },
      message: { items: { type: 'string' }, type: 'array' },
      noHistory: {
        description: 'Skip local history for this command',
        type: 'boolean',
      },
      replyTo: {
        description: 'Prior message id this send replies to',
        type: 'string',
      },
      target: { type: 'string' },
    },
    required: ['target', 'message'],
    type: 'object',
  },
  positionals: ['target', 'message'],
} satisfies CliRouteConfig;

export const inputSchema = backendFlagsSchema
  .extend({
    ...routeFields,
    replyMode: z.enum(['auto', 'manual']).optional(),
    correlationId: z.string().min(1).optional(),
    batch: z.string().min(1).optional(),
    envelope: z.boolean().default(false),
    force: z.boolean().default(false),
    historyDir: z.string().min(1).optional(),
    hop: z.number().int().min(0).optional(),
    message: z.array(z.string()).min(1),
    noHistory: z.boolean().default(false),
    replyTo: z.string().min(1).optional(),
    target: z.string().min(1),
  })
  .strict();

const receiptSchema = z
  .object({
    correlationId: z.string(),
    delivery: z.enum(['accepted', 'unknown']),
    envelopeId: z.string(),
    batch: z.string().optional(),
    confirmedBy: z.enum(['send', 'thread']).optional(),
    exitCode: z.literal(0),
    hop: z.number().int().min(0),
    id: z.string(),
    kind: z.enum(['bot', 'group']),
    maxHops: z.number().int().min(0),
    messageId: z.string().optional(),
    name: z.string(),
    replyTo: z.string().optional(),
    result: z.record(z.string(), z.json()),
  })
  .strict();

// Refusals and gateway failures are the same flat document `codex send` emits.
export const resultSchema = z.union([
  receiptSchema,
  failureDocumentSchema,
  relayResultSchema,
]);

const deliver = async (
  input: z.infer<typeof inputSchema>,
): Promise<z.infer<typeof receiptSchema>> => {
  const envelope = buildEnvelope({
    correlationId: input.correlationId,
    envelope: input.envelope,
    hop: input.hop,
    replyTo: input.replyTo,
  });
  const batch = input.batch === undefined ? undefined : assertBatchId(input.batch);
  if (batch !== undefined && !input.force && sentBatchIds().has(batch)) {
    throw Error(`Batch ${batch} was already sent (see ~/.grok-bot-cli/sent.jsonl). Use a new batch id, or --force.`);
  }
  const typed = input.message.join(' ').trim();
  const message = batch === undefined ? typed : withBatchHeader(typed, batch);
  const backend = await openBackendFromInput(input);
  // Inside a Codex terminal ($CODEX_THREAD_ID is set) say which thread is asking and how to answer.
  const body = withCodexSender(withEnvelopeHeader(message, envelope), {
    threadId: envCodexThreadId(),
    cwd: input.expectedCwd ?? process.cwd(),
  });
  let out: Awaited<ReturnType<typeof backend.send>>;
  let confirmedBy: 'send' | 'thread' | undefined;
  if (batch === undefined) {
    out = await backend.send(input.target, body);
  } else {
    // Never resend blind: after a 503/timeout, look for the batch id in the thread first.
    let seen: Awaited<ReturnType<typeof backend.transcript>> | undefined;
    const sent = await safeSend({
      id: batch,
      send: () => backend.send(input.target, body),
      readThread: async () => (seen = await backend.transcript(input.target, 40)).transcript,
      signal: undefined,
    });
    confirmedBy = sent.confirmedBy as 'send' | 'thread';
    out = sent.out ?? { target: seen!.target, result: {}, delivery: 'accepted' };
    recordSent({ batch, target: out.target.id, name: out.target.name, confirmedBy, ...(typeof out.messageId === 'string' ? { messageId: out.messageId } : {}) });
  }
  saveHistory(out, {
    dir: input.historyDir,
    disabled: input.noHistory,
    event: 'send',
    prompt: message,
  });
  return {
    id: out.target.id,
    name: out.target.name,
    kind: out.target.isGroup ? ('group' as const) : ('bot' as const),
    result: out.result,
    delivery:
      out.delivery === 'accepted'
        ? ('accepted' as const)
        : ('unknown' as const),
    ...(typeof out.messageId === 'string' ? { messageId: out.messageId } : {}),
    ...(batch === undefined ? {} : { batch, confirmedBy }),
    envelopeId: envelope.messageId,
    correlationId: envelope.correlationId,
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    hop: envelope.hop,
    maxHops: envelope.maxHops,
    exitCode: 0 as const,
  };
};

export default async function send({
  input,
}: CliRouteProps<typeof inputSchema>) {
  let value:
    z.infer<typeof receiptSchema> | z.infer<typeof failureDocumentSchema>;
  try {
    if (input.replyMode === 'auto' || input.codexThreadId || input.bindingId) {
      if (input.batch !== undefined) throw Error('--batch works with plain sends only, not automatic routes');
      assertManagedSendOptions(input);
      if (input.files)
        throw Error('Automatic routes require the gateway backend');
      const out = await grokSendOperation(
        {
          target: input.target,
          message: input.message.join(' ').trim(),
          replyMode: input.replyMode ?? 'auto',
          codexThreadId: input.codexThreadId,
          bindingId: input.bindingId,
          expectedCwd: input.expectedCwd,
          requestId: input.requestId,
          hop: input.hop,
          correlationId: input.correlationId,
        },
        await agent(),
      );
      return (
        <Agent.Result
          value={{ ...out, exitCode: out.delivery === 'rejected' ? 1 : 0 }}
        >
          <Agent.Text>{`Delivery ${out.delivery}; inspect codex bridge status for automatic reply delivery.`}</Agent.Text>
        </Agent.Result>
      );
    }
    value = await deliver(input);
  } catch (error) {
    value = outcomeFromError(error);
  }
  const text =
    value.exitCode === 0
      ? `Sent to ${value.kind} ${value.name} (${value.id})${value.messageId ? ` message ${value.messageId}` : ''}; envelope ${value.envelopeId}`
      : value.error;
  return (
    <Agent.Result value={value}>
      <Agent.Text>{text}</Agent.Text>
    </Agent.Result>
  );
}
