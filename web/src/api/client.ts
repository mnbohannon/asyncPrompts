import { PROJECT_STORAGE_KEY as PROJECT_KEY, parseRoute, projectHashOf } from '../lib/route';
import type {
  HumanReply,
  ItemView,
  ProjectSummary,
  ResolutionAction,
  Snapshot,
  SummaryMode,
} from './types';

const TOKEN_KEY = 'asyncPrompts.token';

/** Why the page shows the Gate instead of the cards. */
export type GateReason = 'no_link' | 'expired' | 'error' | 'restarted' | 'unknown_project';

export type Bootstrap =
  | { ok: true; token: string; project: string }
  | { ok: false; reason: GateReason; message: string };

/** The project named by `#/p/<key>`, if the address has one. */
function projectInHash(): string | null {
  const route = parseRoute(window.location.hash);
  return route.kind === 'project' ? route.key : null;
}

/** The address of this tab's project page (`#/p/<key>`), or '' before one is known. */
export function projectHash(): string {
  const key = sessionStorage.getItem(PROJECT_KEY);
  return key ? projectHashOf(key) : '';
}

/**
 * Whether the address now asks for something only a reload does: a new
 * launch link pasted into the tab (the bootstrap exchanges its code). Another
 * project (`#/p/<key>`) is followed in place by the shell, and a card open
 * full screen (`#card=…`) never counts.
 */
export function addressChanged(): boolean {
  return parseRoute(window.location.hash).kind === 'code';
}

/** Remember the tab's project and put it in the address (without a history entry). */
function settle(token: string, project: string): Bootstrap {
  sessionStorage.setItem(TOKEN_KEY, token);
  sessionStorage.setItem(PROJECT_KEY, project);
  // A `#card=…` link keeps its place: the card opens full screen.
  if (!window.location.hash.startsWith('#card=')) {
    window.history.replaceState(
      window.history.state,
      '',
      window.location.pathname + window.location.search + projectHash(),
    );
  }
  return { ok: true, token, project };
}

const NO_LINK: Bootstrap = {
  ok: false,
  reason: 'no_link',
  message: 'Open this page from the link Claude gives you (ask Claude for the asyncPrompts link).',
};

/**
 * The browser is opened at `/#code=…&p=<key>` with a single-use launch code.
 * Exchange it for the token, keep the token and the project in sessionStorage
 * (they survive reloads and die with the tab), and rewrite the address to
 * `#/p/<key>`. The server names the project; the link's `p=` is ignored.
 */
export async function bootstrapToken(): Promise<Bootstrap> {
  const existing = sessionStorage.getItem(TOKEN_KEY);
  const routed = projectInHash();
  if (routed) return existing ? settle(existing, routed) : NO_LINK;

  const hash = new URLSearchParams(window.location.hash.slice(1));
  const code = hash.get('code');
  if (code) {
    // The code never stays in the address bar or the history.
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        token?: string;
        project?: string;
        message?: string;
      };
      if (res.ok && body.token && body.project) return settle(body.token, body.project);
      // An already-authenticated tab may have been reloaded with an old link:
      // it stays on its own project (the link's p= is never trusted).
      const project = sessionStorage.getItem(PROJECT_KEY);
      if (existing && project) return settle(existing, project);
      return { ok: false, reason: 'expired', message: body.message ?? 'This link has expired.' };
    } catch {
      return { ok: false, reason: 'error', message: 'Could not reach the asyncPrompts server.' };
    }
  }
  const project = sessionStorage.getItem(PROJECT_KEY);
  if (existing && project) return settle(existing, project);
  return NO_LINK;
}

async function call<T>(token: string, url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...init?.headers,
    },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(
      res.status,
      String(body.error ?? 'error'),
      String(body.message ?? res.statusText),
    );
  }
  return body as T;
}

/** The hub as a whole: the project list, its event stream, and its menu actions. */
export function createHubClient(token: string) {
  return {
    /** The tab's one stream: the project list, notices, and project `key`'s cards. */
    eventsUrl: (key: string) =>
      `/api/events?project=${encodeURIComponent(key)}&token=${encodeURIComponent(token)}`,
    /** HTTP status of an authenticated GET, or 0 when nothing is listening. */
    probe: () =>
      fetch('/api/projects', { headers: { authorization: `Bearer ${token}` } }).then(
        (res) => res.status,
        () => 0,
      ),
    projects: () => call<{ projects: ProjectSummary[] }>(token, '/api/projects'),
    /** Remove the project's resolved cards for good. */
    clear: (key: string) =>
      call<{ removed: number }>(token, `/api/projects/${encodeURIComponent(key)}/clear`, {
        method: 'POST',
        body: '{}',
      }),
    /** Name the project for the page; blank goes back to the folder's name. */
    rename: (key: string, name: string) =>
      call<{ ok: true }>(token, `/api/projects/${encodeURIComponent(key)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      }),
    /** Pin it to the top of the list (to the end of the pinned group), or unpin it. */
    pin: (key: string, pinned: boolean) =>
      call<{ ok: true }>(token, `/api/projects/${encodeURIComponent(key)}`, {
        method: 'PATCH',
        body: JSON.stringify({ pinned }),
      }),
    /** One group's new order (all pinned, or all not). */
    order: (keys: readonly string[]) =>
      call<{ ok: true }>(token, '/api/projects/order', {
        method: 'PUT',
        body: JSON.stringify({ keys }),
      }),
    /** Remove the project, open cards included, for good (no session may be connected). */
    remove: (key: string) =>
      call<{ ok: true }>(token, `/api/projects/${encodeURIComponent(key)}`, { method: 'DELETE' }),
  };
}

export type HubClient = ReturnType<typeof createHubClient>;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The API of project `key`, as this tab's token. */
export function createClient(token: string, key: string) {
  const base = `/api/p/${encodeURIComponent(key)}`;
  const request = <T>(path: string, init?: RequestInit): Promise<T> =>
    call<T>(token, base + path, init);

  return {
    eventsUrl: `${base}/events?token=${encodeURIComponent(token)}`,
    /** An image the agent attached (img tags can't send the bearer token). */
    attachment: async (id: string): Promise<Blob> => {
      const res = await fetch(`${base}/attachments/${encodeURIComponent(id)}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new ApiError(res.status, 'attachment', res.statusText);
      return res.blob();
    },
    /** HTTP status of an authenticated GET, or 0 when nothing is listening. */
    probe: () =>
      fetch(`${base}/state`, { headers: { authorization: `Bearer ${token}` } }).then(
        (res) => res.status,
        () => 0,
      ),
    /** Push held answers now, even though Claude is mid-task. */
    deliverNow: () => request<{ ok: true }>('/deliver-now', { method: 'POST', body: '{}' }),
    submitText: (
      itemId: string,
      revision: string,
      fieldId: string,
      value: string,
      clientId: string,
    ) =>
      request<{ item: ItemView }>(`/items/${encodeURIComponent(itemId)}/submissions`, {
        method: 'POST',
        body: JSON.stringify({ revision, clientId, answers: [{ fieldId, value }] }),
      }),
    reply: (itemId: string, reply: HumanReply, clientId: string) =>
      request<{ item: ItemView }>(`/items/${encodeURIComponent(itemId)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ ...reply, clientId }),
      }),
    /** A message from the prompt bar to a Claude session (default: the most recently active). */
    prompt: (text: string, session: string | undefined, clientId: string) =>
      request<{ item: ItemView }>('/prompt', {
        method: 'POST',
        body: JSON.stringify({ text, session, clientId }),
      }),
    /** The human's own name for a card; null goes back to Claude's. */
    rename: (itemId: string, title: string | null) =>
      request<{ item: ItemView }>(`/items/${encodeURIComponent(itemId)}/title`, {
        method: 'PUT',
        body: JSON.stringify({ title }),
      }),
    /** The human's own priority (1-3); null goes back to Claude's. */
    setPriority: (itemId: string, level: 1 | 2 | 3 | null) =>
      request<{ item: ItemView }>(`/items/${encodeURIComponent(itemId)}/priority`, {
        method: 'PUT',
        body: JSON.stringify({ level }),
      }),
    /** Pin a card to the top of its section, or unpin it. */
    pin: (itemId: string, pinned: boolean) =>
      request<{ item: ItemView }>(`/items/${encodeURIComponent(itemId)}/pin`, {
        method: 'PUT',
        body: JSON.stringify({ pinned }),
      }),
    resolve: (
      itemId: string,
      action: ResolutionAction,
      summary: string | undefined,
      clientId: string,
    ) =>
      request<{ item: ItemView }>(`/items/${encodeURIComponent(itemId)}/resolution`, {
        method: 'POST',
        body: JSON.stringify({ action, summary, clientId }),
      }),
    /** Ask Claude to summarize a card; `mode` says what happens to the older messages. */
    summarize: (itemId: string, mode: SummaryMode, clientId: string) =>
      request<{ item: ItemView }>(`/items/${encodeURIComponent(itemId)}/summarize`, {
        method: 'POST',
        body: JSON.stringify({ mode, clientId }),
      }),
    /** Delete, for good, what a "Deleted"-mode summary covers. */
    deleteSummarized: (itemId: string, summaryId: string) =>
      request<{ item: ItemView }>(`/items/${encodeURIComponent(itemId)}/summary/delete`, {
        method: 'POST',
        body: JSON.stringify({ summaryId }),
      }),
  };
}

export type Client = ReturnType<typeof createClient>;
