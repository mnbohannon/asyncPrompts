/**
 * `npm run acceptance:omp`: the live acceptance check of the OMP integration.
 *
 * The check installs the package archive of this checkout in a temporary folder. It starts a
 * real interactive OMP session with the installed extension, a scripted model and a separate hub.
 * Chrome answers in the browser inbox, and the terminal answers through /questions.
 * All data is synthetic. The check does not change OMP settings or the default hub data.
 *
 * It needs a build of this checkout (`npm run build`), OMP on PATH (or OMP_BIN), Google Chrome
 * and python3, which gives OMP a terminal. See docs/OMP.md, section "Acceptance check".
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { access, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type Browser, chromium } from '@playwright/test';
import type * as Client from '../src/hub/client.js';
import type * as Persist from '../src/hub/persist.js';
import type * as Protocol from '../src/hub/protocol.js';

type Saved = {
  schema: number;
  items: {
    id: string;
    title: string;
    resolution: { state: string };
    thread: { id: string; text?: string; submission?: unknown; delivery?: string }[];
  }[];
};
type Step = { label: string; result: 'READY' | 'FAILED' | 'TIMEOUT'; ms: number };

const repo = resolve(import.meta.dirname, '..');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ap-acceptance-')));
const work = join(root, 'work');
const hubHome = join(root, 'hub');
const home = join(root, 'home');
const pkg = join(root, 'package');
const started = Date.now();
const steps: Step[] = [];
let modelError: Error | undefined;
let tui = '';

function record(label: string, result: Step['result']) {
  const ms = Date.now() - started;
  steps.push({ label, result, ms });
  console.log(`${result.padEnd(7)} ${label} (${ms} ms)`);
}

/** Wait for a condition with a deadline. Report READY, FAILED or TIMEOUT with the elapsed time. */
async function until(label: string, check: () => Promise<boolean>, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    if (modelError) {
      record(label, 'FAILED');
      throw modelError;
    }
    if (await check()) return record(label, 'READY');
    if (Date.now() >= end) {
      record(label, 'TIMEOUT');
      throw new Error(`No result within ${ms} ms: ${label}`);
    }
    await delay(80);
  }
}

const marker = (name: string) => join(root, name);
const exists = (name: string) =>
  access(marker(name)).then(
    () => true,
    () => false,
  );
const run = (file: string, args: string[], cwd = repo) =>
  execFileSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// 1. Install the package archive. The extension path comes from the manifest of the package.
await Promise.all([work, hubHome, home, pkg].map((d) => mkdir(d)));
const archive =
  run('npm', ['pack', '--silent', '--pack-destination', pkg]).split('\n').at(-1) ?? '';
run('npm', ['install', '--no-audit', '--no-fund', '--prefer-offline', `./${archive}`], pkg);
const installed = join(pkg, 'node_modules', 'async-prompts');
const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')) as {
  version: string;
  omp: { extensions: string[] };
};
const extension = resolve(installed, manifest.omp.extensions[0] ?? '');
// Load the hub client from the installed archive, not the checkout. Its path is known only now.
const { HubClient } = (await import(join(installed, 'dist/server/hub/client.js'))) as typeof Client;
const { PROTOCOL_VERSION } = (await import(
  join(installed, 'dist/server/hub/protocol.js')
)) as typeof Protocol;
const { projectKey } = (await import(
  join(installed, 'dist/server/hub/persist.js')
)) as typeof Persist;
const omp = process.env.OMP_BIN ?? run('/usr/bin/which', ['omp']);

// 2. A scripted model. Each step checks what reached the model and then picks the next tool call.
let cards: Saved['items'] = [];
let turn = 0;
const card = (title: string) => ({
  title,
  background: 'Synthetic acceptance check.',
  blockedWork: 'Draw the background.',
  recommendation: 'Green is easiest to see.',
  options: [
    { id: 'red', label: 'Red' },
    { id: 'green', label: 'Green' },
  ],
});
function script(seen: string): { content: string } | { tool: string; args: object } {
  const require = (ok: boolean, why: string) => {
    if (!ok) throw new Error(`Model step ${turn}: ${why}`);
  };
  require(!seen.includes('#code='), 'the model saw a browser launch code');
  const bash = (command: string) => ({ tool: 'bash', args: { command, timeout: 25 } });
  switch (turn) {
    case 1:
      return {
        tool: 'ask_async',
        args: {
          title: 'Report title?',
          kind: 'question',
          background: 'Create an annual report.',
          blockedWork: 'Write the heading.',
          independentWork: 'Check the inputs.',
        },
      };
    case 2:
      require(/Pending \S+, revision /.test(seen), 'ask_async did not return a pending card');
      return {
        tool: 'ask_async',
        args: { ...card('Choose the background'), kind: 'multi_choice', allowOther: true },
      };
    case 3:
      return bash(`touch '${marker('independent')}'`);
    case 4:
      return bash(
        `touch '${marker('held')}'; until [ -f '${marker('go')}' ]; do sleep .1; done; touch '${marker('finished')}'`,
      );
    case 5: {
      require(seen.includes('Explain green') &&
        seen.includes('not a decision'), 'no clarification arrived');
      const background = cards.find((c) => c.title === 'Choose the background');
      require(background !== undefined, 'the background card is unknown');
      return {
        tool: 'question_update',
        args: {
          id: background?.id,
          revision: background?.thread[0]?.id,
          reply: 'Green improves contrast.',
        },
      };
    }
    case 6:
      return { content: 'CLARIFIED_OK' };
    case 7:
      require(seen.includes('browser-note') &&
        seen.includes('green'), 'the browser answer did not arrive');
      require(!seen.includes('terminal-title'), 'the first answer arrived too early');
      return bash(`touch '${marker('background')}'`);
    case 8:
      return { content: 'SECOND_ANSWER_OK' };
    case 9:
      require(seen.includes('terminal-title') &&
        seen.includes('terminal-note'), 'the terminal answer did not arrive');
      return bash(`touch '${marker('heading')}'`);
    case 10:
      return { content: 'BOTH_ANSWERS_OK' };
    default:
      throw new Error(`Model step ${turn}: an extra model turn`);
  }
}
const model = createServer(async (req, res) => {
  try {
    if (!req.url?.endsWith('/chat/completions')) return void res.writeHead(404).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body) as { messages: unknown[] };
    // OMP also asks for an input prediction. It is not a step of the script.
    const prediction = JSON.stringify(messages.at(-1)).includes('<composer-prediction>');
    let delta: object = { content: '' };
    let finish = 'stop';
    if (!prediction) {
      turn++;
      const next = script(JSON.stringify(messages));
      if ('tool' in next) {
        const call = { name: next.tool, arguments: JSON.stringify(next.args) };
        delta = {
          tool_calls: [{ index: 0, id: `call_${turn}`, type: 'function', function: call }],
        };
        finish = 'tool_calls';
      } else delta = next;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (d: object, reason: string | null = null) =>
      res.write(
        `data: ${JSON.stringify({ id: 'acceptance', object: 'chat.completion.chunk', created: 1, model: 'scripted', choices: [{ index: 0, delta: d, finish_reason: reason }] })}\n\n`,
      );
    send({ role: 'assistant' });
    send(delta);
    send({}, finish);
    res.end('data: [DONE]\n\n');
  } catch (error) {
    modelError = error instanceof Error ? error : new Error(String(error));
    res.writeHead(500).end();
  }
});
await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
const provider = join(root, 'provider.js');
await writeFile(
  provider,
  `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.registerProvider('acceptance', {
    baseUrl: 'http://127.0.0.1:${(model.address() as AddressInfo).port}/v1',
    api: 'openai-completions',
    apiKey: 'synthetic',
    models: [{ id: 'scripted', name: 'Scripted', input: ['text'], reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
  });
  pi.on('agent_end', () => writeFileSync(${JSON.stringify(marker('idle'))}, 'idle'));
}
`,
);

// python3 gives OMP a terminal and stops the whole process group after 120 seconds at most.
const terminal = `import os, pty, select, signal, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
def stop(*_):
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGALRM, stop)
signal.alarm(120)
while True:
    for r in select.select([fd, 0], [], [], 60)[0]:
        data = os.read(r, 65536)
        if not data:
            stop()
        os.write(1 if r == fd else fd, data)
`;

const disk = async () => {
  const [project] = await readdir(join(hubHome, 'projects'));
  return JSON.parse(
    await readFile(join(hubHome, 'projects', project ?? '', 'state.json'), 'utf8'),
  ) as Saved;
};
const hubPid = async () =>
  (JSON.parse(await readFile(join(hubHome, 'hub.json'), 'utf8')) as { pid?: number }).pid;

let child: ChildProcess | undefined;
let browser: Browser | undefined;
let observer: Client.HubClient | undefined;
let chrome = '';
try {
  // 3. Start OMP with only the scripted provider and the installed extension.
  const session = spawn(
    '/usr/bin/env',
    [
      'python3',
      '-c',
      terminal,
      omp,
      '--profile',
      'acceptance',
      '--cwd',
      work,
      '--model',
      'acceptance/scripted',
      '--thinking',
      'off',
      '--no-extensions',
      '--no-skills',
      '--no-rules',
      '--no-context-files',
      '--no-lsp',
      '--no-judge',
      '--no-spotlight',
      '--offline',
      '--no-title',
      '--auto-approve',
      '--tools',
      'bash,ask_async,question_update',
      '-e',
      provider,
      '-e',
      extension,
      'Run the synthetic acceptance check.',
    ],
    {
      cwd: work,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: root,
        TERM: 'xterm-256color',
        LANG: 'en_US.UTF-8',
        ASYNC_PROMPTS_HOME: hubHome,
        ASYNC_PROMPTS_PORT: '0',
        ASYNC_PROMPTS_OPEN: '0',
        CI: '1',
        OMP_SKIP_SETUP: '1',
      },
    },
  );
  child = session;
  session.stdout?.on('data', (c) => {
    tui += String(c);
  });
  session.stderr?.on('data', (c) => {
    tui += String(c);
  });

  // 4. Two open questions. The model does independent work before any answer.
  await until(
    'two open questions and independent work before an answer',
    async () => (await exists('independent')) && (await exists('held')),
  );
  cards = (await disk()).items;
  if (cards.length !== 2 || !cards.every((c) => c.resolution.state === 'open'))
    throw new Error('Expected two open questions');

  // 5. Open the browser inbox with a launch link from a second, observing client.
  observer = new HubClient();
  await observer.connect(join(hubHome, 'hub.sock'));
  const hello = await observer.hello({
    protocol: PROTOCOL_VERSION,
    sessionId: 'acceptance-observer',
    pid: process.pid,
    parentPid: process.ppid,
    cwd: work,
    roots: [work],
    delivery: 'poll',
    sessionName: 'Acceptance',
    allowOpen: false,
  });
  if (hello.projectKey !== projectKey(work)) throw new Error('The observer joined another project');
  const launch = JSON.stringify(
    await observer.call('ui_link', {}, [work], AbortSignal.timeout(5_000)),
  );
  const link = launch.match(/http:\/\/127\.0\.0\.1:\d+\/#code=[\w-]+&p=[\w-]+/)?.[0];
  if (!link) throw new Error('No launch link');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  chrome = browser.version();
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  await page.addInitScript(() => localStorage.setItem('asyncPrompts.newCards', 'open'));
  await page.goto(link);
  const banner = page.getByRole('banner');
  await banner.getByText('OMP and Claude', { exact: true }).waitFor();
  observer.close();
  await banner.getByText('OMP connected', { exact: true }).waitFor();
  if (await page.getByPlaceholder(/Message Claude/).count())
    throw new Error('The page offers a Claude message bar for OMP cards');
  record('browser shows OMP-only delivery after the observer leaves', 'READY');

  // 6. A draft on one card and a clarification on the other, while a tool runs.
  const background = page.getByRole('article', { name: 'Choose the background' });
  const title = page.getByRole('article', { name: 'Report title?' });
  await title.getByRole('textbox', { name: 'Your answer' }).fill('draft-title');
  await background.getByText('Green', { exact: true }).click();
  const note = background.getByRole('textbox', { name: 'Note for OMP' });
  await note.fill('Explain green');
  await background.getByRole('button', { name: 'Send reply only' }).click();
  await until('clarification saved while OMP is busy, card still open', async () => {
    const saved = (await disk()).items.find((c) => c.title === 'Choose the background');
    return saved?.thread.at(-1)?.text === 'Explain green' && saved.resolution.state === 'open';
  });
  await writeFile(marker('go'), 'go');
  await until(
    'busy tool finished and OMP replied in the thread without a decision',
    async () => tui.includes('CLARIFIED_OK') && (await exists('finished')),
  );
  await background.getByText('Green improves contrast.').waitFor();
  if ((await title.getByRole('textbox', { name: 'Your answer' }).inputValue()) !== 'draft-title')
    throw new Error('The free-text draft was lost');
  if (!(await background.getByRole('checkbox', { name: 'Green' }).isChecked()))
    throw new Error('The selection was lost');
  record('draft and selection stay after the reply', 'READY');

  // 7. The second decision first. Only its dependent work runs.
  await note.fill('browser-note');
  await background.getByRole('button', { name: 'Send choices' }).click();
  await until('only the work of the second decision runs', async () => {
    const first = (await disk()).items.find((c) => c.title === 'Report title?');
    return (
      tui.includes('SECOND_ANSWER_OK') &&
      (await exists('background')) &&
      !(await exists('heading')) &&
      first?.resolution.state === 'open'
    );
  });

  // 8. Close Chrome and stop the hub. The extension starts a new hub with the same store.
  await browser.close();
  browser = undefined;
  const pid = await hubPid();
  if (!pid) throw new Error('No hub process');
  process.kill(pid, 'SIGKILL');
  await until('OMP starts a new hub after the hub stops', async () => {
    const next = await hubPid().catch(() => undefined);
    return next !== undefined && next !== pid;
  });

  // 9. Answer the first question in the terminal with a note.
  for (const key of [
    '/questions',
    '\r',
    '\r',
    '\r',
    'terminal-title',
    '\r',
    'terminal-note',
    '\r',
    '\r',
  ]) {
    session.stdin?.write(key);
    await delay(400);
  }
  await until(
    'terminal answer after the restart runs the first task, both receipts recorded',
    async () => {
      const saved = await disk();
      return (
        tui.includes('BOTH_ANSWERS_OK') &&
        (await exists('heading')) &&
        saved.schema === 2 &&
        saved.items.length === 2 &&
        saved.items.every(
          (c) =>
            c.thread.at(-1)?.delivery === 'delivered' &&
            c.thread.filter((m) => m.submission).length === 1,
        )
      );
    },
  );
  const projects = await readdir(join(hubHome, 'projects'));
  if (projects.length !== 1)
    throw new Error(`Expected one question store, found ${projects.length}`);
  record('one question store, one submission and one receipt for each card', 'READY');
} catch (error) {
  process.exitCode = 1;
  if (!steps.some((s) => s.result !== 'READY')) record(String((error as Error).message), 'FAILED');
} finally {
  await browser?.close();
  observer?.close();
  child?.kill('SIGTERM');
  const pid = await hubPid().catch(() => undefined);
  if (pid) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
  model.closeAllConnections();
  model.close();
  await delay(500);
  const ompVersion = (() => {
    try {
      return run(omp, ['--version']);
    } catch {
      return 'unknown';
    }
  })();
  console.log(
    [
      '',
      `Result: ${process.exitCode ? 'FAILED' : 'PASSED'} in ${((Date.now() - started) / 1000).toFixed(2)} s`,
      `Versions: Node.js ${process.version}, ${ompVersion}, Chrome ${chrome || 'not started'}, async-prompts ${manifest.version} (package archive), ${process.platform} ${process.arch}`,
      'Limits: the model is scripted. The check shows delivery, order and recovery.',
      'It does not show that an unscripted model always chooses ask_async.',
    ].join('\n'),
  );
  if (process.exitCode) {
    await writeFile(join(root, 'omp-terminal.log'), tui);
    console.log(`Kept the files of the failed check in ${root}`);
  } else await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
