import { useEffect, useMemo, useRef, useState } from 'react';
import { App } from './App';
import { createHubClient } from './api/client';
import type { LiveSession, Notice } from './api/types';
import { openCardInAddress } from './components/FullScreen';
import { Gate } from './components/Gate';
import { Sidebar } from './components/Sidebar';
import { noticeTitle, notify } from './lib/notify';
import { selectProject, useSelectedProject } from './lib/route';
import { createProjectsStore, useProjects } from './state/projects';
import { connect, createAppStore, useAppState } from './state/store';

const NO_SESSIONS: readonly LiveSession[] = [];

/** The project list folded to a strip, remembered in this browser. */
const RAIL_KEY = 'asyncPrompts.rail';

/**
 * The page: every project in the sidebar, the selected one's cards beside
 * it. One stream per tab (a browser allows only ~6 connections per host)
 * carries both. Switching remounts the cards for that project (no reload);
 * drafts and filters are kept per project, so nothing typed is lost.
 */
export function Shell({ token, initialProject }: { token: string; initialProject: string }) {
  const selected = useSelectedProject(initialProject);
  const [projectsStore] = useState(createProjectsStore);
  const client = useMemo(() => createHubClient(token), [token]);
  // A fresh store per project: its cards never mix with another's.
  // biome-ignore lint/correctness/useExhaustiveDependencies: one store per selected project
  const store = useMemo(createAppStore, [selected]);

  // The selected project's cards notify from its own page (App); every other
  // project's, from the notices. A click opens that project and the card.
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  useEffect(() => {
    const onNotice = (n: Notice) => {
      if (n.project === selectedRef.current || !document.hidden) return;
      notify(
        noticeTitle(n.what, n.projectName, n.agent),
        n.title,
        `${n.project}:${n.itemId}`,
        () => {
          selectProject(n.project, 'push');
          openCardInAddress(n.itemId);
        },
      );
    };
    return connect(store, client.eventsUrl(selected), client.probe, {
      onProjects: projectsStore.setProjects,
      onNotice,
      onUsage: projectsStore.setAccount,
    });
  }, [store, client, selected, projectsStore]);

  const [railCollapsed, setRailCollapsed] = useState(() => {
    try {
      return localStorage.getItem(RAIL_KEY) === 'collapsed';
    } catch {
      return false;
    }
  });
  const collapseRail = (collapsed: boolean) => {
    try {
      if (collapsed) localStorage.setItem(RAIL_KEY, 'collapsed');
      else localStorage.removeItem(RAIL_KEY);
    } catch {
      // Storage blocked: it still folds for this page.
    }
    setRailCollapsed(collapsed);
  };
  const projects = useProjects(projectsStore, (s) => s.projects);
  const needs = useProjects(projectsStore, (s) => s.needs);
  const account = useProjects(projectsStore, (s) => s.account);
  const connection = useAppState(store, (s) => s.connection);

  useEffect(() => {
    document.title = needs ? `(${needs}) asyncPrompts` : 'asyncPrompts';
  }, [needs]);

  // The hub restarted since this tab opened: only a new link from Claude helps.
  if (connection === 'revoked') return <Gate reason="restarted" />;

  const props = { projects, selected, client };
  return (
    <div className="shell" data-rail={railCollapsed ? 'collapsed' : undefined}>
      <Sidebar
        {...props}
        variant="rail"
        account={account}
        collapsed={railCollapsed}
        onCollapse={collapseRail}
      />
      <div className="shell__main">
        <App
          key={selected}
          token={token}
          project={selected}
          store={store}
          sessions={projects.find((p) => p.key === selected)?.sessions ?? NO_SESSIONS}
          projectTabs={<Sidebar {...props} variant="tabs" />}
        />
      </div>
    </div>
  );
}
