import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { loadConfig } from '../config.js';
import { LIMITS, optionSchema, slugSchema } from '../core/schema.js';
import { HubClient } from '../hub/client.js';
import { DECISION_VERSION } from '../hub/decision-channel.js';
import { BUILD, PROTOCOL_VERSION } from '../hub/protocol.js';
import { answers, ensureHub } from '../hub/spawn.js';
import { branchId, Delivery, startBranch } from './delivery.js';
import type { Context, Host } from './host.js';
import { terminal } from './terminal.js';

const question = z.strictObject({
  title: z.string().trim().min(1).max(LIMITS.title),
  background: z.string().trim().min(1).max(LIMITS.background),
  blockedWork: z.string().trim().min(1).max(LIMITS.impact),
  kind: z.enum(['single_choice', 'multi_choice', 'question']).default('single_choice'),
  options: z.array(optionSchema).min(LIMITS.minOptions).max(LIMITS.maxOptions).optional(),
  allowOther: z.boolean().optional(),
  independentWork: z.string().trim().min(1).max(LIMITS.background).optional(),
  recommendation: z.string().max(LIMITS.recommendation).optional(),
});
const action = z
  .strictObject({ id: slugSchema, revision: slugSchema, reply: z.string().trim().min(1) })
  .or(z.strictObject({ id: slugSchema, revision: slugSchema, withdraw: z.literal(true) }));
const policy = `Use ask_async for decisions instead of blocking the session. Post one card per independent decision.
Name exactly what waits and identify independent work when available. Continue authorized work until only blocked work remains.
Do not poll or ask twice. If the hub is unavailable, report the outage and keep dependent work blocked.
Only an asyncPrompts decision releases its named work. Reply to clarifications with question_update using the card ID and revision.
Silence, defaults, recommendations and withdrawal are not answers. Keep tool approvals separate.`;
const supported = (ctx: Context) => ctx.mode === 'tui' && ctx.hasUI && ctx.agent.kind === 'main';
const deadline = (signal?: AbortSignal) => {
  const timeout = AbortSignal.timeout(10_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

async function open(
  ctx: Context,
  delivery: Delivery,
  life: AbortSignal,
  disconnected: (socket: string) => void,
) {
  const config = loadConfig(process.env, ctx.cwd);
  const socket = await ensureHub(config.home);
  life.throwIfAborted();
  const client = new HubClient();
  await client.connect(socket);
  const close = () => client.close();
  life.addEventListener('abort', close, { once: true });
  client.onClose(() => {
    life.removeEventListener('abort', close);
    disconnected(socket);
  });
  client.onEvent(async (event) => {
    life.throwIfAborted();
    await delivery.accept(event);
  });
  const timer = setTimeout(close, 10_000);
  try {
    life.throwIfAborted();
    await client.hello({
      harness: 'omp',
      decisions: DECISION_VERSION,
      route: delivery.route,
      protocol: PROTOCOL_VERSION,
      ...(BUILD !== undefined && { build: BUILD }),
      sessionId: delivery.owner,
      cwd: ctx.cwd,
      roots: [ctx.cwd],
      pid: process.pid,
      parentPid: process.ppid,
      delivery: 'channel',
      sessionName: config.sessionName,
      allowOpen: config.openBrowser,
    });
    await delivery.reconcile(client, deadline(life));
    return client;
  } catch (error) {
    close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function showInbox(ctx: Context, client: HubClient, force: boolean) {
  const link = await client.inbox(force, deadline());
  if (typeof link === 'string') ctx.ui.notify(link, 'info');
}

export default function asyncPrompts(host: Host) {
  let active: { delivery: Delivery; life: AbortController; client: Promise<HubClient> } | undefined;
  function dispose() {
    const previous = active;
    active = undefined;
    previous?.life.abort();
    previous?.delivery.close();
  }
  function connect(ctx: Context) {
    if (!supported(ctx)) throw new Error('Use asyncPrompts in an interactive main OMP session.');
    if (active?.delivery.current()) return active.client;
    dispose();
    const branch = branchId(ctx) ?? startBranch(host);
    const delivery = new Delivery(host, ctx, branch);
    const life = new AbortController();
    let connected = false;
    const disconnected = async (socket?: string) => {
      if (active?.life !== life) return;
      const resume = connected && delivery.current() && supported(ctx);
      if (resume && socket) {
        // A live hub can close a superseded session. Do not seize it back.
        const live = await answers(socket).catch(() => true);
        if (active?.life !== life) return;
        dispose();
        if (
          !live &&
          supported(ctx) &&
          branchId(ctx) === branch &&
          ctx.sessionManager.getSessionId() === delivery.route[0]
        ) {
          void connect(ctx);
          return;
        }
      } else dispose();
      ctx.ui.notify(
        'asyncPrompts disconnected. Work that needs an answer must wait. Use /questions to reconnect.',
        'warning',
      );
    };
    const client: Promise<HubClient> = open(ctx, delivery, life.signal, disconnected);
    active = { delivery, life, client };
    void client.then(
      () => {
        connected = true;
      },
      () => disconnected(),
    );
    return client;
  }
  for (const event of [
    'session_start',
    'session_switch',
    'session_branch',
    'session_tree',
    'session_clear',
  ] as const) {
    host.on(event, (_, ctx) => {
      dispose();
      if (!supported(ctx) || !branchId(ctx)) return;
      if (event === 'session_tree' || event === 'session_branch' || event === 'session_clear') {
        startBranch(host);
        return;
      }
      void connect(ctx);
    });
  }
  host.on('session_shutdown', dispose);
  for (const event of ['message_end', 'turn_end', 'agent_end'] as const) {
    host.on(event, () => active?.delivery.observe());
  }
  host.on('before_agent_start', (event, ctx) =>
    supported(ctx) ? { systemPrompt: [...event.systemPrompt, policy] } : undefined,
  );
  host.registerTool({
    name: 'ask_async',
    label: 'Ask without waiting',
    approval: 'write',
    loadMode: 'essential',
    description:
      "Post one non-blocking decision. Use single_choice (default) or multi_choice with 2 to 20 options and consequences. Option ids use letters, digits, '.', '-' or '_'. Set allowOther for a custom choice. Use question without options for free text. Name blockedWork and any independentWork. Returns a pending ID, not an answer.",
    parameters: host.arktype({
      title: 'string',
      background: 'string',
      blockedWork: 'string',
      'recommendation?': 'string',
      'kind?': "'single_choice' | 'multi_choice' | 'question'",
      'options?': [{ id: 'string', label: 'string', 'description?': 'string' }, '[]'],
      'allowOther?': 'boolean',
      'independentWork?': 'string',
    }),
    async execute(_, input, signal, _update, ctx) {
      const { kind, options, allowOther, independentWork, ...questionData } = question.parse(input);
      const freeText = kind === 'question';
      if (freeText ? options || allowOther !== undefined : !options) {
        throw new Error(
          'Only choice cards take options. Supply at least two options for each choice card.',
        );
      }
      const client = await connect(ctx);
      const { id, revision } = await client.decision(
        {
          kind: 'post',
          form: {
            ...questionData,
            id: randomUUID(),
            fields: [
              {
                id: freeText ? 'answer' : 'choice',
                kind: freeText ? 'long_text' : kind,
                label: questionData.title,
                required: true,
                options,
                allowOther,
              },
            ],
          },
        },
        deadline(signal),
      );
      void showInbox(ctx, client, false).catch(() => {
        if (active?.delivery.current())
          ctx.ui.notify('Question saved. Use /questions web to open the inbox.', 'warning');
      });
      return {
        content: [
          {
            type: 'text',
            text: `Pending ${id}, revision ${revision}. No decision yet. Waiting: ${questionData.blockedWork} Continue independent work${independentWork ? `: ${independentWork}` : ''}. The user can open /questions.`,
          },
        ],
        details: { id, revision, blockedWork: questionData.blockedWork },
      };
    },
  });
  host.registerTool({
    name: 'question_update',
    label: 'Update a question',
    approval: 'write',
    loadMode: 'essential',
    description:
      'Reply to a clarification or withdraw an obsolete question. Use its id and revision. Neither action is a decision.',
    parameters: host.arktype({
      id: 'string',
      revision: 'string',
      'reply?': 'string',
      'withdraw?': 'boolean',
    }),
    async execute(_, input, signal, _update, ctx) {
      const update = action.parse(input);
      const client = await connect(ctx);
      const target = { itemId: update.id, revision: update.revision };
      await client.decision(
        'withdraw' in update
          ? { kind: 'withdraw', ...target }
          : { kind: 'reply', ...target, text: update.reply },
        deadline(signal),
      );
      return {
        content: [{ type: 'text', text: 'Question updated. No decision submitted.' }],
        details: { id: update.id },
      };
    },
  });
  host.registerCommand('questions', {
    description: 'Answer a pending question, or use /questions web to open the browser inbox.',
    async handler(args, ctx) {
      const opening = connect(ctx);
      const client = await opening;
      if (!active || active.client !== opening) throw new Error('The OMP session changed.');
      if (args.trim() === 'web') await showInbox(ctx, client, true);
      else await terminal(ctx, client, active.delivery);
    },
  });
}
