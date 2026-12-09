import { ArchiveMode } from "./messages.js";
import { getHostname } from "./urls.js";

export const SelectionProblem = Object.freeze({
  INVALID_MODE: "INVALID_MODE",
  SOURCE_CHANGED: "SOURCE_CHANGED",
});

export const isArchivableTab = (tab) => Boolean(tab) && !tab.incognito && getHostname(tab.url) !== null;

const hasPendingNavigation = (tab) => Boolean(tab.pendingUrl) || tab.status === "loading";

export function isModeAvailable(mode, hostname) {
  if (mode === ArchiveMode.CURRENT || mode === ArchiveMode.SAME_DOMAIN) {
    return typeof hostname === "string" && hostname.length > 0;
  }
  return Object.values(ArchiveMode).includes(mode);
}

/**
 * Chooses the tabs one archive command sends. Pure: depends only on its arguments.
 * `tabs` is a snapshot of the source window taken when the command runs; tabs from other
 * windows are ignored. Returns { ok: true, tabs } ordered left to right, or { ok: false, problem }.
 */
export function selectTabs({ mode, sourceTabId, hostname, windowId, tabs }) {
  if (!Object.values(ArchiveMode).includes(mode)) return { ok: false, problem: SelectionProblem.INVALID_MODE };

  const windowTabs = (Array.isArray(tabs) ? tabs : [])
    .filter((tab) => tab && tab.windowId === windowId)
    .map((tab, position) => ({ tab, position }))
    .sort((a, b) => (a.tab.index ?? a.position) - (b.tab.index ?? b.position) || a.position - b.position)
    .map(({ tab }) => tab);

  const sourceTab = windowTabs.find((tab) => tab.id === sourceTabId);
  if (mode !== ArchiveMode.ALL && !sourceTab) return { ok: false, problem: SelectionProblem.SOURCE_CHANGED };

  let keep = isArchivableTab;
  if (mode === ArchiveMode.EXCEPT_CURRENT) {
    keep = (tab) => tab.id !== sourceTabId && isArchivableTab(tab);
  } else if (mode === ArchiveMode.CURRENT || mode === ArchiveMode.SAME_DOMAIN) {
    if (!isModeAvailable(mode, hostname) || getHostname(sourceTab.url) !== hostname
      || hasPendingNavigation(sourceTab)) {
      return { ok: false, problem: SelectionProblem.SOURCE_CHANGED };
    }
    keep = mode === ArchiveMode.CURRENT
      ? (tab) => tab.id === sourceTabId && isArchivableTab(tab)
      : (tab) => isArchivableTab(tab) && getHostname(tab.url) === hostname;
  }

  return {
    ok: true,
    tabs: windowTabs.filter(keep).map((tab) => Object.freeze({
      id: tab.id,
      url: tab.url,
      title: typeof tab.title === "string" ? tab.title : "",
      pinned: Boolean(tab.pinned),
    })),
  };
}
