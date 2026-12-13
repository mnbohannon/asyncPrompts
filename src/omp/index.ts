import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { loadConfig } from '../config.js';
import { LIMITS, optionSchema, slugSchema } from '../core/schema.js';
import { HubClient } from '../hub/client.js';
import { DECISION_VERSION } from '../hub/decision-channel.js';
import { BUILD, PROTOCOL_VERSION } from '../hub/protocol.js';
import { ensureHub } from '../hub/spawn.js';
import { branchId, Delivery, startBranch } from './delivery.js';
import type { Context, Host } from './host.js';

const question = z.strictObject({
  title: z.string().trim().min(1).max(LIMITS.title),
  background: z.string().trim().min(1).max(LIMITS.background),
  blockedWork: z.string().trim().min(1).max(LIMITS.impact),
  options: z.array(optionSchema).min(LIMITS.minOptions).max(LIMITS.maxOptions),
  recommendation: z.string().max(LIMITS.recommendation).optional(),
});
const action = z
  .strictObject({ id: slugSchema, revision: slugSchema, reply: z.string().trim().min(1) })
  .or(z.strictObject({ id: slugSchema, revision: slugSchema, withdraw: z.literal(true) }));
const policy = `Use ask_async instead of a blocking question for independent choices. Name exactly what depends on each answer.
Continue all useful authorized independent work. Stop only when it runs out. Do not poll or ask twice.
Only an asyncPrompts decision answers the question. Reply to clarifications with question_update.
Silence, defaults, recommendations and withdrawal are not answers. Keep tool approvals separate.`;
const supported = (ctx: Context) => ctx.mode === 'tui' && ctx.hasUI && ctx.agent.kind === 'main';
const deadline = (signal?: AbortSignal) => {
  const timeout = AbortSignal.timeout(10_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

async function open(ctx: Context, delivery: Delivery, life: AbortSignal, disconnected: () => void) {
  const config = loadConfig(process.env, ctx.cwd);
  const socket = await ensureHub(config.home);
  life.throwIfAborted();
  const client = new HubClient();
  await client.connect(socket);
  const close = () => client.close();
  life.addEventListener('abort', close, { once: true });
  client.onClose(() => {
    life.removeEventListener('abort', close);
    disconnected();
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

async function terminal(ctx: Context, client: HubClient, delivery: Delivery) {
  const items = await client.questions(deadline());
  if (!items.length) return ctx.ui.notify('No open questions.', 'info');
  const titles = items.map((item, i) => `${i + 1}. ${item.title}`);
  const title = await ctx.ui.select('asyncPrompts', titles);
  if (!title) return;
  const item = items[titles.indexOf(title)];
  if (!item) return;
  const revision = item.thread[0]?.id;
  const options = item.options;
  if (!revision) throw new Error('This question has no revision.');
  const uncertain = item.thread.some((m) => m.delivery === 'pushed');
  if (uncertain || item.resolution.state === 'resolved') {
    ctx.ui.notify(
      `Check the conversation for ${item.id} before you act. Delivery is unconfirmed.`,
      'warning',
    );
    return;
  }
  if (!options || item.kind !== 'single_choice' || (item.form && item.form.fields.length !== 1)) {
    ctx.ui.notify('This form needs a client with support for all its fields.', 'warning');
    return;
  }
  const labels = options.map(
    (o) => `${o.id}: ${o.label}${o.description ? ` - ${o.description}` : ''}`,
  );
  const info = [
    item.title,
    item.background,
    item.impact,
    item.recommendation && `Recommendation: ${item.recommendation}`,
  ];
  const choice = await ctx.ui.select(info.filter(Boolean).join('\n'), labels);
  if (!choice) return;
  const option = options[labels.indexOf(choice)];
  if (!option) return;
  const note = await ctx.ui.input('Optional note (Enter to skip)');
  if (note === undefined || !(await ctx.ui.confirm('Submit answer?', [choice, note].join('\n'))))
    return;
  if (!delivery.current()) throw new Error('This question belongs to a different branch.');
  await client.decision(
    {
      kind: 'submit',
      itemId: item.id,
      submission: {
        revision,
        clientId: randomUUID(),
        answers: [{ fieldId: item.form?.fields[0]?.id ?? 'choice', value: option.id }],
        ...(note && { note }),
      },
    },
    deadline(),
  );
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
    const disconnected = () => {
      if (active?.life !== life) return;
      dispose();
      ctx.ui.notify('asyncPrompts disconnected. Use /questions to reconnect.', 'warning');
    };
    const client = open(ctx, delivery, life.signal, disconnected);
    active = { delivery, life, client };
    client.catch(disconnected);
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
      'Post one single-choice decision to asyncPrompts. Give options with consequences and name the blocked work. Returns a pending ID, never an answer. Continue independent work.',
    parameters: host.arktype({
      title: 'string',
      background: 'string',
      blockedWork: 'string',
      'recommendation?': 'string',
      options: [{ id: 'string', label: 'string', 'description?': 'string' }, '[]'],
    }),
    async execute(_, input, signal, _update, ctx) {
      const { options, ...questionData } = question.parse(input);
      const client = await connect(ctx);
      const { id, revision } = await client.decision(
        {
          kind: 'post',
          form: {
            ...questionData,
            id: randomUUID(),
            fields: [
              {
                id: 'choice',
                kind: 'single_choice',
                label: questionData.title,
                required: true,
                options,
              },
            ],
          },
        },
        deadline(signal),
      );
      try {
        await showInbox(ctx, client, false);
      } catch {
        ctx.ui.notify('Question saved. Use /questions to reconnect to the inbox.', 'warning');
      }
      return {
        content: [
          {
            type: 'text',
            text: `Pending ${id}, revision ${revision}. No decision yet. Continue independent work. The user can open /questions.`,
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
