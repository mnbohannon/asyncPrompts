import { type DragEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import type { HubClient } from '../api/client';
import type { AccountUsage, ProjectSummary } from '../api/types';
import { markPressDismissed } from '../lib/dismiss';
import { cx } from '../lib/format';
import { movedBy, movedTo } from '../lib/order';
import { REACH_LABEL, reachOf } from '../lib/reach';
import { projectHashOf, selectProject } from '../lib/route';
import { totalLine } from '../state/projects';
import { CheckIcon, GripIcon, MoreIcon, PanelIcon, PinIcon } from './Icons';
import { SessionsLine, UsageBox } from './Usage';

export interface SidebarProps {
  projects: readonly ProjectSummary[];
  selected: string;
  client: HubClient;
}

const connected = (p: ProjectSummary) => !p.session.ended;

/** The row's state, in the header pill's words. */
function stateOf(p: ProjectSummary): { label: string; tone: string } {
  if (p.unreadable) return { label: 'Can’t read saved cards', tone: 'danger' };
  if (!connected(p)) return { label: 'Session ended', tone: 'ended' };
  if (p.session.omp)
    return { label: p.session.omp === 'only' ? 'OMP connected' : 'OMP and Claude', tone: 'live' };
  const reach = reachOf(p.session);
  return { label: REACH_LABEL[reach], tone: reach };
}

const openCount = (p: ProjectSummary) => p.needs + p.working;

/** The projects of `p`'s group (pinned, or the others), in list order. */
const groupOf = (projects: readonly ProjectSummary[], p: ProjectSummary) =>
  projects.filter((q) => q.pinned === p.pinned);

const DRAG_TYPE = 'application/x-asyncprompts-project';

/** Move `p` `by` places within its group; nothing is sent when it can't move. */
function moveProject(
  client: HubClient,
  projects: readonly ProjectSummary[],
  p: ProjectSummary,
  by: number,
): Promise<unknown> {
  const group = groupOf(projects, p).map((q) => q.key);
  const keys = movedBy(group, p.key, by);
  if (keys.every((k, i) => group[i] === k)) return Promise.resolve();
  return client.order(keys);
}

/** The needs-you badge, or a tick when nothing is open. */
function Badge({ p }: { p: ProjectSummary }) {
  if (p.needs > 0) {
    return (
      <span className="sidebar__badge" title={`${p.needs} need you`}>
        {p.needs}
        <span className="sr"> need you</span>
      </span>
    );
  }
  if (openCount(p) === 0) {
    return (
      <span className="sidebar__done" title="Nothing open">
        <CheckIcon size={14} />
        <span className="sr">Nothing open</span>
      </span>
    );
  }
  return null;
}

const go = (key: string, selected: string) => (e: React.MouseEvent) => {
  e.preventDefault();
  if (key !== selected) selectProject(key, 'push');
};

/**
 * Every project the hub knows, with what needs you in each: a rail on the
 * left on wide windows (`variant="rail"`), a strip of tabs under the header
 * on narrow ones (`variant="tabs"`). CSS shows one of the two.
 */
export function Sidebar({
  projects,
  selected,
  client,
  variant,
  collapsed = false,
  onCollapse,
  account = null,
}: SidebarProps & {
  variant: 'rail' | 'tabs';
  /** The plan's limits from the status line (rail only). */
  account?: AccountUsage | null;
  /** The rail folded to a thin strip (remembered by Shell). */
  collapsed?: boolean;
  onCollapse?: (collapsed: boolean) => void;
}) {
  // Focus follows the toggle: the button pressed is replaced by the other.
  const toggled = useRef(false);
  const toggle = useRef<HTMLButtonElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the rail folds or opens
  useEffect(() => {
    if (!toggled.current) return;
    toggled.current = false;
    toggle.current?.focus();
  }, [collapsed]);
  const flip = () => {
    toggled.current = true;
    onCollapse?.(!collapsed);
  };

  if (variant === 'tabs') {
    const current = projects.find((p) => p.key === selected);
    return (
      <nav className="ptabs" aria-label="Projects">
        <ul>
          {projects.map((p) => {
            const { tone } = stateOf(p);
            return (
              <li key={p.key} className={cx('ptab', !connected(p) && 'is-ended')}>
                <a
                  href={projectHashOf(p.key)}
                  aria-current={p.key === selected ? 'page' : undefined}
                  title={`${p.path} · ${stateOf(p).label}`}
                  onClick={go(p.key, selected)}
                >
                  <i className="pdot" data-tone={tone} aria-hidden="true" />
                  {p.name}
                  <Badge p={p} />
                </a>
              </li>
            );
          })}
        </ul>
        {current && (
          <ProjectMenu project={current} projects={projects} selected={selected} client={client} />
        )}
      </nav>
    );
  }

  if (collapsed) {
    const needs = projects.reduce((n, p) => n + p.needs, 0);
    return (
      <aside className="sidebar sidebar--collapsed">
        <button
          ref={toggle}
          type="button"
          className="sidebar__toggle"
          aria-label="Show project list"
          title="Show project list"
          onClick={flip}
        >
          <PanelIcon open={false} />
        </button>
        {needs > 0 && (
          <span className="sidebar__badge" title={`${needs} need you across every project`}>
            {needs}
          </span>
        )}
      </aside>
    );
  }

  return (
    <nav className="sidebar" aria-label="Projects">
      <div className="sidebar__top">
        <h2 className="sidebar__head">Projects</h2>
        {onCollapse && (
          <button
            ref={toggle}
            type="button"
            className="sidebar__toggle"
            aria-label="Collapse project list"
            title="Collapse project list"
            onClick={flip}
          >
            <PanelIcon />
          </button>
        )}
      </div>
      <p className="sidebar__total">{totalLine(projects)}</p>
      {/* Only the projects scroll: the plan usage and the note stay in view. */}
      <div className="sidebar__scroll">
        <ProjectList projects={projects} selected={selected} client={client} />
      </div>
      <UsageBox account={account} projects={projects} selected={selected} />
      <p className="sidebar__foot">
        Each project joins this list with its first card. Ended sessions stay until you remove them.
      </p>
    </nav>
  );
}

/**
 * The rail's rows: a "Pinned" group above the others when anything is
 * pinned. Rows move within their group by drag (the grip), ⌥↑ / ⌥↓ on the
 * row, or the ⋯ menu; the hub keeps the order.
 */
function ProjectList({
  projects,
  selected,
  client,
}: {
  projects: readonly ProjectSummary[];
  selected: string;
  client: HubClient;
}) {
  // The row being dragged, and where it would land: before or after `key`.
  const [dragging, setDragging] = useState<ProjectSummary | null>(null);
  const [drop, setDrop] = useState<{ key: string; after: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pinned = projects.filter((p) => p.pinned);
  const others = projects.filter((p) => !p.pinned);

  const send = (call: () => Promise<unknown>) => {
    setError(null);
    call().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : 'That didn’t work. Try again.');
    });
  };
  const move = (p: ProjectSummary, by: number) => send(() => moveProject(client, projects, p, by));

  const onKey = (p: ProjectSummary) => (e: KeyboardEvent) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    move(p, e.key === 'ArrowUp' ? -1 : 1);
  };
  const over = (p: ProjectSummary) => (e: DragEvent) => {
    if (!dragging || dragging.pinned !== p.pinned) return; // never across the Pinned line
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const box = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    if (drop?.key !== p.key || drop.after !== after) setDrop({ key: p.key, after });
  };
  const dropOn = (p: ProjectSummary) => (e: DragEvent) => {
    e.preventDefault();
    if (!dragging || dragging.pinned !== p.pinned || !drop) return end();
    const group = groupOf(projects, p).map((q) => q.key);
    const rest = group.filter((k) => k !== dragging.key);
    const keys = movedTo(group, dragging.key, rest.indexOf(drop.key) + (drop.after ? 1 : 0));
    if (!keys.every((k, i) => group[i] === k)) send(() => client.order(keys));
    end();
  };
  const end = () => {
    setDragging(null);
    setDrop(null);
  };

  const row = (p: ProjectSummary) => {
    const { label, tone } = stateOf(p);
    return (
      <li
        key={p.key}
        data-key={p.key}
        className={cx(
          'prow',
          p.key === selected && 'is-selected',
          !connected(p) && 'is-ended',
          dragging?.key === p.key && 'is-dragging',
          drop?.key === p.key && (drop.after ? 'is-drop-after' : 'is-drop-before'),
        )}
        onDragOver={over(p)}
        onDrop={dropOn(p)}
      >
        <span
          className="prow__grip"
          draggable
          title="Drag to move (or ⌥↑ / ⌥↓ on the row)"
          aria-hidden="true"
          onDragStart={(e) => {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData(DRAG_TYPE, p.key);
            const li = e.currentTarget.closest('li');
            if (li) e.dataTransfer.setDragImage(li, 20, 20);
            setDragging(p);
          }}
          onDragEnd={end}
        >
          <GripIcon size={12} />
        </span>
        <a
          className="prow__link"
          href={projectHashOf(p.key)}
          aria-current={p.key === selected ? 'page' : undefined}
          aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
          onClick={go(p.key, selected)}
          onKeyDown={onKey(p)}
        >
          <span className="prow__name">{p.name}</span>
          <span className="prow__path">{p.path}</span>
          <span className="prow__state">
            <i className="pdot" data-tone={tone} aria-hidden="true" />
            {label}
            {connected(p) && p.working > 0 && ` · ${p.working} working`}
          </span>
          {p.usage && <SessionsLine usage={p.usage} />}
        </a>
        <span className="prow__side">
          <Badge p={p} />
          <ProjectMenu project={p} projects={projects} selected={selected} client={client} />
        </span>
      </li>
    );
  };

  return (
    <>
      {pinned.length > 0 && (
        <h3 className="sidebar__group">
          <PinIcon size={12} />
          Pinned
        </h3>
      )}
      {pinned.length > 0 && (
        <ul className="sidebar__list" aria-label="Pinned projects">
          {pinned.map(row)}
        </ul>
      )}
      {pinned.length > 0 && others.length > 0 && (
        <h3 className="sidebar__group sidebar__group--others">Others</h3>
      )}
      {others.length > 0 && <ul className="sidebar__list">{others.map(row)}</ul>}
      {error && (
        <p className="sidebar__error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/** Why a menu item can't be used right now, shown under its label. */
const Why = ({ children }: { children: string }) => (
  <span className="prio-menu__why">{children}</span>
);

/** A project's "⋯" menu: rename it, clear its resolved cards, or remove it. */
function ProjectMenu({
  project,
  projects,
  selected,
  client,
}: {
  project: ProjectSummary;
  projects: readonly ProjectSummary[];
  selected: string;
  client: HubClient;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const close = (refocus: boolean) => {
    setOpen(false);
    setConfirming(false);
    setRenaming(false);
    setError(null);
    if (refocus) button.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const box = menu.current;
    box
      ?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"]), button')
      ?.focus();
    const outside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!box?.contains(target) && !button.current?.contains(target)) {
        markPressDismissed();
        setOpen(false);
        setConfirming(false);
        setRenaming(false);
        setError(null);
      }
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open]);

  useEffect(() => {
    if (confirming) menu.current?.querySelector<HTMLElement>('.pmenu__cancel')?.focus();
  }, [confirming]);

  useEffect(() => {
    if (!renaming) return;
    const field = menu.current?.querySelector<HTMLInputElement>('.pmenu__rename input');
    field?.focus();
    field?.select();
  }, [renaming]);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    if (e.key === 'Tab' && (confirming || renaming)) {
      // Keep focus inside the form until it is saved or cancelled.
      const choices = [
        ...(menu.current?.querySelectorAll<HTMLElement>(
          '.pmenu__rename input, .pmenu__actions button',
        ) ?? []),
      ];
      const at = choices.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      choices[(at + (e.shiftKey ? -1 : 1) + choices.length) % choices.length]?.focus();
      return;
    }
    if (e.key === 'Tab') return close(false);
    if (confirming || renaming || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    e.preventDefault();
    const items = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const step = e.key === 'ArrowDown' ? 1 : -1;
    items[(at + step + items.length) % items.length]?.focus();
  };

  const run = async (action: () => Promise<unknown>, after?: () => void) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      after?.();
      close(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That didn’t work. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const live = connected(project);
  const n = openCount(project);
  const group = groupOf(projects, project);
  const first = group[0]?.key === project.key;
  const last = group.at(-1)?.key === project.key;
  const removeText =
    n > 0
      ? `Remove ${project.name}? This deletes its ${n} open ${n === 1 ? 'card' : 'cards'} for good.`
      : `Remove ${project.name}? This deletes its saved cards for good.`;

  return (
    <span className="pmenu-wrap">
      <button
        ref={button}
        type="button"
        className="icon-btn pmenu__btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`More for ${project.name}`}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        <MoreIcon />
      </button>
      {open && (
        // biome-ignore lint/a11y/noStaticElementInteractions: keys of the menu inside
        <div ref={menu} className="prio-menu pmenu" onKeyDown={onKey}>
          {renaming ? (
            <form
              className="pmenu__rename"
              aria-label={`Rename ${project.name}`}
              onSubmit={(e) => {
                e.preventDefault();
                void run(
                  () => client.rename(project.key, name),
                  () => button.current?.focus(),
                );
              }}
            >
              <label>
                Name
                <input
                  type="text"
                  value={name}
                  maxLength={80}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <p className="pmenu__hint">Leave it blank to use the folder’s name.</p>
              <div className="pmenu__actions">
                <button
                  type="button"
                  className="btn btn--quiet pmenu__cancel"
                  onClick={() => close(true)}
                >
                  Cancel
                </button>
                <button type="submit" className="btn" aria-disabled={busy || undefined}>
                  Save
                </button>
              </div>
            </form>
          ) : confirming ? (
            <div
              className="pmenu__confirm"
              role="alertdialog"
              aria-label={`Remove ${project.name}`}
            >
              <p>{removeText}</p>
              <div className="pmenu__actions">
                <button
                  type="button"
                  className="btn btn--quiet pmenu__cancel"
                  onClick={() => close(true)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn--danger"
                  aria-disabled={busy || undefined}
                  onClick={() =>
                    run(
                      () => client.remove(project.key),
                      () => {
                        // This tab leaves the project it removed.
                        if (project.key !== selected) return;
                        const next = projects.find((p) => p.key !== project.key);
                        if (next) selectProject(next.key, 'replace');
                      },
                    )
                  }
                >
                  Remove
                </button>
              </div>
            </div>
          ) : (
            <div id={menuId} role="menu" aria-label={`${project.name}`}>
              <button
                type="button"
                role="menuitem"
                className="prio-menu__item"
                aria-disabled={busy || undefined}
                onClick={() => void run(() => client.pin(project.key, !project.pinned))}
              >
                {project.pinned ? 'Unpin' : 'Pin to top'}
              </button>
              <button
                type="button"
                role="menuitem"
                className="prio-menu__item"
                aria-disabled={first || busy || undefined}
                aria-keyshortcuts="Alt+ArrowUp"
                onClick={() => {
                  if (!first) void run(() => moveProject(client, projects, project, -1));
                }}
              >
                Move up
                <span className="pmenu__kbd" aria-hidden="true">
                  ⌥↑
                </span>
                {first && <Why>Already first in its group</Why>}
              </button>
              <button
                type="button"
                role="menuitem"
                className="prio-menu__item"
                aria-disabled={last || busy || undefined}
                aria-keyshortcuts="Alt+ArrowDown"
                onClick={() => {
                  if (!last) void run(() => moveProject(client, projects, project, 1));
                }}
              >
                Move down
                <span className="pmenu__kbd" aria-hidden="true">
                  ⌥↓
                </span>
                {last && <Why>Already last in its group</Why>}
              </button>
              <hr className="pmenu__rule" />
              <button
                type="button"
                role="menuitem"
                className="prio-menu__item"
                aria-disabled={project.unreadable || undefined}
                onClick={() => {
                  if (project.unreadable) return;
                  setName(project.name);
                  setRenaming(true);
                }}
              >
                Rename…
                {project.unreadable && <Why>Its saved cards can’t be read</Why>}
              </button>
              <button
                type="button"
                role="menuitem"
                className="prio-menu__item"
                aria-disabled={project.resolved === 0 || busy || undefined}
                onClick={() => {
                  if (project.resolved > 0) void run(() => client.clear(project.key));
                }}
              >
                Clear resolved cards
                {project.resolved === 0 && <Why>No resolved cards yet</Why>}
              </button>
              <button
                type="button"
                role="menuitem"
                className="prio-menu__item"
                aria-disabled={live || undefined}
                onClick={() => {
                  if (!live) setConfirming(true);
                }}
              >
                Remove project…
                {live && <Why>Close its Claude sessions first</Why>}
              </button>
            </div>
          )}
          {error && (
            <p className="prio-menu__note" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </span>
  );
}
