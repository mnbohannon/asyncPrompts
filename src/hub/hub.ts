/**
 * The hub: one process that owns every project's cards, persists them, serves
 * one web page, and runs the tools for each connected Claude session. The
 * sessions reach it through a transport (a socket relay in production, fakes
 * in tests).
 */
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { AgentActivity } from '../core/activity.js';
import { AttachmentStore } from '../core/attachments.js';
import { DomainError } from '../core/errors.js';
import { Inbox } from '../core/inbox.js';
import { humanReplySchema } from '../core/schema.js';
import { type HumanReplyResult, SessionStore, statusOf } from '../core/store.js';
import type {
  AccountUsage,
  DeliveryMode,
  Item,
  Notice,
  ProjectSummary,
  ProjectUsage,
  SessionInfo,
  UsageReport,
} from '../core/types.js';
import { generateToken } from '../http/security.js';
import { startWebServer, type WebServer } from '../http/server.js';
import { log } from '../log.js';
import { createFileReader } from '../mcp/files.js';
import {
  createToolHandlers,
  makeClaim,
  makeEarlierCount,
  TOOL_DEFS,
  type ToolHandlers,
  type ToolName,
} from '../mcp/tools.js';
import { LinkUi } from '../ui.js';
import { listSavedKeys, ProjectFiles, projectKey, type SavedProject } from './persist.js';
import { SessionLink, type SessionTransport } from './session.js';

/** What a thin server says about itself when it attaches. */
export interface Hello {
  protocol: number;
  /** When the client was built (protocol.ts BUILD); absent when unknown. */
  build?: number | undefined;
  /**
   * The thin server's own id, the same in every hello it sends: after a hub
   * restart it attaches as the same session, so its cards are its own again.
   */
  sessionId: string;
  pid: number;
  /** The Claude Code process: hooks report its pid. */
  parentPid: number;
  cwd: string;
  /** The client's MCP roots as paths; the first is the project folder (else cwd). */
  roots: string[];
  delivery: DeliveryMode;
  sessionName: string;
  harness?: 'omp' | undefined;
  allowOpen: boolean;
}

export interface HubOptions {
  /** Data dir (`~/.asyncPrompts`). */
  home: string;
  port: number;
  webRoot: string | undefined;
  now?: () => number;
  /** Exit after this long with no session and no open tab. */
  idleExitMs?: number;
  onIdleExit?: () => void;
  /**
   * A newer client asked for this hub to go: called once, when no session is
   * left (at once if none is attached). Open tabs don't hold it.
   */
  onRetire?: () => void;
}

/**
 * attach() found its connection already gone once it had resolved the
 * folder: nothing was attached or replaced (a stale hello, e.g. one the
 * client gave up on and sent again on a new connection).
 */
export class AttachAbandoned extends Error {
  constructor() {
    super('the connection closed while it attached');
    this.name = 'AttachAbandoned';
  }
}

export const UNREADABLE_MESSAGE =
  "asyncPrompts can't read its saved cards for this folder (see hub.log)";

const BLOB_NAME = /^[0-9a-f]{32}$/;
/** The longest name the human can give a project. */
const MAX_NAME = 80;

export type { Notice, ProjectSummary };

/** How a hook or status line run names its session: the Claude Code pid, its cwd. */
export type SessionMatch = { claudePid?: number; cwd?: string };

export type HubEvent = { type: 'projects' } | { type: 'notice'; notice: Notice };

/** How long close() waits for pushes in flight before saving anyway. */
const SETTLE_MS = 2000;

/** One project folder: its cards, its files on disk, and the sessions working in it. */
export class Project {
  readonly key: string;
  readonly path: string;
  readonly store: SessionStore;
  readonly files: ProjectFiles;
  readonly sessions = new Set<SessionLink>();
  readonly #liveListeners = new Set<() => void>();
  /** Set when state.json couldn't be read: the project is read-only and empty, and never saved. */
  readonly unreadable: string | undefined;
  /** Removed by the human: never saved again. */
  #removed = false;
  /** The human's name for the project, if they renamed it; wins over the session's. */
  #label: string | undefined;
  /** The name without a rename: the last session's, else the folder's. */
  #defaultName: string;
  #pinned: boolean;
  #order: number | undefined;

  constructor(options: { home: string; path: string; name?: string; now?: () => number }) {
    this.path = options.path;
    this.key = projectKey(options.path);
    this.files = new ProjectFiles(options.home, this.key, {
      onError: (err) => log.error(`could not save ${this.path}:`, err),
    });
    const loaded = this.files.load();
    this.#defaultName = options.name ?? basename(options.path);
    this.#label = loaded.state?.name;
    this.#pinned = loaded.state?.pinned ?? false;
    this.#order = loaded.state?.order;
    const session = {
      id: this.key,
      name: this.#label ?? this.#defaultName,
      path: displayPath(options.path),
      delivery: 'poll' as const,
    };
    this.unreadable = loaded.error;
    if (loaded.error) {
      log.error(`${UNREADABLE_MESSAGE}: ${loaded.error}`);
      // In memory only: nothing on disk is touched.
      this.store = new SessionStore({ session, ...(options.now ? { now: options.now } : {}) });
    } else {
      this.store = new SessionStore({
        session,
        ...(options.now ? { now: options.now } : {}),
        ...(loaded.state ? { restore: loaded.state } : {}),
        attachments: AttachmentStore.restore(
          this.files.blobDir,
          loaded.state?.attachments ?? [],
          () => this.files.ensureDirs(),
        ),
      });
      const dropped = this.#dropUnusedBlobs();
      this.store.subscribe((event) => {
        if (this.#removed || event.type === 'session') return;
        this.files.scheduleSave(() => this.#saved());
        if (event.type === 'item' && event.item.owner?.startsWith('omp_')) this.files.flush();
      });
      // Pruned cards (and their images) leave the file too.
      const pruned = this.store.list().length !== (loaded.state?.items.length ?? 0);
      if (pruned || dropped) this.files.scheduleSave(() => this.#saved());
    }
    this.store.subscribe((event) => {
      if (event.type !== 'item' || event.message?.author !== 'human') return;
      this.#linkFor(event.item.owner)?.offer(event.item, event.message);
    });
    this.refreshSession();
  }

  /** A session attached under `name`: the project takes it unless the human renamed it. */
  sessionNamed(name: string): void {
    this.#defaultName = name;
    this.store.updateSession({ name: this.#label ?? name });
  }

  /** The human's name for the project; blank goes back to the default. Saved. */
  rename(name: string): void {
    if (this.unreadable !== undefined) {
      throw new DomainError(
        'invalid_state',
        'Its saved cards can’t be read, so it can’t be renamed.',
      );
    }
    const label = name.trim() || undefined;
    if (label && label.length > MAX_NAME) {
      throw new DomainError('invalid', `Keep the name to ${MAX_NAME} characters.`);
    }
    this.#label = label;
    this.store.updateSession({ name: label ?? this.#defaultName });
    this.files.scheduleSave(() => this.#saved());
  }

  /** Pinned to the top of the project list. */
  get pinned(): boolean {
    return this.#pinned;
  }

  /** Its place in its group, once the human ordered the list; undefined before. */
  get order(): number | undefined {
    return this.#order;
  }

  /** Pin or unpin, and place, in the list. Saved (in memory only if unreadable). */
  place(pinned: boolean, order: number | undefined): void {
    if (this.#pinned === pinned && this.#order === order) return;
    this.#pinned = pinned;
    this.#order = order;
    if (this.unreadable === undefined) this.files.scheduleSave(() => this.#saved());
  }

  /** Delete the project's files for good; nothing is saved after this. */
  remove(): void {
    this.#removed = true;
    this.files.remove();
  }

  /** The page's row for this project. */
  summary(): ProjectSummary {
    const counts = { awaiting_human: 0, awaiting_agent: 0, resolved: 0 };
    // Messages from the prompt bar are not cards to answer.
    for (const item of this.store.list()) if (item.kind !== 'prompt') counts[statusOf(item)]++;
    const { delivery, listening, activity, ended } = this.store.session;
    return {
      key: this.key,
      name: this.store.session.name,
      path: displayPath(this.path),
      session: { delivery, listening, activity, ended },
      needs: counts.awaiting_human,
      working: counts.awaiting_agent,
      resolved: counts.resolved,
      unreadable: this.unreadable !== undefined,
      pinned: this.#pinned,
      sessions: [...this.sessions]
        .map((l) => ({
          id: l.id,
          startedAt: l.startedAt,
          lastActiveAt: l.lastActiveAt,
          delivery: l.inbox.health,
          activity: l.activity.state,
        }))
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt),
      usage: this.#usage(),
    };
  }

  /** Its live sessions' status line reports, for the row: undefined when none reported. */
  #usage(): ProjectUsage | undefined {
    const reports = [...this.sessions].flatMap((l) => (l.usage ? [l.usage] : []));
    if (reports.length === 0) return undefined;
    return {
      context: reports.flatMap((r) => (typeof r.contextPct === 'number' ? [r.contextPct] : [])),
      costUsd: reports.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
      at: Math.max(...reports.map((r) => r.at)),
    };
  }

  /**
   * A message from the page's prompt bar, to session `sessionId` (default:
   * the most recently active). Throws invalid_state when no session is
   * connected, not_found for a session that isn't.
   */
  prompt(text: string, sessionId: string | undefined, clientId: string): HumanReplyResult {
    const live = [...this.sessions].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    if (live.length === 0) {
      throw new DomainError(
        'invalid_state',
        'No Claude session is open in this folder. Start one, then send again.',
      );
    }
    const target = sessionId === undefined ? live[0] : live.find((l) => l.id === sessionId);
    if (!target) {
      throw new DomainError('not_found', 'That Claude session has ended. Pick another.');
    }
    return this.store.postPrompt(target.id, { text, clientId });
  }

  /** Whether `owner` is a session attached to this project right now. */
  isLive(owner: string | undefined): boolean {
    return this.#linkFor(owner) !== undefined;
  }

  /** Told after a session attaches or leaves (the page's `ownerGone` may change). */
  onLiveChange(listener: () => void): () => void {
    this.#liveListeners.add(listener);
    return () => this.#liveListeners.delete(listener);
  }

  /** A session attached or left. */
  liveChanged(): void {
    for (const listener of [...this.#liveListeners]) listener();
  }

  /** The page's "deliver now": push every session's held answers. */
  deliverNow(): void {
    for (const link of this.sessions) link.activity.idle('human');
  }

  /**
   * The page shows one state for the project: the worst across its live
   * sessions (not checking, then busy, then unconfirmed, then live), or
   * ended when none is connected.
   */
  refreshSession(): void {
    let worst: Pick<SessionInfo, 'delivery' | 'listening' | 'activity'> | undefined;
    let worstRank = Infinity;
    for (const link of this.sessions) {
      const state = {
        delivery: link.inbox.health,
        listening: link.inbox.listening,
        activity: link.activity.state,
      };
      const rank = reachRank(state);
      if (rank < worstRank) [worst, worstRank] = [state, rank];
    }
    this.store.updateSession(
      worst
        ? { ...worst, ended: false }
        : { delivery: 'poll', listening: false, activity: 'unknown', ended: true },
    );
  }

  #linkFor(owner: string | undefined): SessionLink | undefined {
    if (owner === undefined) return undefined;
    for (const link of this.sessions) if (link.id === owner) return link;
    return undefined;
  }

  #saved(): SavedProject {
    return {
      ...this.store.snapshot(),
      path: this.path,
      attachments: this.store.attachments.refs(),
      ...(this.#label ? { name: this.#label } : {}),
      ...(this.#pinned ? { pinned: true } : {}),
      ...(this.#order !== undefined ? { order: this.#order } : {}),
    };
  }

  /**
   * Images of cards pruned on load (or left by a crash before a save) free
   * their space. Returns whether any saved reference was dropped.
   */
  #dropUnusedBlobs(): boolean {
    const used = new Set(
      this.store
        .list()
        .flatMap((i) => i.thread.flatMap((m) => m.attachments ?? []).map((a) => a.id)),
    );
    const held = this.store.attachments.refs().map((r) => r.id);
    const unused = held.filter((id) => !used.has(id));
    this.store.attachments.remove(unused);
    for (const name of existsSync(this.files.blobDir) ? readdirSync(this.files.blobDir) : []) {
      if (BLOB_NAME.test(name) && !this.store.attachments.has(name)) {
        rmSync(join(this.files.blobDir, name), { force: true });
      }
    }
    return unused.length > 0;
  }
}

/** The folder as the page shows it: under the home directory, as `~/…`. */
export function displayPath(path: string, home = homedir()): string {
  return path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

/** Lower is worse: not checking, busy, unconfirmed, live (as the page's reachOf sees it). */
function reachRank({
  delivery,
  listening,
  activity,
}: Pick<SessionInfo, 'delivery' | 'listening' | 'activity'>): number {
  if (listening) return 3;
  if (activity === 'busy' && delivery !== 'poll') return 1;
  if (delivery === 'channel_live') return 3;
  if (delivery === 'channel_unconfirmed') return 2;
  return 0;
}

interface Attached {
  link: SessionLink;
  project: Project;
  handlers: ToolHandlers;
  harness?: 'omp' | undefined;
  /** Record the client's latest MCP roots (attachments may be read from them). */
  setRoots: (roots: string[]) => void;
}

const text = (t: string): CallToolResult => ({ content: [{ type: 'text', text: t }] });
const failure = (t: string): CallToolResult => ({ ...text(t), isError: true });

export class Hub {
  readonly #options: HubOptions;
  readonly #now: () => number;
  readonly #idleExitMs: number;
  readonly #projects = new Map<string, Project>();
  /** The plan's limits as last reported by any session's status line. */
  #account: AccountUsage | undefined;
  readonly #sessions = new Map<string, Attached>();
  #web: WebServer | undefined;
  #idleTimer: ReturnType<typeof setInterval> | undefined;
  #idleSince = 0;
  #retiring = false;
  #retired = false;
  readonly #hubListeners = new Set<(event: HubEvent) => void>();

  constructor(options: HubOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
    this.#idleExitMs = options.idleExitMs ?? 30 * 60_000;
  }

  /** Serve the page (with a token that lives as long as this hub). */
  async start(): Promise<{ origin: string }> {
    this.#loadSaved();
    this.#web = await startWebServer({
      projects: (key) => {
        const project = this.#projects.get(key);
        return (
          project && {
            store: project.store,
            deliverNow: () => project.deliverNow(),
            prompt: (text: string, session: string | undefined, clientId: string) =>
              project.prompt(text, session, clientId),
            isLive: (owner?: string) => project.isLive(owner),
            onLiveChange: (listener: () => void) => project.onLiveChange(listener),
          }
        );
      },
      hub: {
        projects: () => this.projects(),
        onHubEvent: (listener) => this.onHubEvent(listener),
        clearResolved: (key) => this.clearResolved(key),
        removeProject: (key) => this.removeProject(key),
        renameProject: (key, name) => this.renameProject(key, name),
        pinProject: (key, pinned) => this.pinProject(key, pinned),
        orderProjects: (keys) => this.orderProjects(keys),
        account: () => this.account(),
      },
      token: generateToken(),
      port: this.#options.port,
      webRoot: this.#options.webRoot,
    });
    log.info(`web UI at ${this.#web.origin}`);
    this.#armIdle();
    return { origin: this.#web.origin };
  }

  /** A newer client asked this hub to go: it takes no new session. */
  get retiring(): boolean {
    return this.#retiring;
  }

  /**
   * A client speaking a newer protocol arrived: take no new session, and
   * exit (onRetire) once the sessions attached now have left.
   */
  retire(): void {
    if (!this.#retiring) log.info('a newer asyncPrompts asked this hub to go; retiring');
    this.#retiring = true;
    this.#retireIfDone();
  }

  /**
   * A client from a later build arrived. It speaks this protocol, so the
   * sessions attached now can move to the new hub too: go at once (onRetire),
   * and each reattaches there on its next call.
   */
  handOver(): void {
    if (this.#retired) return;
    log.info('a later build of asyncPrompts arrived; handing over to it');
    this.#retiring = true;
    this.#retired = true;
    this.#stopIdle();
    this.#options.onRetire?.();
  }

  #retireIfDone(): void {
    if (!this.#retiring || this.#retired || this.#sessions.size > 0) return;
    this.#retired = true;
    this.#stopIdle();
    this.#options.onRetire?.();
  }

  /**
   * Every project the page lists: those with a card or a connected session.
   * Pinned ones first, then the others. In each group, projects the human
   * never ordered come first (connected, then ended; each by name), then the
   * ones they ordered, in their order. Stable, so rows don't jump.
   */
  projects(): ProjectSummary[] {
    return this.#listed().map((p) => p.summary());
  }

  #listed(): Project[] {
    const listed = [...this.#projects.values()].filter(
      (p) => p.sessions.size > 0 || p.store.list().length > 0,
    );
    const rank = (p: Project) => (p.sessions.size > 0 ? 0 : 1);
    const placed = (p: Project) => (p.order === undefined ? 0 : 1);
    return listed.sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        placed(a) - placed(b) ||
        (a.order ?? 0) - (b.order ?? 0) ||
        rank(a) - rank(b) ||
        a.store.session.name.localeCompare(b.store.session.name) ||
        a.key.localeCompare(b.key),
    );
  }

  /**
   * The human's "Pin" / "Unpin" for project `key`: pinned, it goes to the end
   * of the pinned group; unpinned, to the top of the others. The group it
   * joins keeps its order as shown.
   */
  pinProject(key: string, pinned: boolean): void {
    const project = this.#known(key);
    if (project.pinned === pinned) return;
    const group = this.#listed().filter((p) => p.pinned === pinned && p !== project);
    const ordered = pinned ? [...group, project] : [project, ...group];
    ordered.forEach((p, i) => {
      p.place(pinned, i);
    });
    this.#emitHub({ type: 'projects' });
  }

  /** The human's new order for one group of the list (all pinned, or none). */
  orderProjects(keys: readonly string[]): void {
    const projects = keys.map((k) => this.#known(k));
    if (new Set(keys).size !== keys.length) {
      throw new DomainError('invalid', 'A project is listed twice.');
    }
    const pinned = projects[0]?.pinned ?? false;
    if (projects.some((p) => p.pinned !== pinned)) {
      throw new DomainError('invalid', 'Order the pinned and the other projects separately.');
    }
    projects.forEach((p, i) => {
      p.place(pinned, i);
    });
    this.#emitHub({ type: 'projects' });
  }

  /** Told when the project list changes, and when Claude writes on an open card. */
  onHubEvent(listener: (event: HubEvent) => void): () => void {
    this.#hubListeners.add(listener);
    return () => this.#hubListeners.delete(listener);
  }

  #emitHub(event: HubEvent): void {
    for (const listener of [...this.#hubListeners]) {
      try {
        listener(event);
      } catch (err) {
        log.error('hub listener failed:', err);
      }
    }
  }

  /** Track a project: keep it, and tell hub listeners about its changes. */
  #add(project: Project): Project {
    this.#projects.set(project.key, project);
    project.store.subscribe((event) => {
      if (event.type === 'item') {
        const { item, message } = event;
        if (message?.author === 'agent' && item.resolution.state !== 'resolved') {
          this.#emitHub({
            type: 'notice',
            notice: {
              project: project.key,
              projectName: project.store.session.name,
              itemId: item.id,
              title: item.humanTitle ?? item.title,
              // A re-post keeps the card's version count going: only a new card is at 1.
              what: message.event === 'post' ? (item.version === 1 ? 'new' : 'rewrote') : 'reply',
            },
          });
        }
      }
      this.#emitHub({ type: 'projects' });
    });
    return project;
  }

  /**
   * Projects saved by earlier hubs, so the page lists them (and they can be
   * answered) before any session attaches. An unreadable one is left for its
   * next attach, which reports it.
   */
  #loadSaved(): void {
    for (const key of listSavedKeys(this.#options.home)) {
      if (this.#projects.has(key)) continue;
      const { state, error } = new ProjectFiles(this.#options.home, key).load();
      if (!state || error || projectKey(state.path) !== key) {
        log.error(`not listing saved project ${key}: ${error ?? 'its path does not match'}`);
        continue;
      }
      try {
        this.#add(
          new Project({
            home: this.#options.home,
            path: state.path,
            ...(this.#options.now ? { now: this.#options.now } : {}),
          }),
        );
      } catch (err) {
        // One bad folder must not keep the hub (and every other project) down.
        log.error(`not listing saved project ${key}:`, err);
      }
    }
  }

  /** The human's "Clear resolved cards" for project `key`: the count removed. */
  clearResolved(key: string): number {
    return this.#known(key).store.clearResolved().length;
  }

  /** The human's "Rename…" for project `key`; blank resets it. */
  renameProject(key: string, name: string): void {
    this.#known(key).rename(name);
    this.#emitHub({ type: 'projects' });
  }

  /**
   * The human's "Remove project": its cards, open ones included, and its
   * files, for good. Only with no session connected, so no Claude session
   * loses cards it is working on.
   */
  removeProject(key: string): void {
    const project = this.#known(key);
    if (project.sessions.size > 0) {
      throw new DomainError('invalid_state', 'Close its Claude sessions first.');
    }
    this.#projects.delete(key);
    project.remove();
    this.#web?.revokeCodes(key);
    log.info(`removed project ${project.path}`);
    this.#emitHub({ type: 'projects' });
  }

  #known(key: string): Project {
    const project = this.#projects.get(key);
    if (!project) throw new DomainError('not_found', 'No such project.');
    return project;
  }

  /** The project this hub holds under `key`, if loaded. */
  project(key: string): Project | undefined {
    return this.#projects.get(key);
  }

  async attach(
    hello: Hello,
    transport: SessionTransport,
  ): Promise<{ sessionId: string; projectKey: string }> {
    if (
      hello.harness === 'omp'
        ? !/^omp_[0-9a-fA-F]{48}$/.test(hello.sessionId) || hello.delivery !== 'channel'
        : hello.sessionId.startsWith('omp_')
    ) {
      throw new Error('invalid session id or delivery mode for this harness');
    }
    const web = this.#requireWeb();
    const path = await realpath(hello.roots[0] ?? hello.cwd);
    // Everything below is synchronous: checked once, it holds. A stale hello
    // must not replace (and so close) the live connection that came after it.
    if (transport.closed?.()) throw new AttachAbandoned();
    const key = projectKey(path);
    let project = this.#projects.get(key);
    if (!project) {
      project = this.#add(
        new Project({
          home: this.#options.home,
          path,
          name: hello.sessionName,
          ...(this.#options.now ? { now: this.#options.now } : {}),
        }),
      );
    }
    const p = project;
    // The thin server's own id, so its cards stay its own across hub restarts
    // and reconnects. If that id is attached right now (a reconnect the hub
    // hasn't seen close yet), the latest connection wins: see #replace.
    const id = hello.sessionId;
    let previous = this.#sessions.get(id);
    if (previous && previous.project !== p) {
      // Another folder now: an ordinary leave from the old one, then attach.
      previous.link.transport.close?.();
      this.detach(id);
      previous = undefined;
    }
    const { store } = p;
    const isLive = (owner?: string) => p.isLive(owner);
    const inbox = new Inbox(store, {
      mode: hello.delivery,
      sessionId: id,
      isLive,
      onStatus: () => p.refreshSession(),
    });
    const activity = new AgentActivity({ now: this.#now, onChange: () => p.refreshSession() });
    const link = new SessionLink({
      id,
      projectKey: key,
      parentPid: hello.parentPid,
      cwd: hello.cwd,
      store,
      inbox,
      activity,
      transport,
      harness: hello.harness,
      persist: () => p.files.flush(),
      now: this.#now,
    });
    let roots = hello.roots;
    const handlers = createToolHandlers({
      store,
      inbox,
      activity,
      sessionId: id,
      harness: hello.harness,
      claim: makeClaim(store, id, isLive),
      ui: new LinkUi({
        server: async () => web,
        projectKey: key,
        allowOpen: hello.allowOpen,
      }),
      readAttachment: createFileReader(async () => (roots.length ? roots : [hello.cwd]), {
        base: hello.cwd,
      }),
      earlierCount: makeEarlierCount(store, id, isLive),
      isLive,
    });
    const attached: Attached = {
      link,
      project: p,
      harness: hello.harness,
      handlers,
      setRoots: (r) => {
        roots = r;
      },
    };
    if (previous) {
      this.#replace(previous, attached);
    } else {
      p.sessions.add(link);
      this.#sessions.set(id, attached);
    }
    this.#stopIdle();
    // The page names the project after the session that attached last, unless renamed.
    p.sessionNamed(hello.sessionName);
    p.refreshSession();
    if (!previous) p.liveChanged(); // a replaced session never stopped being live
    if (hello.harness === 'omp') link.flush();
    this.#emitHub({ type: 'projects' });
    return { sessionId: id, projectKey: key };
  }

  /**
   * The same session on a new connection: swap its link in place, in one
   * step, so it never stops being live (no orphaned cards, no page change,
   * no woken get_updates, no revoked launch codes, no idle clock). The old
   * connection is closed: its calls in flight are aborted and its blocked
   * get_updates released. Answers it never confirmed are still pending, and
   * go to the new link.
   */
  #replace(previous: Attached, next: Attached): void {
    const { project } = previous;
    const id = next.link.id;
    log.info(`session ${id.slice(0, 8)}… attached again; closing its older connection`);
    project.sessions.delete(previous.link);
    project.sessions.add(next.link);
    this.#sessions.set(id, next);
    previous.link.dispose();
    previous.link.transport.close?.();
    // Claude Code's turn state didn't change with the connection: hooks,
    // busy or idle, and what is left of a busy timeout all carry over.
    next.link.activity.continueFrom(previous.link.activity);
    next.link.flush();
  }

  /**
   * The session left. With `transport`, only if that is still its connection:
   * an old connection closing late must not detach the session that replaced it.
   */
  detach(sessionId: string, transport?: SessionTransport): void {
    const attached = this.#sessions.get(sessionId);
    if (!attached) return;
    if (transport && attached.link.transport !== transport) return;
    const { link, project } = attached;
    this.#sessions.delete(sessionId);
    project.sessions.delete(link);
    link.dispose();
    project.refreshSession();
    project.liveChanged();
    this.#emitHub({ type: 'projects' });
    // Its cards are orphans now: a get_updates blocked in another session may take them.
    for (const other of project.sessions) other.inbox.wake();
    // A launch link must not outlive the last session that could hand it out.
    if (project.sessions.size === 0) this.#web?.revokeCodes(project.key);
    if (this.#sessions.size === 0) this.#armIdle();
    this.#retireIfDone();
  }

  async call(
    sessionId: string,
    name: ToolName,
    args: unknown,
    signal: AbortSignal,
    roots: string[],
  ): Promise<CallToolResult> {
    const attached = this.#sessions.get(sessionId);
    if (!attached) throw new Error(`unknown session ${sessionId}`);
    if (!Object.hasOwn(TOOL_DEFS, name)) return failure(`Unknown tool "${name}".`);
    if (attached.project.unreadable && name !== 'hook_activity') {
      return failure(UNREADABLE_MESSAGE);
    }
    attached.setRoots(roots);
    if (attached.harness === 'omp') {
      if (!['ask', 'reply', 'ui_link'].includes(name))
        return failure('This tool is not available for OMP.');
      if (name === 'ask') {
        const input = args as { items?: unknown } | null;
        if (
          !Array.isArray(input?.items) ||
          input.items.some(
            (item: { kind?: unknown; allow_other?: unknown }) =>
              item?.kind !== 'single_choice' || item.allow_other === true,
          )
        ) {
          return failure('OMP supports single-choice questions without other answers only.');
        }
      }
      if (name === 'reply' && (args as { update?: unknown } | null)?.update !== undefined) {
        return failure('OMP questions cannot be changed.');
      }
      if (name === 'reply') {
        const itemId = (args as { item_id?: unknown } | null)?.item_id;
        if (typeof itemId !== 'string' || attached.project.store.get(itemId)?.owner !== sessionId) {
          return failure('This question belongs to another session.');
        }
      }
    }
    attached.link.lastActiveAt = this.#now();
    const parsed = z.object(TOOL_DEFS[name].inputSchema).safeParse(args ?? {});
    if (!parsed.success) return failure(z.prettifyError(parsed.error));
    const handler = attached.handlers[name] as (
      a: unknown,
      s: AbortSignal,
    ) => Promise<CallToolResult>;
    const result = await handler(parsed.data, signal);
    if (attached.harness === 'omp' && !result.isError) attached.project.files.flush();
    return result;
  }

  questions(sessionId: string): Item[] {
    const attached = this.#ompSession(sessionId);
    return attached.project.store
      .list()
      .filter(
        (item) =>
          item.owner === sessionId &&
          (item.resolution.state === 'open' ||
            item.thread.some((message) => message.delivery && message.delivery !== 'delivered')),
      );
  }

  answer(
    sessionId: string,
    itemId: string,
    revision: string,
    choice: string,
    note: string,
    clientId: string,
  ): void {
    const attached = this.#ompSession(sessionId);
    const item = attached.project.store.get(itemId);
    if (!item || item.owner !== sessionId || item.kind !== 'single_choice') {
      throw new DomainError('not_found', 'No owned question with that id.');
    }
    attached.project.store.humanReply(
      itemId,
      humanReplySchema.parse({
        revision,
        choices: [choice],
        text: note,
        clientId,
      }),
    );
    attached.project.files.flush();
  }

  withdraw(sessionId: string, itemId: string): void {
    const attached = this.#ompSession(sessionId);
    attached.project.store.withdraw(itemId, sessionId);
    attached.project.files.flush();
  }

  #ompSession(sessionId: string): Attached {
    const attached = this.#sessions.get(sessionId);
    if (attached?.harness !== 'omp') throw new Error('not an OMP session');
    if (attached.project.unreadable) throw new Error(UNREADABLE_MESSAGE);
    return attached;
  }

  /**
   * A hook says a Claude session went busy or idle. Matched by the Claude
   * Code pid, else by cwd when exactly one session has it; otherwise ignored.
   */
  activity(match: SessionMatch, state: 'busy' | 'idle'): void {
    const targets = this.#match(match, `activity ${state}`);
    for (const link of targets) {
      link.lastActiveAt = this.#now();
      if (state === 'busy') link.activity.busy('hook');
      else link.activity.idle('hook');
    }
  }

  /**
   * The status line reported on a Claude session: its context and cost go on
   * the session (matched like `activity`), plan limits are account-wide, so
   * they are kept from any report that has them.
   */
  usage(match: SessionMatch, report: UsageReport): void {
    const at = this.#now();
    const targets = this.#match(match);
    for (const link of targets) {
      link.usage = { contextPct: report.contextPct, costUsd: report.costUsd, at };
    }
    const { fiveHour, sevenDay, spend } = report;
    if (fiveHour || sevenDay || spend) {
      this.#account = {
        ...(fiveHour && { fiveHour }),
        ...(sevenDay && { sevenDay }),
        ...(spend && { spend }),
        at,
      };
    }
    if (targets.length || fiveHour || sevenDay || spend) this.#emitHub({ type: 'projects' });
  }

  /** The plan's limits, account-wide, without windows past their reset; undefined when none. */
  account(): AccountUsage | undefined {
    const a = this.#account;
    if (!a) return undefined;
    const now = this.#now();
    const live = <T extends { resetsAt: number }>(w: T | undefined) =>
      w && w.resetsAt > now ? w : undefined;
    const fiveHour = live(a.fiveHour);
    const sevenDay = live(a.sevenDay);
    const spend = live(a.spend);
    if (!fiveHour && !sevenDay && !spend) return undefined;
    return {
      ...(fiveHour && { fiveHour }),
      ...(sevenDay && { sevenDay }),
      ...(spend && { spend }),
      at: a.at,
    };
  }

  /**
   * The sessions a hook or status line run belongs to: by the Claude Code
   * pid, else by cwd when exactly one session has it; otherwise none.
   */
  #match(match: SessionMatch, what?: string): SessionLink[] {
    const links = [...this.#sessions.values()].map((a) => a.link);
    const byPid = links.filter(
      (l) => match.claudePid !== undefined && l.parentPid === match.claudePid,
    );
    if (byPid.length) return byPid;
    const byCwd = links.filter((l) => match.cwd !== undefined && l.cwd === match.cwd);
    const targets = byCwd.length === 1 ? byCwd : [];
    // Only the unusual cases are logged: a pid match is every hook, every turn.
    // Status line runs aren't: every Claude session has one, most without us.
    if (what === undefined) return targets;
    const detail = `${what}, pid ${match.claudePid ?? '-'}, cwd ${match.cwd ?? '-'}`;
    log.info(targets.length ? `matched by cwd (${detail})` : `ignored (${detail})`);
    return targets;
  }

  /** The current single-use link to project `key`'s page. */
  shareUrl(key: string): string {
    return this.#requireWeb().shareUrl(key);
  }

  /** A fresh single-use link to project `key`'s page (one per browser tab). */
  launchUrl(key: string): string {
    return this.#requireWeb().launchUrl(key);
  }

  /** Stop serving and write every project to disk. */
  async close(): Promise<void> {
    this.#stopIdle();
    const links = [...this.#sessions.values()].map((a) => a.link);
    // Released inboxes take nothing more; pushes already written still mark delivery.
    for (const link of links) link.dispose();
    this.#sessions.clear();
    // A transport that never answers must not keep the hub from exiting.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(links.map((link) => link.settled())),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SETTLE_MS);
      }),
    ]);
    clearTimeout(timer);
    for (const project of this.#projects.values()) {
      try {
        project.files.flush();
      } catch (err) {
        log.error(`could not save ${project.path}:`, err);
      }
    }
    await this.#web?.close();
    this.#web = undefined;
  }

  #requireWeb(): WebServer {
    if (!this.#web) throw new Error('the hub is not started');
    return this.#web;
  }

  /**
   * With no session attached, check now and then; exit once there has been
   * no session and no open tab for `idleExitMs`.
   */
  #armIdle(): void {
    if (this.#idleTimer || this.#sessions.size > 0 || this.#retiring) return;
    this.#idleSince = this.#now();
    const every = Math.min(60_000, this.#idleExitMs);
    this.#idleTimer = setInterval(() => {
      if (this.#sessions.size > 0) return this.#stopIdle();
      if ((this.#web?.connectedClients() ?? 0) > 0) {
        this.#idleSince = this.#now();
        return;
      }
      if (this.#now() - this.#idleSince >= this.#idleExitMs) {
        this.#stopIdle();
        this.#options.onIdleExit?.();
      }
    }, every);
    this.#idleTimer.unref?.();
  }

  #stopIdle(): void {
    clearInterval(this.#idleTimer);
    this.#idleTimer = undefined;
  }
}
