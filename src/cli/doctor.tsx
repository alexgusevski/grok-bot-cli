import { Agent } from '@agent-bundle/runtime';
import type { CliRouteConfig, CliRouteProps } from 'agent-bundle';
import { z } from 'zod';

import { hasGrokBotAppCredentials, inspectGrokBotGatewaySession } from '../core/app-session.js';
import { hasGatewayAuth } from '../core/gateway.js';
import {
  defaultCandidateRoots,
  looksLikeAgentsRoot,
  resolveAgentsRoot,
  StoreError,
} from '../core/store.js';
import { backendFlagsSchema, openBackendFromInput } from './_shared.js';
import { oneLineError } from '../core/batch.js';

export const config = {
  // Gateway calls may take up to GROK_BOT_GATEWAY_TIMEOUT_MS (180 s) while the box wakes.
  render: { maxElapsedMs: 900000 },
  description: 'Show which agents root and auth sources gbot can see. --quiet does one live roster call and prints `ok` or `down: <reason>`.',
  exitCode: 'result',
  inputJsonSchema: {
    additionalProperties: false,
    properties: {
      dir: { description: 'Agents directory for --files mode', type: 'string' },
      files: { description: 'Force the on-disk agents store', type: 'boolean' },
      gateway: { description: 'Force the live gateway', type: 'boolean' },
      quiet: { description: 'One live check; print `ok` or `down: <reason>` (exit 1 when down)', type: 'boolean' },
    },
    type: 'object',
  },
} satisfies CliRouteConfig;

export const inputSchema = backendFlagsSchema.extend({ quiet: z.boolean().default(false) }).strict();
const quietSchema = z.object({
  bots: z.number().int().min(0).optional(),
  exitCode: z.union([z.literal(0), z.literal(1)]),
  reason: z.string().optional(),
  status: z.enum(['ok', 'down']),
}).strict();
const reportSchema = z.object({
  candidates: z.array(z.string()),
  found: z.array(z.string()),
  gatewayAuthPresent: z.boolean(),
  grokBotAppSession: z.record(z.string(), z.json()),
  note: z.string(),
  exitCode: z.literal(0),
  resolved: z.string().nullable(),
}).strict();
export const resultSchema = z.union([reportSchema, quietSchema]);

const quietCheck = async (input: z.infer<typeof inputSchema>) => {
  let value: z.infer<typeof quietSchema>;
  try {
    const backend = await openBackendFromInput({ ...input, gateway: input.files ? input.gateway : true });
    const bots = (await backend.list()).length;
    value = { status: 'ok', bots, exitCode: 0 };
  } catch (error) {
    value = { status: 'down', reason: oneLineError(error), exitCode: 1 };
  }
  return (
    <Agent.Result value={value}>
      <Agent.Text>{value.status === 'ok' ? 'ok' : `down: ${value.reason}`}</Agent.Text>
    </Agent.Result>
  );
};

export default async function doctor({ input }: CliRouteProps<typeof inputSchema>) {
  if (input.quiet) return quietCheck(input);
  const candidates = defaultCandidateRoots().filter((c): c is string => typeof c === 'string');
  const found = candidates.filter(looksLikeAgentsRoot);
  let resolved: string | null = null;
  try {
    resolved = resolveAgentsRoot(input.dir);
  } catch (err) {
    if (!(err instanceof StoreError)) throw err;
  }
  const note = 'Live roster is on the box. A missing cached route can reconnect through the active Grok Bot account.';
  const gatewayAuthPresent = hasGatewayAuth();
  const grokBotAppSession = inspectGrokBotGatewaySession();
  const sessionJson = {
    present: grokBotAppSession.present,
    usable: grokBotAppSession.usable,
    ...(grokBotAppSession.error === undefined ? {} : { error: grokBotAppSession.error }),
    ...('code' in grokBotAppSession && grokBotAppSession.code != null
      ? { code: grokBotAppSession.code }
      : {}),
  };
  const value = { resolved, found, candidates, gatewayAuthPresent, grokBotAppSession: sessionJson, note, exitCode: 0 as const };
  const sessionLine = grokBotAppSession.usable
    ? 'Grok Bot app session: usable'
    : grokBotAppSession.present
    ? `Grok Bot app session: present but unusable: ${grokBotAppSession.error}`
    : 'Grok Bot app session: not found';
  const text = [
    `resolved: ${resolved ?? '(none)'}`,
    `gateway auth: ${gatewayAuthPresent ? 'present' : 'no'}`,
    sessionLine,
    `Grok Bot active account credentials: ${hasGrokBotAppCredentials() ? 'present' : 'not found'}`,
    'found:',
    found.length ? found.map((p) => `  ${p}`).join('\n') : '  (none)',
    'candidates:',
    ...candidates.map((c) => `  ${c}`),
    note,
  ].join('\n');
  return (
    <Agent.Result value={value}>
      <Agent.Text>{text}</Agent.Text>
    </Agent.Result>
  );
}
