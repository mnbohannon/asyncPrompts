/**
 * HTTP API + SSE for the web UI. Pure request handling — no listening socket
 * here (see ./server.ts), which keeps it testable with `app.request()`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { streamSSE } from 'hono/streaming';
import { getMimeType } from 'hono/utils/mime';
import { z } from 'zod';
import { submissionSchema } from '../core/decisions.js';
import { DomainError } from '../core/errors.js';
import {
  humanReplySchema,
  LIMITS,
  pinSchema,
  prioritySetSchema,
  renameSchema,
  resolutionActionSchema,
  summarizeRequestSchema,
} from '../core/schema.js';
import { type HumanReplyResult, type SessionStore, statusOf } from '../core/store.js';
import { summaryView } from '../core/summary.js';
import type { AccountUsage, Item, ItemStatus, SummaryView } from '../core/types.js';
import type { HubEvent, ProjectSummary } from '../hub/hub.js';
import {
  fetchMetadataGuard,
  hostGuard,
  type LaunchCodes,
  originGuard,
  rateLimit,
  securityHeaders,
  tokenGuard,
} from './security.js';

export interface ItemView extends Item {
  status: ItemStatus;
  /**
   * The session that asked (the card's owner) is no longer connected: its
   * answers wait until a session takes the card over or calls get_updates.
   */
  ownerGone: boolean;
  /** The card's summary and whether Summarize can be pressed (src/core/summary.ts). */
  summaryView: SummaryView;
}

/** `isLive`: whether a card's owner is connected (absent: one process, always). */
export const toView = (item: Item, isLive?: (owner?: string) => boolean): ItemView => ({
  ...item,
  status: statusOf(item),
  ownerGone: isLive ? !isLive(item.owner) : false,
  summaryView: summaryView(item),
});

/** What the HTTP layer needs of one project. */
export interface ProjectView {
  store: SessionStore;
  /** The human's override when Claude looks stuck busy: push held answers now. */
  deliverNow(): void;
  /** Whether a card's owner is connected now (default: always). */
  isLive?: ((owner?: string) => boolean) | undefined;
  /** Told when a session attaches or leaves (cards' `ownerGone` may change); returns unsubscribe. */
  onLiveChange?(listener: () => void): () => void;
  /**
   * A message from the page's prompt bar to a connected session (default: the
   * most recently active). Absent: the bar is not available (404).
   */
  prompt?(text: string, session: string | undefined, clientId: string): HumanReplyResult;
}

const viewOf = (project: ProjectView, item: Item): ItemView => toView(item, project.isLive);

/** What the HTTP layer needs of the hub as a whole (the page's project list). */
export interface HubView {
  projects(): ProjectSummary[];
  onHubEvent(listener: (event: HubEvent) => void): () => void;
  /** Throws DomainError not_found for an unknown key. */
  clearResolved(key: string): number;
  /** Throws DomainError not_found, or invalid_state while a session is connected. */
  removeProject(key: string): void;
  /** Throws DomainError not_found, or invalid for a name over 80 characters; blank resets. */
  renameProject(key: string, name: string): void;
  /** Throws DomainError not_found. Pinned: to the end of the pinned group; unpinned: top of the others. */
  pinProject(key: string, pinned: boolean): void;
  /** One group's new order. Throws not_found, or invalid when pinned and others are mixed. */
  orderProjects(keys: readonly string[]): void;
  /** The plan's limits, account-wide, from Claude Code's status line; undefined when unknown. */
  account?(): AccountUsage | undefined;
}

export interface AppOptions {
  /** The project served under `/api/p/:key`, if any. */
  projects: (key: string) => ProjectView | undefined;
  /** The project list and its routes (`/api/projects`, `/api/events`); absent: 404. */
  hub?: HubView | undefined;
  token: string;
  /** Resolved lazily: the port is only known after listen(). */
  allowedHosts: () => ReadonlySet<string>;
  /** Directory with the built SPA (index.html + assets). */
  webRoot?: string | undefined;
  /** Exchanges single-use launch codes for the session token. */
  launchCodes: LaunchCodes;
  heartbeatMs?: number;
  /** Open SSE streams allowed per project. */
  maxStreams?: number;
  /** Max unflushed SSE writes before a slow client is dropped. */
  maxBacklog?: number;
  rateLimit?: { capacity: number; refillPerSecond: number };
}

type AppEnv = { Variables: { project: ProjectView } };

export interface AppHandle {
  app: Hono<AppEnv>;
  /** Browser tabs subscribed to events, of project `key` or of all projects. */
  connectedClients: (key?: string) => number;
  /** Close every open SSE stream (shutdown), or only project `key`'s. */
  closeStreams: (key?: string) => void;
}

/** The hub stream's key in `streams` (never a project key: those match PROJECT_KEY). */
const HUB_STREAM = '*';

/** Coalesce a burst of project-list changes into one event. */
const PROJECTS_EVERY_MS = 100;

/** Shape of a project key; anything else is 404 before any lookup. */
const PROJECT_KEY = /^[A-Za-z0-9_-]{1,64}$/;

const DOMAIN_STATUS = {
  not_found: 404,
  conflict: 409,
  invalid: 400,
  invalid_state: 409,
  unavailable: 503,
} as const;

/**
 * The page as it was when this server started, keyed by URL path. A rebuild
 * replaces the files (new hashed asset names), but a hub that started before
 * it must keep serving the page that speaks its API: so it is read once.
 * Source maps are left on disk. Undefined when the page isn't built.
 */
function readPage(root: string): Map<string, Buffer> | undefined {
  if (!existsSync(join(root, 'index.html'))) return undefined;
  const page = new Map<string, Buffer>();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.endsWith('.map')) continue;
    const file = join(entry.parentPath, entry.name);
    page.set(`/${relative(root, file).split(sep).join('/')}`, readFileSync(file));
  }
  return page;
}

export function createApp(options: AppOptions): AppHandle {
  const { token } = options;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const maxStreams = options.maxStreams ?? 8;
  const maxBacklog = options.maxBacklog ?? 64;
  const streams = new Map<() => void, string>();
  const closeStreams = (key?: string) => {
    for (const [close, k] of [...streams]) if (key === undefined || k === key) close();
  };
  const app = new Hono<AppEnv>();

  app.use('*', securityHeaders, hostGuard(options.allowedHosts), originGuard(options.allowedHosts));
  app.use('/api/*', fetchMetadataGuard, bodyLimit({ maxSize: 64 * 1024 }));

  // Launch-code exchange: the only unauthenticated API route. Deliberately
  // not rate-limited: 128-bit single-use codes can't be brute-forced, and a
  // shared bucket would let any local process lock the real browser out.
  app.post('/api/session', async (c) => {
    // Browsers always send Fetch Metadata; fail closed if it is missing.
    if (c.req.header('sec-fetch-site') !== 'same-origin') {
      return c.json({ error: 'forbidden', message: 'Open this page from Claude.' }, 403);
    }
    const { code } = z.object({ code: z.string().min(1).max(100) }).parse(await readJson(c));
    const key = options.launchCodes.redeem(code);
    if (key === undefined) {
      return c.json(
        {
          error: 'invalid_code',
          message:
            'This link has expired or was already used. Ask Claude for a new asyncPrompts link.',
        },
        401,
      );
    }
    return c.json({ token, project: key });
  });

  // Write budget applies only after authentication, so unauthenticated noise
  // from other local processes can't lock the human out.
  app.use(
    '/api/*',
    tokenGuard(token),
    rateLimit(options.rateLimit ?? { capacity: 60, refillPerSecond: 1 }),
  );

  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    if (error instanceof DomainError) {
      return c.json({ error: error.code, message: error.message }, DOMAIN_STATUS[error.code]);
    }
    if (error instanceof z.ZodError) {
      return c.json({ error: 'invalid', message: z.prettifyError(error) }, 400);
    }
    console.error('[asyncPrompts] http error:', error);
    return c.json({ error: 'internal', message: 'Internal error' }, 500);
  });

  const streamsOf = (key: string) => [...streams.values()].filter((k) => k === key).length;

  /**
   * One SSE stream: writes are dropped once closed, and a client that stops
   * reading is cut off rather than buffered without bound. `setup` subscribes
   * and returns its cleanup; `close` ends the stream.
   */
  const openStream = (
    c: Context,
    key: string,
    setup: (write: (event: string, data: unknown) => void) => () => void,
  ) =>
    streamSSE(c, async (stream) => {
      let closed = false;
      let backlog = 0;
      let cleanup: () => void = () => {};
      let release: () => void = () => {};
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        cleanup();
        streams.delete(close);
        release();
      };
      const write = (event: string, data: unknown) => {
        if (closed) return;
        if (++backlog > maxBacklog) {
          close();
          void stream.abort();
          return;
        }
        stream.writeSSE({ event, data: JSON.stringify(data) }).then(() => {
          backlog--;
        }, close);
      };
      const heartbeat = setInterval(() => write('ping', Date.now()), heartbeatMs);
      streams.set(close, key);
      stream.onAbort(close);
      cleanup = setup(write);
      await done;
    });

  // The project list: the page's sidebar, across every project.
  const hubView = (c: Context): HubView => {
    if (!options.hub) throw new HTTPException(404, { res: c.json({ error: 'not_found' }, 404) });
    return options.hub;
  };
  const projectKeyOf = (c: Context): string => {
    const key = c.req.param('key') ?? '';
    if (!PROJECT_KEY.test(key)) {
      throw new HTTPException(404, { res: c.json({ error: 'not_found' }, 404) });
    }
    return key;
  };

  app.get('/api/projects', (c) => c.json({ projects: hubView(c).projects() }));

  app.post('/api/projects/:key/clear', (c) =>
    c.json({ removed: hubView(c).clearResolved(projectKeyOf(c)) }),
  );

  app.patch('/api/projects/:key', async (c) => {
    const key = projectKeyOf(c);
    const body = z
      .object({ name: z.string().max(200).optional(), pinned: z.boolean().optional() })
      .refine((b) => b.name !== undefined || b.pinned !== undefined, {
        message: 'Nothing to change.',
      })
      .parse(await readJson(c));
    const hub = hubView(c);
    if (body.name !== undefined) hub.renameProject(key, body.name);
    if (body.pinned !== undefined) hub.pinProject(key, body.pinned);
    return c.json({ ok: true });
  });

  /** The human's new order for one group of the project list (pinned, or the others). */
  app.put('/api/projects/order', async (c) => {
    const { keys } = z
      .object({ keys: z.array(z.string().regex(PROJECT_KEY)).min(1).max(500) })
      .parse(await readJson(c));
    hubView(c).orderProjects(keys);
    return c.json({ ok: true });
  });

  app.delete('/api/projects/:key', (c) => {
    const key = projectKeyOf(c);
    hubView(c).removeProject(key);
    closeStreams(key); // its open tabs see it gone (404), not a frozen page
    return c.json({ ok: true });
  });

  /**
   * The page's one stream (a browser allows only ~6 connections per host, so
   * one per tab): the project list and notices from every project, plus, with
   * `?project=<key>`, that project's snapshot, cards and session. An unknown
   * (or removed) project gets `missing`; the list keeps coming.
   */
  app.get('/api/events', (c) => {
    const hub = hubView(c);
    if (c.req.method !== 'GET') return c.body(null, 405);
    const key = c.req.query('project');
    const project = key && PROJECT_KEY.test(key) ? options.projects(key) : undefined;
    // Counted under its project, so a tab on it counts as that project's page.
    const streamKey = project && key ? key : HUB_STREAM;
    if (streamsOf(streamKey) >= maxStreams) return c.json({ error: 'too_many_streams' }, 429);
    return openStream(c, streamKey, (write) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const unsubscribe = hub.onHubEvent((e) => {
        if (e.type === 'notice') return write('notice', e.notice);
        timer ??= setTimeout(() => {
          timer = undefined;
          write('projects', hub.projects());
          write('usage', hub.account?.() ?? null);
        }, PROJECTS_EVERY_MS);
      });
      write('projects', hub.projects());
      write('usage', hub.account?.() ?? null);
      const stopFeed = project ? projectFeed(project, write) : () => {};
      if (key !== undefined && !project) write('missing', { project: key });
      return () => {
        clearTimeout(timer);
        unsubscribe();
        stopFeed();
      };
    });
  });

  // Everything project-specific lives under /api/p/:key.
  app.use('/api/p/:key/*', async (c, next) => {
    const key = c.req.param('key') ?? '';
    const project = PROJECT_KEY.test(key) ? options.projects(key) : undefined;
    if (!project) return c.json({ error: 'not_found' }, 404);
    c.set('project', project);
    await next();
  });

  const snapshot = (project: ProjectView) => ({
    session: project.store.session,
    items: project.store.list().map((item) => viewOf(project, item)),
  });

  /**
   * One project's events on a stream: its snapshot first, then each card and
   * session change. Returns the unsubscribe.
   */
  function projectFeed(
    project: ProjectView,
    write: (event: string, data: unknown) => void,
  ): () => void {
    const { store } = project;
    // Each card's ownerGone as this tab last got it: when sessions come and
    // go, the cards whose flag flipped are sent again (same version).
    const gone = new Map<string, boolean>();
    const sendItem = (item: Item) => {
      const view = viewOf(project, item);
      gone.set(item.id, view.ownerGone);
      write('item', view);
    };
    const sendSnapshot = () => {
      const snap = snapshot(project);
      gone.clear();
      for (const view of snap.items) gone.set(view.id, view.ownerGone);
      write('snapshot', snap);
    };
    const unsubscribe = store.subscribe((e) => {
      if (e.type === 'item') sendItem(e.item);
      else if (e.type === 'session') write('session', e.session);
      // Cards removed for good: the page takes the whole list again.
      else sendSnapshot();
    });
    const unsubscribeLive =
      project.onLiveChange?.(() => {
        for (const item of store.list()) {
          if (viewOf(project, item).ownerGone !== gone.get(item.id)) sendItem(item);
        }
      }) ?? (() => {});
    sendSnapshot();
    return () => {
      unsubscribe();
      unsubscribeLive();
    };
  }

  app.get('/api/p/:key/state', (c) => c.json(snapshot(c.get('project'))));

  // Images attached by the agent. Authenticated like every /api route (the page
  // fetches them and shows blob: URLs); served only as the sniffed image type.
  app.get('/api/p/:key/attachments/:id', async (c) => {
    const file = c.get('project').store.attachments.get(c.req.param('id'));
    if (!file) return c.json({ error: 'not_found', message: 'No such attachment.' }, 404);
    const bytes = await file.read();
    return c.body(bytes.slice().buffer as ArrayBuffer, 200, {
      'content-type': file.ref.mime,
      'content-disposition': 'inline',
      'x-content-type-options': 'nosniff',
    });
  });

  app.post('/api/p/:key/items/:id/submissions', async (c) => {
    const input = submissionSchema.parse(await readJson(c));
    const project = c.get('project');
    const result = project.store.submit(c.req.param('id'), input);
    return c.json(
      { item: viewOf(project, result.item), duplicate: result.duplicate },
      result.duplicate ? 200 : 201,
    );
  });

  app.post('/api/p/:key/items/:id/messages', async (c) => {
    // Over HTTP a clientId is mandatory, so browser retries can never double-post.
    const input = humanReplySchema
      .and(z.object({ clientId: z.string().min(1) }))
      .parse(await readJson(c));
    const project = c.get('project');
    const result = project.store.humanReply(c.req.param('id'), input);
    return c.json(
      { item: viewOf(project, result.item), duplicate: result.duplicate },
      result.duplicate ? 200 : 201,
    );
  });

  // A message from the prompt bar: a new request to a Claude session, on its "prompt" card.
  app.post('/api/p/:key/prompt', async (c) => {
    const { text, session, clientId } = z
      .object({
        text: z.string().trim().min(1).max(LIMITS.text),
        session: z.string().regex(PROJECT_KEY).optional(),
        clientId: z.string().min(1).max(100),
      })
      .parse(await readJson(c));
    const project = c.get('project');
    if (!project.prompt) throw new HTTPException(404, { res: c.json({ error: 'not_found' }, 404) });
    const result = project.prompt(text, session, clientId);
    return c.json(
      { item: viewOf(project, result.item), duplicate: result.duplicate },
      result.duplicate ? 200 : 201,
    );
  });

  // The human asks Claude to summarize a card; delivered like an answer.
  app.post('/api/p/:key/items/:id/summarize', async (c) => {
    const input = summarizeRequestSchema.parse(await readJson(c));
    const project = c.get('project');
    const result = project.store.requestSummary(c.req.param('id'), input);
    return c.json(
      { item: viewOf(project, result.item), duplicate: result.duplicate },
      result.duplicate ? 200 : 201,
    );
  });

  // The human deletes what a `delete` summary covers, for good.
  app.post('/api/p/:key/items/:id/summary/delete', async (c) => {
    // The summary the page showed: a newer one may cover messages it never saw.
    const { summaryId } = z
      .object({ summaryId: z.string().min(1).max(32) })
      .parse(await readJson(c));
    const project = c.get('project');
    const item = project.store.deleteSummarized(c.req.param('id'), summaryId);
    return c.json({ item: viewOf(project, item) });
  });

  app.put('/api/p/:key/items/:id/title', async (c) => {
    const { title } = renameSchema.parse(await readJson(c));
    const item = c.get('project').store.renameItem(c.req.param('id'), title ?? undefined);
    return c.json({ item: viewOf(c.get('project'), item) });
  });

  app.put('/api/p/:key/items/:id/priority', async (c) => {
    const { level } = prioritySetSchema.parse(await readJson(c));
    const item = c.get('project').store.setHumanPriority(c.req.param('id'), level ?? undefined);
    return c.json({ item: viewOf(c.get('project'), item) });
  });

  app.put('/api/p/:key/items/:id/pin', async (c) => {
    const { pinned } = pinSchema.parse(await readJson(c));
    const item = c.get('project').store.setPinned(c.req.param('id'), pinned);
    return c.json({ item: viewOf(c.get('project'), item) });
  });

  // The human's override when Claude looks stuck busy (e.g. after Esc, when
  // no Stop hook fires): push held answers now.
  app.post('/api/p/:key/deliver-now', (c) => {
    c.get('project').deliverNow();
    return c.json({ ok: true });
  });

  app.post('/api/p/:key/items/:id/resolution', async (c) => {
    const { action, summary, clientId } = resolutionActionSchema
      .extend({ clientId: z.string().min(1).max(100) })
      .parse(await readJson(c));
    const item = c
      .get('project')
      .store.resolve(c.req.param('id'), 'human', action, { summary, clientId });
    return c.json({ item: viewOf(c.get('project'), item) });
  });

  app.get('/api/p/:key/events', (c) => {
    const project = c.get('project');
    // Hono routes HEAD to GET handlers but discards the body, so onAbort
    // would never fire: a HEAD here would leak a subscriber forever.
    if (c.req.method !== 'GET') return c.body(null, 405);
    // Per project, so tabs on one project can't lock another out.
    const key = c.req.param('key') ?? '';
    if (streamsOf(key) >= maxStreams) return c.json({ error: 'too_many_streams' }, 429);
    return openStream(c, key, (write) => projectFeed(project, write));
  });

  app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404));

  const webRoot = options.webRoot;
  const page = webRoot ? readPage(webRoot) : undefined;
  if (webRoot && page) {
    const send = (c: Context, path: string) => {
      const body = page.get(path);
      if (!body) return undefined;
      return c.body(new Uint8Array(body), 200, {
        'content-type': getMimeType(path) ?? 'application/octet-stream',
      });
    };
    // Source maps aren't held in memory (most of the build's size): from disk.
    app.use('/assets/*.map', serveStatic({ root: webRoot }));
    // A missing hashed asset is a 404, not the SPA shell (which would be
    // mis-parsed as JS/CSS).
    app.get('/assets/*', (c) => send(c, c.req.path) ?? c.text('Not found', 404));
    app.all('/assets/*', (c) => c.text('Not found', 404));
    app.get('/favicon.svg', (c) => send(c, '/favicon.svg') ?? c.notFound());
    // SPA: every other GET gets index.html.
    app.get('*', (c) => send(c, '/index.html') ?? c.notFound());
  } else {
    app.get('/', (c) =>
      c.text(
        'asyncPrompts web UI is not built. Run `npm run build` in the asyncPrompts repo.',
        503,
      ),
    );
  }

  return {
    app,
    connectedClients: (key) => (key === undefined ? streams.size : streamsOf(key)),
    closeStreams,
  };
}

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new DomainError('invalid', 'Request body must be JSON.');
  }
}
