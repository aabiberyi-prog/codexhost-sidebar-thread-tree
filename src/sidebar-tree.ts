import type {
  DesktopExtensionApiV1,
  DesktopExtensionStorageApi,
  DesktopSidebarRow,
  DesktopThreadUnreadSnapshot,
  ThreadTreeNode,
  ThreadTreeSnapshot,
  ThreadTreeStatus,
} from "@codexhost/shared-contracts";
import {
  EMPTY_MERGED_HANDOFFS,
  handedOffLabel,
  handedOffParts,
  handoffChainKey,
  mergeHandoffs,
  sameHandoffs,
  type MergedHandoffSnapshot,
} from "./handoff.js";
import {
  applyThreadLinksSnapshot,
  subscribeThreadLinks,
  type ThreadLinksV1,
} from "./thread-links.js";
import { delegationOrder, delegationTimesOfTree } from "./delegation.js";
import {
  SIDEBAR_TREE_OWNED_SELECTOR,
  SIDEBAR_TREE_VIRTUAL_ATTRIBUTE,
  canRenderSidebarThreadTree,
  clearSidebarThreadTree,
  clearSidebarThreadTreeRow,
  createSidebarThreadTreeInert,
  measureSidebarThreadTreeRows,
  mountSidebarThreadTreePathColors,
  renderSidebarThreadTreeRoot,
  renderSidebarThreadTreeVirtual,
  setSidebarThreadTreePathColor,
  setSidebarThreadTreeRowHidden,
  type SidebarHarnessIcon,
  type SidebarThreadTreeDisplay,
  type SidebarThreadTreeHandlers,
  type SidebarThreadTreeInert,
  type SidebarThreadTreeLabels,
  type SidebarThreadTreeSummaryTargets,
  type SidebarThreadTreeView,
} from "./dom.js";
import {
  cancelSidebarThreadTreeMotion,
  captureSidebarThreadTreeMotion,
  playSidebarThreadTreeMotion,
} from "./motion.js";
import { pathColorOf, type PathColor } from "./path-color.js";
import {
  planSidebarThreadTree,
  sidebarThreadTreeBranchesBelow,
  sidebarThreadTreeHandoffChains,
  sidebarThreadTreeWay,
  type SidebarThreadTreeActivity,
  type SidebarThreadTreeHandoffFold,
  type SidebarThreadTreeRoot,
  type SidebarThreadTreeRowInput,
  type SidebarThreadTreeRowPlan,
  type SidebarThreadTreeStatus,
  type SidebarThreadTreeThread,
} from "./tree.js";

/**
 * Shows the Threads a sidebar Thread delegated under it, as the Web sidebar tree does, and keeps
 * Threads that continue one another after a context handoff next to each other, the older ones
 * folded under the newest until the user expands them.
 *
 * The parent relation, context handoffs and Thread states come from `api.threads.watchTree`, and
 * mounted sidebar rows come from `api.sidebar.observeRows`. codexhost before 0.29.0 reports no
 * handoffs, and the tree then shows delegations only. Desktop's unread marks come from
 * `api.threads.watchUnread`; on a host without it the tree shows none. Rows of other Hosts are
 * untouched.
 */

const SIDEBAR_SELECTOR = "[data-app-action-sidebar-scroll]";
const PROJECT_LIST_SELECTOR = "[data-app-action-sidebar-project-list-id]";
const SECTION_SELECTOR = "[data-app-action-sidebar-section]";
const SECTION_HEADING_ATTRIBUTE = "data-app-action-sidebar-section-heading";
/** Desktop's non-localized section headings for Recents (Codex and ChatGPT sidebars). */
const RECENTS_SECTION_HEADINGS = new Set(["Tasks", "Recents"]);
const HIDDEN_PROJECT_ANCESTOR_SELECTOR =
  '[hidden], [inert], [aria-hidden="true"], [data-app-action-sidebar-section-collapsed="true"]';
const AGENT_ICON_ATTRIBUTE = "data-codexhost-sidebar-agent-icon";
const ACTIVE_ATTRIBUTE = "data-app-action-sidebar-thread-active";
const SELECTED_ATTRIBUTE = "data-app-action-sidebar-thread-selected";
const PINNED_ATTRIBUTE = "data-app-action-sidebar-thread-pinned";
const TITLE_ATTRIBUTE = "data-app-action-sidebar-thread-title";
/** A row Desktop marks as the open Thread's. Its Recents row keeps its display; see `isActiveRecentsRow`. */
const OPEN_ROW_SELECTOR = `[${ACTIVE_ATTRIBUTE}="true"]`;
const KEEP_IN_RECENTS_ROW_SELECTOR = `[aria-busy="true"], [${SELECTED_ATTRIBUTE}="true"], [${PINNED_ATTRIBUTE}="true"]`;
const BUSY_DESCENDANT_SELECTOR = '[aria-busy="true"], [role="progressbar"]';
/**
 * Attributes observed only for Recents deduplication. The sidebar observer watches them only while
 * the setting is on, and is bound again when the setting changes.
 */
const RECENTS_DEDUP_ATTRIBUTES = new Set([
  SELECTED_ATTRIBUTE,
  PINNED_ATTRIBUTE,
  "aria-busy",
  SECTION_HEADING_ATTRIBUTE,
  "hidden",
  "aria-hidden",
  "role",
  "inert",
]);
/** The setting, declared in manifest.json's `settingsSchema`, for Recents deduplication on Desktop. */
export const HIDE_PROJECT_TREES_IN_RECENTS_SETTING = "hideProjectTreesInRecents";
/** Desktop marks the Composer of the open Thread with its id. */
const COMPOSER_THREAD_ATTRIBUTE = "data-above-composer-conversation-id";
/** Nodes whose arrival or removal changes what the tree shows. */
const WATCHED_SELECTOR = `${SIDEBAR_SELECTOR}, [${COMPOSER_THREAD_ATTRIBUTE}]`;
/**
 * The button in Desktop's header that opens the open Thread's own menu (rename, pin, archive,
 * delete). It is the only menu button of the header toolbar.
 */
const HEADER_MENU_SELECTOR = '[data-app-shell-header-toolbar] button[aria-haspopup="menu"]';
/** How long the main view may take to show a Thread opened for its menu. */
const MENU_WAIT_MS = 5000;
const MENU_POLL_MS = 50;
/** Consecutive checks the Thread must stay alone in the main view before its menu is opened. */
const MENU_SETTLE_CHECKS = 2;
/** How long a previous unread watch's read marks may still hide Recents rows while a replacement watch boots. */
const UNREAD_REPLACEMENT_GRACE_MS = 250;
/**
 * Bounded backoff delays when a newly started `watchUnread` has not reported any boolean yet
 * (for example when Desktop's loaded-module catalog is still changing during cold startup).
 */
const UNREAD_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000] as const;
/**
 * How long a Recents child that just finished a turn (went from running or waiting to idle), or
 * just appeared in the tree idle, keeps its row, at most, while Desktop's unread mark of it has not
 * changed. The tree can report the Thread idle before the mark of the turn reaches `watchUnread`,
 * so the read mark from before the turn would hide the row for a moment, and the unread mark that
 * follows would bring it back. A new Thread can likewise show up idle, with a read mark, a moment
 * before its first turn starts, and be hidden until the running status shows it. The row therefore
 * waits for a report that changes the Thread's own mark, or for the Thread to leave idle. A report
 * that repeats the mark the Thread had when the wait began, as one does for every Thread that did
 * not change, does not end it. When Desktop's mark does not change the host may send nothing, or
 * only such reports, so the wait ends here and the mark as it stands decides.
 */
export const RECENTS_UNREAD_SETTLE_MS = 2000;
const MAX_REMEMBERED_EXPANDED = 500;
const PLAIN: SidebarThreadTreeRowPlan = { kind: "plain" };
export const SIDEBAR_THREAD_TREE_EXPANDED_KEY = "codexhost.sidebar-thread-tree.expanded.v1";
/** The handoff chains the user expanded, by the Thread each started from. */
export const SIDEBAR_THREAD_TREE_HANDOFF_FOLDS_KEY = "codexhost.sidebar-thread-tree.handoff-folds.v1";
/** At most this many expanded handoff chains are remembered, the latest ones. */
export const SIDEBAR_THREAD_TREE_MAX_HANDOFF_FOLDS = 200;

export type SidebarTreeLocale = "en" | "zh-CN";

/** The wording of the Web sidebar tree. */
export function sidebarThreadTreeLabels(locale: SidebarTreeLocale): SidebarThreadTreeLabels {
  const chinese = locale === "zh-CN";
  return {
    expand: (count) => (chinese ? `展开 ${count} 个子会话` : `Expand ${count} child sessions`),
    collapse: (count) => (chinese ? `收起 ${count} 个子会话` : `Collapse ${count} child sessions`),
    status: (status) =>
      ({
        pending: chinese ? "等待处理" : "Waiting for you",
        running: chinese ? "正在运行" : "Running",
        // Desktop's own word for the mark on its rows.
        unread: chinese ? "未读" : "Unread",
        unknown: chinese ? "状态未知" : "Unknown",
        idle: "",
      })[status],
    children: (count) => (chinese ? `${count} 个子会话` : `${count} child sessions`),
    running: (count) => (chinese ? `${count} 运行中` : `${count} running`),
    // The word of a waiting row's own state: it may wait for an approval or for an answer.
    pending: (count) => (chinese ? `${count} 待处理` : `${count} waiting`),
    unread: (count) => (chinese ? `${count} 未读` : `${count} unread`),
    total: (count) => (chinese ? `共 ${count} 个` : `${count} total`),
    expandSummary: (title, summary) =>
      chinese ? `${title}，${summary}，展开` : `${title}, ${summary}, expand`,
    // Starts with the segment as shown, so it can be named by what it says.
    openFirst: (part, title, count) =>
      chinese
        ? count === 1
          ? `${part}，打开「${title}」`
          : `${part}，打开 ${count} 个中的第一个「${title}」`
        : count === 1
          ? `${part}, open “${title}”`
          : `${part}, open the first of ${count}, “${title}”`,
    // Desktop's own name for the menu it opens.
    actions: chinese ? "聊天操作" : "Chat actions",
    // The same words as on the Web.
    handedOff: (fold) => handedOffParts(fold, chinese),
    handedOffLabel: (title, fold) => handedOffLabel(title, fold, chinese),
  };
}

export interface ExpandedStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SidebarThreadTreeOptions {
  /** Whether Desktop lays out a row's list; a collapsed project keeps its rows mounted. */
  isRowListVisible?(row: HTMLElement): boolean;
  storage?: ExpandedStorage | null;
  root?: Document;
}

/** The Thread ids saved under `key`. */
function readIds(storage: ExpandedStorage | null, key: string): Set<string> {
  try {
    const value: unknown = JSON.parse(storage?.getItem(key) ?? "[]");
    if (Array.isArray(value))
      return new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0));
  } catch {
    // An unreadable preference starts collapsed.
  }
  return new Set();
}

function detectLocale(doc: Document): SidebarTreeLocale {
  const lang = doc.documentElement.lang.trim() || doc.defaultView?.navigator.language || "";
  return /^zh\b/iu.test(lang) ? "zh-CN" : "en";
}

/**
 * Whether a Thread in the tree no longer exists. The Host keeps the delegation of a deleted
 * Thread and still lists it, but cannot read it: its status is unknown, it has no title, and
 * Desktop has no row for it. Such a row could not be opened or acted on, so it is left out.
 * A Thread the Host has not read yet looks the same but usually has a Desktop row; it shows once
 * the Host reads it.
 */
function isDeleted(
  threadId: string,
  node: ThreadTreeNode,
  rows: ReadonlyMap<string, readonly HTMLElement[]>,
): boolean {
  return node.status === "unknown" && !node.title?.trim() && !rows.has(threadId);
}

function mapTreeStatus(status: ThreadTreeStatus): SidebarThreadTreeStatus {
  if (status === "waiting") return "pending";
  if (status === "running") return "running";
  if (status === "unknown") return "unknown";
  return "idle";
}

function defaultIsListVisible(list: HTMLElement): boolean {
  if (list.getClientRects().length > 0) return true;
  // In non-layout environments (e.g. jsdom), no element reports client rects unless mocked.
  const doc = list.ownerDocument;
  return (doc.body ?? doc.documentElement).getClientRects().length === 0;
}

function collectSampledIcons(rows: readonly DesktopSidebarRow[]): Map<string, Element> {
  const icons = new Map<string, Element>();
  for (const row of rows) {
    if (!row.isConnected()) continue;
    const host = row.element.querySelector<HTMLElement>(`[${AGENT_ICON_ATTRIBUTE}]`);
    if (!host) continue;
    const harnessId = host.getAttribute(AGENT_ICON_ATTRIBUTE);
    if (!harnessId || icons.has(harnessId)) continue;
    const graphic = host.querySelector(":scope > img, :scope > svg");
    if (graphic) icons.set(harnessId, graphic);
  }
  return icons;
}

function iconSignature(sampled: Element | undefined, iconUrl: string | undefined): string {
  if (sampled) {
    const tag = sampled.tagName.toLowerCase();
    if (tag === "img") {
      const img = sampled as HTMLImageElement;
      return `img:${img.getAttribute("src") ?? ""}:${img.style.borderRadius}:${img.style.background}:${img.style.padding}`;
    }
    if (tag === "svg") return `svg:${sampled.innerHTML}`;
  }
  if (iconUrl) return `url:${iconUrl}`;
  return "fallback";
}

/** A local Thread row Desktop has mounted. */
interface MountedRow {
  element: HTMLElement;
  threadId: string;
}

/** One `api.threads.watchUnread` subscription. */
interface UnreadWatch {
  stop: () => void;
}

/** A Recents child that just finished a turn or appeared, waiting for its unread mark to change. */
interface UnreadWait {
  /** The timer that ends the wait, `RECENTS_UNREAD_SETTLE_MS` after it began. */
  timer: number;
  /**
   * The Thread's own mark when the wait began: unread, read, or none while it was unknown. A Thread
   * that just appeared has had no turn, so its mark counts as read until Desktop says otherwise.
   */
  mark: boolean | undefined;
}

/** Whether Desktop avoids repeating a visible project tree in Recents, from extension settings. */
export function hideProjectTreesInRecentsOf(values: unknown): boolean {
  return (
    typeof values === "object" &&
    values !== null &&
    (values as Record<string, unknown>)[HIDE_PROJECT_TREES_IN_RECENTS_SETTING] === true
  );
}

/** A mounted row that `planSidebarThreadTree` planned in the current pass. */
type PlannedRow = MountedRow & SidebarThreadTreeRowInput & { renderable: boolean };

function isProjectRow(row: HTMLElement): boolean {
  return row.closest(PROJECT_LIST_SELECTOR) !== null;
}

function isRecentsRow(row: HTMLElement): boolean {
  if (isProjectRow(row)) return false;
  const heading = row.closest(SECTION_SELECTOR)?.getAttribute(SECTION_HEADING_ATTRIBUTE);
  return heading !== null && heading !== undefined && RECENTS_SECTION_HEADINGS.has(heading);
}

/**
 * Whether a project row sits in a hidden or collapsed container within `sidebar`.
 *
 * Checks `item` itself for Desktop-owned `hidden`/`aria-hidden`/`inert` (ignoring `inert` placed
 * by `inert` reconciler) and stops the ancestor walk at `sidebar` so outer modal `aria-hidden` or
 * `inert` attributes on the app root do not disable deduplication.
 */
function isHiddenInProject(
  row: HTMLElement,
  sidebar: Element,
  inert: SidebarThreadTreeInert,
): boolean {
  const item = row.closest<HTMLElement>('[role="listitem"]');
  if (
    item &&
    (item.hasAttribute("hidden") ||
      item.getAttribute("aria-hidden") === "true" ||
      (item.hasAttribute("inert") && !inert.owns(item)))
  )
    return true;
  for (
    let ancestor = (item ?? row).parentElement;
    ancestor !== null && ancestor !== sidebar;
    ancestor = ancestor.parentElement
  ) {
    if (ancestor.matches(HIDDEN_PROJECT_ANCESTOR_SELECTOR)) return true;
  }
  return false;
}

function isProtectedRecentsRow(row: HTMLElement): boolean {
  const scope = row.closest<HTMLElement>('[role="listitem"]') ?? row;
  return (
    row.matches(KEEP_IN_RECENTS_ROW_SELECTOR) ||
    scope.matches(KEEP_IN_RECENTS_ROW_SELECTOR) ||
    scope.querySelector(BUSY_DESCENDANT_SELECTOR) !== null
  );
}

/** Whether Desktop marks the row's Thread as the active one, which is the open Thread. */
function isActiveRecentsRow(row: HTMLElement): boolean {
  const scope = row.closest<HTMLElement>('[role="listitem"]') ?? row;
  return row.matches(OPEN_ROW_SELECTOR) || scope.matches(OPEN_ROW_SELECTOR);
}

/** What the Recents pass carries over from one pass to the next. */
interface RecentsMemory {
  /** The Threads that just finished a turn or appeared and whose unread mark has not changed. */
  awaitingUnread: ReadonlyMap<string, unknown>;
  /** The rows the last pass hid, by `recentsRowKey`. */
  hidden: ReadonlySet<string>;
}

/** What the Recents pass left for the next one. */
interface RecentsPass {
  /** Whether any Recents group or row was kept visible because it holds focus. */
  keptForFocus: boolean;
  /** The rows this pass hid, by `recentsRowKey`. */
  hidden: ReadonlySet<string>;
}

const NO_RECENTS_PASS: RecentsPass = { keptForFocus: false, hidden: new Set() };

/** A Recents row across passes: its list and its Thread, which hold if Desktop remounts the row. */
function recentsRowKey(row: PlannedRow): string {
  return `${row.list}\u0000${row.threadId}`;
}

/**
 * When `hideProjectTreesInRecents` is on and a visible project list in the same sidebar already
 * renders a tree (or handoff group), keeps Recents from drawing a duplicate virtual parent for
 * its delegated descendants when Recents does not natively list any top-level Thread of that
 * group. Confirmed read, idle descendants are hidden; unread (or unknown-unread), running,
 * waiting, selected, pinned, busy or focused rows stay as their own plain native rows, and so
 * does a child that just finished a turn or appeared, until its unread mark changes. A row whose
 * Thread is open (the Composer's Thread, or the one Desktop marks active) keeps the display it
 * had in the last pass, hidden or shown, unless one of those reasons shows it: a hidden row must
 * not come out when its Thread is opened from the project tree, nor a shown one vanish when it is
 * read meanwhile, or the rows below would move. Once the Thread is left, the rules apply again.
 * If keyboard focus is currently inside a virtual Recents tree, replacing that group is deferred
 * until focus leaves so focus is never dropped.
 */
function keepVisibleProjectTreesOutOfRecents(
  rows: readonly PlannedRow[],
  plans: Map<string, SidebarThreadTreeRowPlan>,
  threads: ReadonlyMap<string, SidebarThreadTreeThread>,
  unread: ReadonlyMap<string, boolean>,
  unreadExpiredForHiding: boolean,
  current: string | null,
  focus: Element | null,
  inert: SidebarThreadTreeInert,
  memory: RecentsMemory,
): RecentsPass {
  // Visible project groups per confirmed sidebar, mapping group root id -> top-level unit ids.
  const projectGroupsBySidebar = new Map<Element, Map<string, Set<string>>>();
  for (const row of rows) {
    const plan = plans.get(row.key);
    if (!row.renderable || (plan?.kind !== "root" && plan?.kind !== "virtual")) continue;
    if (!isProjectRow(row.element)) continue;
    const sidebar = row.element.closest(SIDEBAR_SELECTOR);
    if (!sidebar || isHiddenInProject(row.element, sidebar, inert)) continue;
    let groups = projectGroupsBySidebar.get(sidebar);
    if (!groups) projectGroupsBySidebar.set(sidebar, (groups = new Map()));
    const groupId = plan.tree.threadId;
    let units = groups.get(groupId);
    if (!units) groups.set(groupId, (units = new Set()));
    units.add(groupId);
    for (const unit of plan.handoff ?? []) units.add(unit.threadId);
  }
  if (projectGroupsBySidebar.size === 0) return NO_RECENTS_PASS;

  const recentsGroups = new Map<
    string,
    { groupId: string; units: ReadonlySet<string>; rows: PlannedRow[] }
  >();
  for (const row of rows) {
    if (!isRecentsRow(row.element)) continue;
    const sidebar = row.element.closest(SIDEBAR_SELECTOR);
    if (!sidebar) continue;
    const plan = plans.get(row.key);
    if (!plan || plan.kind === "plain") continue;
    const groupId = plan.kind === "hidden" ? plan.rootId : plan.tree.threadId;
    const units = projectGroupsBySidebar.get(sidebar)?.get(groupId);
    if (!units) continue;
    const bucketKey = `${row.list}\u0000${groupId}`;
    let bucket = recentsGroups.get(bucketKey);
    if (!bucket) recentsGroups.set(bucketKey, (bucket = { groupId, units, rows: [] }));
    bucket.rows.push(row);
  }
  if (recentsGroups.size === 0) return NO_RECENTS_PASS;

  let keptForFocus = false;
  const hidden = new Set<string>();
  for (const { groupId, units, rows: groupRows } of recentsGroups.values()) {
    // When Recents natively lists the parent (or a top-level handoff peer), Recents already has
    // its own tree for that group (including its unread summary), so leave it as it is.
    if (groupRows.some((row) => units.has(row.threadId))) continue;
    // Defer replacing a virtual tree while keyboard focus is inside one of its controls so the
    // focused node is not removed out from under the user.
    if (
      focus !== null &&
      groupRows.some((row) => {
        const virtual = row.element
          .closest<HTMLElement>('[role="listitem"]')
          ?.querySelector(`[${SIDEBAR_TREE_VIRTUAL_ATTRIBUTE}]`);
        return virtual !== null && virtual !== undefined && virtual.contains(focus);
      })
    ) {
      keptForFocus = true;
      continue;
    }
    for (const row of groupRows) {
      const keepWithoutFocus =
        !row.renderable ||
        unreadExpiredForHiding ||
        memory.awaitingUnread.has(row.threadId) ||
        threads.get(row.threadId)?.status !== "idle" ||
        unread.get(row.threadId) !== false ||
        isProtectedRecentsRow(row.element);
      if (keepWithoutFocus) {
        plans.set(row.key, PLAIN);
        continue;
      }
      const rowKey = recentsRowKey(row);
      // The open Thread's row keeps its display: it was hidden, and stays hidden. It was shown
      // (by an unread mark, say) and stays shown, though the mark may be gone by now.
      if (
        (row.threadId === current || isActiveRecentsRow(row.element)) &&
        !memory.hidden.has(rowKey)
      ) {
        plans.set(row.key, PLAIN);
        continue;
      }
      const scope = row.element.closest<HTMLElement>('[role="listitem"]') ?? row.element;
      if (focus !== null && scope.contains(focus)) {
        plans.set(row.key, PLAIN);
        keptForFocus = true;
        continue;
      }
      plans.set(row.key, { kind: "hidden", rootId: groupId });
      hidden.add(rowKey);
    }
  }
  return { keptForFocus, hidden };
}

function sameUnread(left: ReadonlyMap<string, boolean>, right: ReadonlyMap<string, boolean>) {
  if (left.size !== right.size) return false;
  for (const [threadId, unread] of left) if (right.get(threadId) !== unread) return false;
  return true;
}

export function activate(
  api: DesktopExtensionApiV1,
  options: SidebarThreadTreeOptions = {},
): () => void {
  const root = options.root ?? document;
  const view = root.defaultView ?? window;
  const storage =
    options.storage !== undefined
      ? options.storage
      : (() => {
          try {
            return view.localStorage;
          } catch {
            return null;
          }
        })();

  let disposed = false;
  const inert = createSidebarThreadTreeInert(api.id);
  let observedRows: readonly DesktopSidebarRow[] = [];
  /** Every sidebar, and every list of a reported row outside one: wherever rows are hidden. */
  const syncInert = (): void => {
    if (disposed || api.signal.aborted) return;
    const scopes = new Set<ParentNode>(root.querySelectorAll(SIDEBAR_SELECTOR));
    for (const row of observedRows) {
      if (!row.isConnected()) continue;
      const list = row.element.closest('[role="listitem"]')?.parentElement;
      if (list && !list.closest(SIDEBAR_SELECTOR)) scopes.add(list);
    }
    inert.sync(scopes);
  };
  let snapshot: ThreadTreeSnapshot | undefined;
  /** External Thread link snapshots from page events, keyed by provider ID. */
  const externalLinks = new Map<string, ThreadLinksV1>();
  /** Merged context handoffs of the latest tree and external links. */
  let handoffs: MergedHandoffSnapshot = EMPTY_MERGED_HANDOFFS;
  /** The handoff chains the user expanded, remembered when Desktop opens again. */
  const rememberedFolds = readIds(storage, SIDEBAR_THREAD_TREE_HANDOFF_FOLDS_KEY);
  /**
   * The handoff chains expanded only to show the open Thread, for this window: it is one of their
   * older Threads, or in the tree of one.
   */
  const revealedFolds = new Set<string>();
  /** The open Thread each chain was last expanded for, so the user can fold it again meanwhile. */
  const foldsRevealedFor = new Map<string, string>();
  const isFoldExpanded = (chainKey: string): boolean =>
    rememberedFolds.has(chainKey) || revealedFolds.has(chainKey);
  /** Delegation times of the latest snapshot, by child Thread; none before codexhost reports them. */
  let delegationTimes: ReadonlyMap<string, number> = new Map();
  /** The Threads the user expanded, remembered when Desktop opens again. */
  const remembered = readIds(storage, SIDEBAR_THREAD_TREE_EXPANDED_KEY);
  /**
   * The Threads expanded only to show the open Thread. They hold for this window and are never
   * saved, so the sidebar does not stay expanded wherever the user has looked.
   */
  const revealed = new Set<string>();
  const isExpanded = (threadId: string): boolean =>
    remembered.has(threadId) || revealed.has(threadId);
  /** The open Thread whose ancestors were already expanded for it. */
  let expandedForThreadId: string | null = null;
  /** The Threads of the latest pass, as the tree was laid out from them. */
  let laidOut: ReadonlyMap<string, SidebarThreadTreeThread> = new Map();
  let applyScheduled = false;
  let rafId: number | undefined;
  const listIds = new WeakMap<Element, string>();
  let nextListId = 0;
  let lastTouchedRows = new Set<HTMLElement>();
  /** Desktop's unread marks of the tree's Threads; a Thread whose state is unknown is absent. */
  let unread: ReadonlyMap<string, boolean> = new Map();
  /** The Threads the newest watch covers, sorted and joined. */
  let unreadKey = "";
  let unreadIds: readonly string[] = [];
  /** The newest watch, and the one whose marks are shown. They differ while a new watch starts. */
  let currentWatch: UnreadWatch | null = null;
  let reportingWatch: UnreadWatch | null = null;
  /** True when a replacement unread watch did not report within the grace window, so old read values stop hiding Recents rows. */
  let unreadExpiredForHiding = false;
  let unreadGraceTimer: number | undefined;
  let unreadRetryTimer: number | undefined;
  let unreadRetryAttempt = 0;
  /** The color the way to the open Thread is drawn in, from the extension's settings. */
  let pathColor: PathColor = "neutral";
  /** Whether Recents avoids repeating trees already shown in a visible project list. */
  let hideProjectTreesInRecents = false;
  /** Whether a Recents row was kept visible on the last pass solely because it held focus. */
  let keptForFocus = false;
  /** The Recents rows the last pass hid, so a row keeps its display while its Thread is open. */
  let hiddenInRecents: ReadonlySet<string> = new Set();
  /** The Threads' statuses on the last pass, to see which just finished a turn or appeared. */
  let lastStatuses: ReadonlyMap<string, SidebarThreadTreeStatus> | null = null;
  /**
   * The Threads that just finished a turn or appeared while Recents avoids repeating trees, and
   * whose unread mark has not changed since: the mark each had when its wait began, and the timer
   * that ends the wait (`RECENTS_UNREAD_SETTLE_MS`). Their Recents rows stay as they are until
   * then. Each wait is its own: replacing or retrying an unread watch neither ends it nor holds
   * it back.
   */
  const awaitingUnread = new Map<string, UnreadWait>();
  let stopSettings: (() => void) | null = null;
  let stopThreadLinks: (() => void) | null = null;

  const saveExpanded = (): void => {
    try {
      storage?.setItem(
        SIDEBAR_THREAD_TREE_EXPANDED_KEY,
        JSON.stringify([...remembered].slice(-MAX_REMEMBERED_EXPANDED)),
      );
    } catch {
      // The choice still holds for this window.
    }
  };

  const saveFolds = (): void => {
    try {
      storage?.setItem(
        SIDEBAR_THREAD_TREE_HANDOFF_FOLDS_KEY,
        JSON.stringify([...rememberedFolds].slice(-SIDEBAR_THREAD_TREE_MAX_HANDOFF_FOLDS)),
      );
    } catch {
      // The choice still holds for this window.
    }
  };

  const localMountedRows = (): {
    mounted: MountedRow[];
    sharedItems: Set<HTMLElement>;
  } => {
    const itemCounts = new Map<HTMLElement, number>();
    for (const row of observedRows) {
      if (!row.isConnected()) continue;
      const item = row.element.closest<HTMLElement>('[role="listitem"]');
      if (item) itemCounts.set(item, (itemCounts.get(item) ?? 0) + 1);
    }
    const sharedItems = new Set<HTMLElement>();
    for (const [item, count] of itemCounts) {
      if (count !== 1) sharedItems.add(item);
    }
    const mounted: MountedRow[] = [];
    for (const row of observedRows) {
      if (!row.isLocal || !row.threadId || !row.isConnected()) continue;
      mounted.push({ element: row.element, threadId: row.threadId });
    }
    return { mounted, sharedItems };
  };

  const byThread = (rows: readonly MountedRow[]): Map<string, HTMLElement[]> => {
    const map = new Map<string, HTMLElement[]>();
    for (const { element, threadId } of rows) {
      const list = map.get(threadId);
      if (list) list.push(element);
      else map.set(threadId, [element]);
    }
    return map;
  };

  /** The sidebar list a row belongs to; each list shows a tree once. */
  const listOf = (row: HTMLElement): string => {
    const list = row.closest('[role="listitem"]')?.parentElement ?? row;
    let id = listIds.get(list);
    if (id === undefined) listIds.set(list, (id = String((nextListId += 1))));
    return id;
  };

  const navigate = (threadId: string): void => {
    void api.navigate.openThread(threadId).catch((error: unknown) => {
      if (!api.signal.aborted) console.warn("codexhost could not open the delegated Thread", error);
    });
  };

  /** The Threads whose Composer the main view shows; Desktop shows one at a time. */
  const composerThreadIds = (): Set<string> => {
    const shown = new Set<string>();
    const all = new Set<string>();
    for (const portal of root.querySelectorAll(`[${COMPOSER_THREAD_ATTRIBUTE}]`)) {
      const threadId = portal.getAttribute(COMPOSER_THREAD_ATTRIBUTE);
      if (!threadId) continue;
      all.add(threadId);
      // Desktop hides the portal itself while nothing sits above the Composer, and hides the
      // Composers of earlier views further up, so a shown Composer has the portal's place laid out.
      if (
        portal.getClientRects().length > 0 ||
        (portal.parentElement?.getClientRects().length ?? 0) > 0
      )
        shown.add(threadId);
    }
    // A hidden Composer of an earlier view may still name its own Thread.
    return shown.size > 0 ? shown : all;
  };

  /** The open Thread: the Composer names it even when it has no sidebar row. */
  const openThreadId = (rows: ReadonlyMap<string, HTMLElement[]>): string | null => {
    const composers = composerThreadIds();
    if (composers.size === 1) return [...composers][0] ?? null;
    for (const [threadId, list] of rows) {
      if (list.some((row) => row.getAttribute(ACTIVE_ATTRIBUTE) === "true")) return threadId;
    }
    return null;
  };

  const cancelScheduledApply = (): void => {
    if (!applyScheduled) return;
    applyScheduled = false;
    if (rafId !== undefined && typeof view.cancelAnimationFrame === "function") {
      view.cancelAnimationFrame(rafId);
      rafId = undefined;
    }
  };

  const toggle = (threadId: string, source: Element, wholeTree = false): void => {
    if (disposed || api.signal.aborted) return;
    // The whole tree is the one the user sees: every Thread below with Threads of its own
    // follows `threadId`, so collapsing it all and expanding it again shows one level.
    const changed = [threadId];
    if (wholeTree && snapshot) {
      const shown = { parents: snapshot.parents, threads: laidOut };
      changed.push(...sidebarThreadTreeBranchesBelow(shown, threadId));
    }
    const item = source.closest<HTMLElement>('[role="listitem"]');
    // Every level that changes turns its arrow, one drawn only once expanded included.
    const motion = item
      ? captureSidebarThreadTreeMotion(item, new Map(changed.map((id) => [id, isExpanded(id)])))
      : null;
    // What the user expands is remembered, a revealed Thread included once it is collapsed and
    // expanded again by hand; what the user collapses is no longer expanded either way.
    const expand = !isExpanded(threadId);
    for (const id of changed) {
      if (expand) {
        remembered.add(id);
      } else {
        remembered.delete(id);
        revealed.delete(id);
      }
    }
    saveExpanded();
    // Laid out now, so the motion can start from the positions just recorded.
    apply();
    if (motion) {
      playSidebarThreadTreeMotion(motion, (overlay, viewport) =>
        api.dom.mount(overlay, viewport, "append"),
      );
    }
  };

  /** Each Thread's mounted Desktop rows, as of the latest pass. */
  let nativeRows = new Map<string, HTMLElement[]>();
  const nativeRow = (threadId: string): HTMLElement | null =>
    nativeRows.get(threadId)?.find((element) => element.isConnected) ?? null;

  /** Desktop's menu button for `threadId`, once the main view shows that Thread alone. */
  const headerMenuOf = (threadId: string): HTMLElement | null => {
    const composers = composerThreadIds();
    if (composers.size !== 1 || !composers.has(threadId)) return null;
    const triggers = [...root.querySelectorAll<HTMLElement>(HEADER_MENU_SELECTOR)];
    const shown = triggers.filter((trigger) => trigger.getClientRects().length > 0);
    const candidates = shown.length > 0 ? shown : triggers;
    const trigger = candidates.length === 1 ? candidates[0] : undefined;
    if (!trigger || trigger.matches(":disabled") || trigger.getAttribute("aria-disabled") === "true")
      return null;
    return trigger;
  };

  let menuRequest = 0;
  /**
   * Opens Desktop's own menu of a Thread that has no Desktop row. Desktop offers such a Thread's
   * actions only in its header, so the Thread is opened first; once the main view has shown it
   * alone for a moment, Desktop's header menu opens. If the Thread does not show in time, or the
   * user asks for another menu meanwhile, nothing opens, so the menu never acts on another Thread.
   */
  const openMenu = (threadId: string): void => {
    if (disposed || api.signal.aborted) return;
    const request = (menuRequest += 1);
    const current = (): boolean => !disposed && !api.signal.aborted && request === menuRequest;
    void (async () => {
      const composers = composerThreadIds();
      if (composers.size !== 1 || !composers.has(threadId)) await api.navigate.openThread(threadId);
      const deadline = Date.now() + MENU_WAIT_MS;
      let trigger: HTMLElement | null = null;
      let settled = 0;
      while (current() && settled < MENU_SETTLE_CHECKS && Date.now() < deadline) {
        await new Promise((resolve) => view.setTimeout(resolve, MENU_POLL_MS));
        const found = headerMenuOf(threadId);
        settled = found !== null && found === trigger ? settled + 1 : found ? 1 : 0;
        trigger = found;
      }
      if (!current() || !trigger || settled < MENU_SETTLE_CHECKS || !trigger.isConnected) return;
      if (trigger.getAttribute("aria-expanded") === "true") return;
      trigger.focus({ preventScroll: true });
      // Desktop opens the menu from the keyboard as from a press, with focus on its first item.
      trigger.dispatchEvent(
        new view.KeyboardEvent("keydown", {
          key: "ArrowDown",
          code: "ArrowDown",
          bubbles: true,
          cancelable: true,
        }),
      );
    })().catch((error: unknown) => {
      if (!api.signal.aborted) console.warn("codexhost could not open the Thread's menu", error);
    });
  };

  /**
   * Folds or unfolds the older Threads of a handoff chain. What the user expands is remembered, a
   * chain expanded for the open Thread included once it is folded and expanded again by hand; what
   * the user folds is no longer expanded either way.
   */
  const toggleHandoff = (chainKey: string, source: Element): void => {
    if (disposed || api.signal.aborted) return;
    const item = source.closest<HTMLElement>('[role="listitem"]');
    const motion = item ? captureSidebarThreadTreeMotion(item) : null;
    if (isFoldExpanded(chainKey)) {
      rememberedFolds.delete(chainKey);
      revealedFolds.delete(chainKey);
    } else {
      // Added last, so the latest choices are the ones remembered.
      rememberedFolds.add(chainKey);
    }
    saveFolds();
    apply();
    if (motion) {
      playSidebarThreadTreeMotion(motion, (overlay, viewport) =>
        api.dom.mount(overlay, viewport, "append"),
      );
    }
  };

  // A row press only opens: on the Web it also folds the open Thread, but on Desktop the first
  // press of a double-click on the open row's title is the start of a rename.
  const handlers: SidebarThreadTreeHandlers = {
    toggle,
    open: navigate,
    native: nativeRow,
    menu: openMenu,
    toggleHandoff,
  };

  const stopWatch = (watch: UnreadWatch | null): void => {
    try {
      watch?.stop();
    } catch {
      // The host is unloading the extension and reclaims the watch itself.
    }
  };

  const setUnread = (next: ReadonlyMap<string, boolean>): void => {
    if (sameUnread(next, unread)) return;
    unread = next;
    scheduleApply();
  };

  /** Ends the wait for a Thread's unread mark, whether it is over or no longer needed. */
  const stopAwaitingUnread = (threadId: string): boolean => {
    const wait = awaitingUnread.get(threadId);
    if (wait === undefined) return false;
    view.clearTimeout(wait.timer);
    awaitingUnread.delete(threadId);
    return true;
  };

  /** Starts the wait on the Thread's mark now: a report ends it only by changing that mark. */
  const awaitUnread = (threadId: string, mark: boolean | undefined): void => {
    awaitingUnread.set(threadId, {
      mark,
      timer: view.setTimeout(() => {
        // Nothing changed the mark in time: it decides as it stands, from the next pass on.
        awaitingUnread.delete(threadId);
        scheduleApply();
      }, RECENTS_UNREAD_SETTLE_MS),
    });
  };

  /**
   * Starts the wait for Desktop's unread mark of each Thread that just changed since the last pass,
   * and ends it for one that is not idle any more or has left the tree. A Thread just changed when
   * it finished a turn, going from running or waiting to idle, or when it appeared in the tree
   * idle, which a new Thread does a moment before its first turn starts. A Thread that was unknown
   * did not finish a turn: on a cold start the host reports Threads it has not read yet as unknown,
   * then as idle, and no mark follows. The first pass has nothing to compare with, so it waits for
   * nothing: the Threads already in the tree are not new, and the same holds when the setting has
   * just been turned on.
   */
  const noteJustChangedThreads = (threads: ReadonlyMap<string, SidebarThreadTreeThread>): void => {
    const before = lastStatuses;
    const statuses = new Map<string, SidebarThreadTreeStatus>();
    for (const [threadId, { status }] of threads) {
      statuses.set(threadId, status);
      if (status !== "idle") {
        stopAwaitingUnread(threadId);
      } else if (before !== null && !awaitingUnread.has(threadId)) {
        const was = before.get(threadId);
        if (was === "running" || was === "pending") {
          awaitUnread(threadId, unread.get(threadId));
        } else if (was === undefined) {
          // A new Thread has had no turn, so its mark is read unless Desktop says otherwise.
          awaitUnread(threadId, unread.get(threadId) ?? false);
        }
      }
    }
    for (const threadId of [...awaitingUnread.keys()]) {
      if (!statuses.has(threadId)) stopAwaitingUnread(threadId);
    }
    lastStatuses = statuses;
  };

  /**
   * A report ends the wait of a Thread whose own mark it changes, from the mark the Thread had
   * when the wait began, which may be none. A report that repeats that mark does not: it carries
   * the marks of Threads that did not change along with one that did. That Thread keeps
   * waiting, and `RECENTS_UNREAD_SETTLE_MS` ends the wait if its mark never changes.
   */
  const settleAwaitedUnread = (known: ReadonlyMap<string, boolean>): void => {
    if (awaitingUnread.size === 0) return;
    let settled = false;
    for (const [threadId, mark] of known) {
      const wait = awaitingUnread.get(threadId);
      if (wait !== undefined && wait.mark !== mark)
        settled = stopAwaitingUnread(threadId) || settled;
    }
    if (settled && hideProjectTreesInRecents) scheduleApply();
  };

  /** Drops what Recents deduplication carries between passes, as when the setting is turned off. */
  const forgetRecentsMemory = (): void => {
    for (const { timer } of awaitingUnread.values()) view.clearTimeout(timer);
    awaitingUnread.clear();
    lastStatuses = null;
    hiddenInRecents = new Set();
  };

  const clearUnreadGraceTimer = (): void => {
    if (unreadGraceTimer !== undefined) {
      view.clearTimeout(unreadGraceTimer);
      unreadGraceTimer = undefined;
    }
  };

  const clearUnreadRetryTimer = (): void => {
    if (unreadRetryTimer !== undefined) {
      view.clearTimeout(unreadRetryTimer);
      unreadRetryTimer = undefined;
    }
  };

  const scheduleUnreadRetry = (entry: UnreadWatch, key: string): void => {
    if (
      disposed ||
      api.signal.aborted ||
      unreadRetryTimer !== undefined ||
      unreadRetryAttempt >= UNREAD_RETRY_DELAYS_MS.length
    )
      return;
    const delay = UNREAD_RETRY_DELAYS_MS[unreadRetryAttempt];
    if (delay === undefined) return;
    unreadRetryAttempt += 1;
    unreadRetryTimer = view.setTimeout(() => {
      unreadRetryTimer = undefined;
      if (
        disposed ||
        api.signal.aborted ||
        currentWatch !== entry ||
        reportingWatch === entry ||
        unreadKey !== key ||
        unreadIds.length === 0
      )
        return;
      startUnreadWatch(unreadIds, key);
    }, delay);
  };

  const startUnreadWatch = (ids: readonly string[], key: string): void => {
    const threads = api.threads;
    if (!threads.watchUnread || disposed || api.signal.aborted) return;
    clearUnreadRetryTimer();
    // A watch that never reported is replaced outright.
    if (currentWatch !== reportingWatch) stopWatch(currentWatch);
    currentWatch = null;
    const entry: UnreadWatch = { stop: () => undefined };
    currentWatch = entry;
    const receive = (snapshot: DesktopThreadUnreadSnapshot): void => {
      if (disposed || (entry !== currentWatch && entry !== reportingWatch)) return;
      const known = new Map<string, boolean>();
      for (const [threadId, value] of Object.entries(snapshot)) {
        // Null means Desktop's state is not known; it is not a read mark.
        if (typeof value === "boolean") known.set(threadId, value);
      }
      if (entry !== reportingWatch) {
        if (known.size === 0) return;
        const previous = reportingWatch;
        reportingWatch = entry;
        if (previous !== null && previous !== entry) stopWatch(previous);
      }
      if (entry === currentWatch) {
        clearUnreadGraceTimer();
        clearUnreadRetryTimer();
        unreadRetryAttempt = 0;
        if (unreadExpiredForHiding) {
          unreadExpiredForHiding = false;
          if (hideProjectTreesInRecents) scheduleApply();
        }
      }
      // Only a report with marks gets here: the all-unknown one a new or retried watch starts
      // with returned above, so replacing a watch never ends a wait early. A report that only
      // repeats a waiting Thread's old mark does not end its wait either.
      settleAwaitedUnread(known);
      setUnread(known);
    };
    try {
      entry.stop = threads.watchUnread(ids, receive);
      if (currentWatch === entry && reportingWatch !== entry) {
        // Keep one deadline across consecutive replacements until a current watch reports booleans.
        if (unreadGraceTimer === undefined && !unreadExpiredForHiding) {
          unreadGraceTimer = view.setTimeout(() => {
            unreadGraceTimer = undefined;
            if (disposed || api.signal.aborted || currentWatch === reportingWatch) return;
            if (!unreadExpiredForHiding) {
              unreadExpiredForHiding = true;
              if (hideProjectTreesInRecents && snapshot) scheduleApply();
            }
          }, UNREAD_REPLACEMENT_GRACE_MS);
        }
        scheduleUnreadRetry(entry, key);
      }
    } catch (error) {
      // The host refused the watch, or is unloading the extension: stop hiding until a later tree
      // change starts a reporting watch.
      clearUnreadGraceTimer();
      clearUnreadRetryTimer();
      if (currentWatch === entry) currentWatch = null;
      if (reportingWatch !== null && !unreadExpiredForHiding) {
        unreadExpiredForHiding = true;
        if (hideProjectTreesInRecents && snapshot) scheduleApply();
      }
      if (!api.signal.aborted) console.warn("codexhost could not watch unread Threads", error);
    }
  };

  /**
   * Watches Desktop's unread marks of `threadIds`. codexhost reports every Thread as unknown when
   * a watch starts, so the previous watch keeps the marks until the new one knows something. If
   * a watch fails to report a boolean (for example while Desktop's renderer module catalog is
   * still loading at startup), it retries with bounded backoff; if a replacement watch stalls
   * past `UNREAD_REPLACEMENT_GRACE_MS`, old read values stop authorizing hiding in Recents until
   * a current watch reports again.
   */
  const watchUnread = (threadIds: readonly string[]): void => {
    const threads = api.threads;
    if (!threads.watchUnread || disposed || api.signal.aborted) return;
    const ids = [...new Set(threadIds)].sort();
    const key = ids.join("\n");
    if (key === unreadKey) return;
    unreadKey = key;
    unreadIds = ids;
    unreadRetryAttempt = 0;
    clearUnreadRetryTimer();
    if (ids.length === 0) {
      clearUnreadGraceTimer();
      if (currentWatch !== reportingWatch) stopWatch(currentWatch);
      currentWatch = null;
      stopWatch(reportingWatch);
      reportingWatch = null;
      unreadExpiredForHiding = false;
      setUnread(new Map());
      return;
    }
    startUnreadWatch(ids, key);
  };

  const apply = (): void => {
    cancelScheduledApply();
    if (disposed || api.signal.aborted || !snapshot) return;

    const parents: Readonly<Record<string, string>> = snapshot.parents;
    const nodes: Readonly<Record<string, ThreadTreeNode>> = snapshot.nodes;
    const { mounted, sharedItems } = localMountedRows();
    const visibilityByList = new Map<HTMLElement, boolean>();
    const isRowListVisible = (row: HTMLElement): boolean => {
      if (options.isRowListVisible) return options.isRowListVisible(row);
      const list = row.closest('[role="listitem"]')?.parentElement;
      if (!list) return false;
      let visible = visibilityByList.get(list);
      if (visible === undefined) {
        visible = defaultIsListVisible(list);
        visibilityByList.set(list, visible);
      }
      return visible;
    };
    const rows = byThread(mounted);
    nativeRows = rows;
    const sampledIcons = collectSampledIcons(observedRows);

    const current = openThreadId(rows);
    // Opening a Thread expands its ancestors once; they can be collapsed again afterwards.
    // They are expanded for this window only and not remembered: only what the user expands is.
    // They stay expanded after another Thread is opened, so rows never move under the pointer.
    // The Thread stays pending until the tree places it: it may be open before the tree is read.
    if (current === null || !Object.hasOwn(parents, current)) expandedForThreadId = null;
    else if (current !== expandedForThreadId) {
      expandedForThreadId = current;
      const seen = new Set<string>([current]);
      for (
        let parentId: string | undefined = parents[current];
        parentId !== undefined && !seen.has(parentId);
        parentId = Object.hasOwn(parents, parentId) ? parents[parentId] : undefined
      ) {
        seen.add(parentId);
        if (!isExpanded(parentId)) revealed.add(parentId);
      }
    }

    // Rows of collapsed lists are left to Desktop until they are shown again.
    const planned: PlannedRow[] = [];
    for (const row of mounted) {
      if (!isRowListVisible(row.element)) continue;
      const item = row.element.closest<HTMLElement>('[role="listitem"]');
      const renderable =
        item !== null &&
        item !== row.element &&
        item.parentElement !== null &&
        !sharedItems.has(item) &&
        canRenderSidebarThreadTree(row.element);
      planned.push({
        ...row,
        key: String(planned.length),
        list: listOf(row.element),
        renderable,
      });
    }

    const corroborated = new Set(handoffs.corroborated);
    const threads = new Map<string, SidebarThreadTreeThread>();
    for (const [threadId, node] of Object.entries(nodes)) {
      threads.set(threadId, {
        status: mapTreeStatus(node.status),
        archived: node.archived,
        deleted: corroborated.has(threadId) ? false : isDeleted(threadId, node, rows),
        // The newest delegation first; Threads without a delegation time keep their id order.
        order: delegationOrder(delegationTimes, threadId),
        unread: unread.get(threadId) === true,
      });
    }
    for (const [threadId, status] of Object.entries(handoffs.statuses)) {
      if (threads.has(threadId)) continue;
      threads.set(threadId, {
        status: mapTreeStatus(status),
        archived: false,
        deleted: false,
        order: delegationOrder(delegationTimes, threadId),
        unread: unread.get(threadId) === true,
      });
    }
    laidOut = threads;
    if (hideProjectTreesInRecents) noteJustChangedThreads(threads);
    // The open Thread's tree is drawn in the path color, at full strength along this way.
    const way = new Set(
      current === null ? [] : sidebarThreadTreeWay({ parents, threads }, current),
    );
    // Opening an older Thread of a handoff chain, or a Thread in its tree, expands the chain for
    // this window, once: the user can fold it again while that Thread stays open, and it stays
    // expanded after another Thread opens, so rows never move under the pointer.
    for (const chain of sidebarThreadTreeHandoffChains({
      parents,
      threads,
      handoffs: handoffs.links,
    })) {
      const chainKey = handoffChainKey(chain);
      if (current === null || !chain.slice(1).some((threadId) => way.has(threadId))) {
        foldsRevealedFor.delete(chainKey);
        continue;
      }
      if (foldsRevealedFor.get(chainKey) === current) continue;
      foldsRevealedFor.set(chainKey, current);
      if (!isFoldExpanded(chainKey)) revealedFolds.add(chainKey);
    }
    const plans = planSidebarThreadTree({
      parents,
      threads,
      rows: planned,
      expanded: isExpanded,
      handoffs: handoffs.links,
      handoffExpanded: isFoldExpanded,
    });
    const recents = hideProjectTreesInRecents
      ? keepVisibleProjectTreesOutOfRecents(
          planned,
          plans,
          threads,
          unread,
          unreadExpiredForHiding,
          current,
          root.activeElement,
          inert,
          { awaitingUnread, hidden: hiddenInRecents },
        )
      : NO_RECENTS_PASS;
    keptForFocus = recents.keptForFocus;
    hiddenInRecents = recents.hidden;
    // A tree whose place is a row it cannot be attached to shows nothing in that list, so
    // nothing may be hidden for it there.
    const broken = new Set<string>();
    for (const row of planned) {
      const plan = plans.get(row.key);
      if (!row.renderable && (plan?.kind === "root" || plan?.kind === "virtual"))
        broken.add(`${row.list}\u0000${plan.tree.threadId}`);
    }

    const harnessInfo = (harnessId: string): SidebarHarnessIcon => {
      const described = api.harnesses.describe(harnessId);
      const name = described?.name ?? (harnessId === "codex" ? "Codex" : harnessId);
      const sampled = sampledIcons.get(harnessId);
      const iconUrl = described?.icon;
      return {
        name,
        ...(iconUrl ? { iconUrl } : {}),
        ...(sampled ? { sampled } : {}),
        signature: `${harnessId}|${name}|${iconSignature(sampled, iconUrl)}`,
      };
    };

    const nativeTitle = (threadId: string): string | undefined =>
      rows.get(threadId)?.[0]?.getAttribute(TITLE_ATTRIBUTE)?.trim() || undefined;
    /** The agent codexhost marks on a Thread's Desktop row. */
    const nativeAgent = (threadId: string): string | undefined =>
      rows
        .get(threadId)?.[0]
        ?.querySelector(`[${AGENT_ICON_ATTRIBUTE}]`)
        ?.getAttribute(AGENT_ICON_ATTRIBUTE)
        ?.trim() || undefined;
    const display = (threadId: string): SidebarThreadTreeDisplay => {
      const node = Object.hasOwn(nodes, threadId) ? nodes[threadId] : undefined;
      const fallback =
        !node && Object.hasOwn(handoffs.threads, threadId) ? handoffs.threads[threadId] : undefined;
      const harnessId = node?.harnessId ?? fallback?.agent ?? nativeAgent(threadId) ?? "codex";
      const harness = harnessInfo(harnessId);
      const describedTitle = node
        ? node.title?.trim() || undefined
        : fallback?.title?.trim() || undefined;
      return {
        title: nativeTitle(threadId) ?? describedTitle ?? harness.name,
        agent: harnessId,
        harness,
        current: threadId === current,
        way: way.has(threadId),
      };
    };
    /** What a collapsed summary's waiting and unread segments open, with their rows' titles. */
    const opensOf = (activity: SidebarThreadTreeActivity): SidebarThreadTreeSummaryTargets => {
      const { firstPending, firstUnread } = activity;
      return {
        ...(firstPending === undefined
          ? {}
          : { pending: { threadId: firstPending, title: display(firstPending).title } }),
        ...(firstUnread === undefined
          ? {}
          : { unread: { threadId: firstUnread, title: display(firstUnread).title } }),
      };
    };
    const viewOf = (
      tree: SidebarThreadTreeRoot,
      handoff: readonly SidebarThreadTreeRoot[] = [],
      handoffFold?: SidebarThreadTreeHandoffFold,
    ): SidebarThreadTreeView => ({
      ...tree,
      nodes: tree.nodes.map((node) => ({
        ...node,
        ...display(node.threadId),
        opens: opensOf(node.activity),
      })),
      root: display(tree.threadId),
      opens: opensOf(tree.activity),
      ...(handoff.length > 0 ? { handoff: handoff.map((unit) => viewOf(unit)) } : {}),
      ...(handoff.length > 0 && handoffFold ? { handoffFold } : {}),
    });
    const locale = detectLocale(root);
    const labels = sidebarThreadTreeLabels(locale);

    const resolved = planned.map((row) => {
      const plan = plans.get(row.key) ?? PLAIN;
      return !row.renderable ||
        (plan.kind === "hidden" && broken.has(`${row.list}\u0000${plan.rootId}`))
        ? { row, plan: PLAIN }
        : { row, plan };
    });
    // Every list that shows a tree is measured before anything is written.
    measureSidebarThreadTreeRows(
      api.id,
      resolved
        .filter(({ plan }) => plan.kind === "root" || plan.kind === "virtual")
        .map(({ row }) => row.element),
    );

    const touched = new Set<HTMLElement>();
    for (const { row, plan } of resolved) {
      touched.add(row.element);
      if (plan.kind === "root" || plan.kind === "virtual") {
        setSidebarThreadTreeRowHidden(api, row.element, false);
        const render =
          plan.kind === "root" ? renderSidebarThreadTreeRoot : renderSidebarThreadTreeVirtual;
        render(
          api,
          row.element,
          viewOf(plan.tree, plan.handoff, plan.handoffFold),
          labels,
          handlers,
          locale,
        );
        continue;
      }
      clearSidebarThreadTreeRow(api, row.element);
      setSidebarThreadTreeRowHidden(api, row.element, plan.kind === "hidden");
    }
    for (const { element } of mounted) {
      if (touched.has(element)) continue;
      clearSidebarThreadTreeRow(api, element);
      setSidebarThreadTreeRowHidden(api, element, false);
    }
    for (const previous of lastTouchedRows) {
      if (touched.has(previous)) continue;
      clearSidebarThreadTreeRow(api, previous);
      setSidebarThreadTreeRowHidden(api, previous, false);
    }
    lastTouchedRows = touched;
    syncInert();
    syncObserverScope();
  };

  const scheduleApply = (): void => {
    if (disposed || api.signal.aborted || applyScheduled) return;
    applyScheduled = true;
    if (typeof view.requestAnimationFrame === "function") {
      rafId = view.requestAnimationFrame(() => {
        rafId = undefined;
        apply();
      });
    } else {
      queueMicrotask(apply);
    }
  };

  /** What the sidebar observer watched before Recents deduplication existed. */
  const BASE_SIDEBAR_ATTRIBUTE_FILTER = [
    ACTIVE_ATTRIBUTE,
    TITLE_ATTRIBUTE,
    AGENT_ICON_ATTRIBUTE,
    "data-app-action-sidebar-project-collapsed",
    "data-app-action-sidebar-section-collapsed",
  ];
  /** The same, plus what Recents deduplication reads, while the setting is on. */
  const RECENTS_DEDUP_ATTRIBUTE_FILTER = [
    ...BASE_SIDEBAR_ATTRIBUTE_FILTER,
    ...RECENTS_DEDUP_ATTRIBUTES,
  ];
  const FALLBACK_ATTRIBUTE_FILTER = [...BASE_SIDEBAR_ATTRIBUTE_FILTER, COMPOSER_THREAD_ATTRIBUTE];

  const isSidebarMutationRelevant = (mutation: MutationRecord, attached: boolean): boolean => {
    const target =
      mutation.target instanceof view.Element ? mutation.target : mutation.target.parentElement;
    if (!target) return false;
    // The module's own nodes must not start another pass.
    if (target.closest(SIDEBAR_TREE_OWNED_SELECTOR)) return false;
    if (
      mutation.type === "attributes" &&
      mutation.attributeName !== null &&
      RECENTS_DEDUP_ATTRIBUTES.has(mutation.attributeName)
    ) {
      // The observer is bound without these attributes while the setting is off; this only
      // guards against a record of one that still reaches it.
      if (!hideProjectTreesInRecents) return false;
      // Ignore `inert` mutations written by `createSidebarThreadTreeInert`; let host-owned `inert`
      // on project wrappers or listitems trigger a pass.
      if (mutation.attributeName === "inert" && inert.consumeSelfMutation(target)) return false;
    }
    if (!attached) {
      if (mutation.attributeName === COMPOSER_THREAD_ATTRIBUTE) return true;
      const touchesSidebar =
        target.closest(SIDEBAR_SELECTOR) !== null ||
        target.closest('[role="listitem"]') !== null ||
        [...mutation.addedNodes, ...mutation.removedNodes].some(
          (node) =>
            node instanceof view.Element &&
            !node.matches(SIDEBAR_TREE_OWNED_SELECTOR) &&
            (node.matches(WATCHED_SELECTOR) || node.querySelector(WATCHED_SELECTOR) !== null),
        );
      if (!touchesSidebar) return false;
    }
    if (
      mutation.type === "childList" &&
      [...mutation.addedNodes, ...mutation.removedNodes].every(
        (node) => node instanceof view.Element && node.matches(SIDEBAR_TREE_OWNED_SELECTOR),
      )
    )
      return false;
    return true;
  };

  const ObserverCtor = view.MutationObserver ?? globalThis.MutationObserver;
  let observedSidebars: { element: Element; parent: Element | null }[] = [];
  let trackedComposers: Element[] = [];
  let composerAncestors = new Set<Element>();

  const collectAncestors = (element: Element, into: Set<Element>): void => {
    for (let parent = element.parentElement; parent; parent = parent.parentElement)
      into.add(parent);
  };

  const sidebarsMatch = (): boolean => {
    const currentSidebars = [...root.querySelectorAll(SIDEBAR_SELECTOR)];
    return (
      currentSidebars.length === observedSidebars.length &&
      currentSidebars.every(
        (element, index) =>
          element === observedSidebars[index]?.element &&
          element.parentElement === observedSidebars[index]?.parent,
      )
    );
  };

  const sidebarObserver = ObserverCtor
    ? new ObserverCtor((mutations) => {
        if (disposed || api.signal.aborted) return;
        if (observedSidebars.length === 0) {
          if (root.querySelector(SIDEBAR_SELECTOR)) {
            bindObservers();
            scheduleApply();
            return;
          }
          if (mutations.some((m) => isSidebarMutationRelevant(m, false))) scheduleApply();
          return;
        }
        if (!mutations.some((m) => isSidebarMutationRelevant(m, true))) return;
        // Before Desktop can measure a native row that was just hidden, not on the next pass.
        syncInert();
        scheduleApply();
      })
    : null;

  // Watches only `[data-above-composer-conversation-id]` attribute changes (no childList), so
  // streaming DOM mutations in the conversation pane never invoke this observer.
  const composerAttrObserver = ObserverCtor
    ? new ObserverCtor(() => {
        if (disposed || api.signal.aborted) return;
        if (observedSidebars.length > 0) bindLifecycle();
        scheduleApply();
      })
    : null;

  // Non-subtree (`subtree: false`) lifecycle observer on ancestors of every mounted sidebar scroll
  // container and composer portal: catches sidebar or composer unmount/remount without ever
  // firing on conversation transcript streaming.
  const lifecycleObserver = ObserverCtor
    ? new ObserverCtor((mutations) => {
        if (disposed || api.signal.aborted) return;
        const sidebarDisconnected =
          observedSidebars.length === 0 ||
          observedSidebars.some(
            ({ element, parent }) =>
              !element.isConnected ||
              !element.matches(SIDEBAR_SELECTOR) ||
              element.parentElement !== parent,
          );
        const sidebarAdded = mutations.some((mutation) => {
          if (mutation.type !== "childList") return false;
          for (const node of mutation.addedNodes) {
            if (node instanceof view.Element && node.matches(SIDEBAR_SELECTOR)) return true;
          }
          return false;
        });
        if (sidebarDisconnected || (sidebarAdded && !sidebarsMatch())) {
          bindObservers();
          scheduleApply();
          return;
        }
        const composerDisconnected = trackedComposers.some(
          (portal) => !portal.isConnected || !portal.hasAttribute(COMPOSER_THREAD_ATTRIBUTE),
        );
        const composerAddedOrViewChanged = mutations.some((mutation) => {
          if (mutation.type !== "childList") return false;
          for (const node of mutation.addedNodes) {
            if (node instanceof view.Element && node.hasAttribute(COMPOSER_THREAD_ATTRIBUTE))
              return true;
          }
          return (
            mutation.target instanceof view.Element &&
            mutation.target !== root.body &&
            mutation.target !== root.documentElement &&
            composerAncestors.has(mutation.target)
          );
        });
        if (composerDisconnected || composerAddedOrViewChanged) {
          bindLifecycle();
          scheduleApply();
        }
      })
    : null;

  const bindLifecycle = (): void => {
    lifecycleObserver?.disconnect();
    trackedComposers = [];
    composerAncestors = new Set<Element>();
    if (!lifecycleObserver || observedSidebars.length === 0) return;

    const watched = new Set<Element>();
    for (const { element } of observedSidebars) {
      collectAncestors(element, watched);
      lifecycleObserver.observe(element, {
        attributes: true,
        attributeFilter: ["data-app-action-sidebar-scroll"],
        subtree: false,
      });
    }
    trackedComposers = [...root.querySelectorAll(`[${COMPOSER_THREAD_ATTRIBUTE}]`)];
    for (const portal of trackedComposers) {
      collectAncestors(portal, composerAncestors);
      for (const ancestor of composerAncestors) watched.add(ancestor);
    }
    for (const ancestor of watched) {
      lifecycleObserver.observe(ancestor, { childList: true, subtree: false });
    }
  };

  const bindObservers = (): void => {
    sidebarObserver?.disconnect();
    inert.clearSelfMutations();
    composerAttrObserver?.disconnect();
    lifecycleObserver?.disconnect();
    trackedComposers = [];
    composerAncestors = new Set<Element>();
    if (!sidebarObserver) return;

    const sidebars = [...root.querySelectorAll(SIDEBAR_SELECTOR)];
    if (sidebars.length > 0) {
      observedSidebars = sidebars.map((element) => ({ element, parent: element.parentElement }));
      for (const sidebar of sidebars) {
        sidebarObserver.observe(sidebar, {
          attributes: true,
          // The attributes only Recents deduplication reads are watched while the setting is on.
          attributeFilter: hideProjectTreesInRecents
            ? RECENTS_DEDUP_ATTRIBUTE_FILTER
            : BASE_SIDEBAR_ATTRIBUTE_FILTER,
          childList: true,
          subtree: true,
        });
      }
      composerAttrObserver?.observe(root.documentElement, {
        attributes: true,
        attributeFilter: [COMPOSER_THREAD_ATTRIBUTE],
        subtree: true,
      });
      bindLifecycle();
    } else {
      observedSidebars = [];
      sidebarObserver.observe(root.documentElement, {
        attributes: true,
        attributeFilter: FALLBACK_ATTRIBUTE_FILTER,
        childList: true,
        subtree: true,
      });
    }
    // Mutations of a new sidebar reached no observer until now.
    syncInert();
  };

  const syncObserverScope = (): void => {
    if (disposed || api.signal.aborted || !sidebarObserver) return;
    if (!sidebarsMatch()) {
      bindObservers();
      return;
    }
    if (observedSidebars.length === 0) return;
    const portals = [...root.querySelectorAll(`[${COMPOSER_THREAD_ATTRIBUTE}]`)];
    if (
      portals.length !== trackedComposers.length ||
      portals.some((portal, index) => portal !== trackedComposers[index])
    ) {
      bindLifecycle();
    }
  };

  const disconnectObservers = (): void => {
    sidebarObserver?.disconnect();
    inert.clearSelfMutations();
    composerAttrObserver?.disconnect();
    lifecycleObserver?.disconnect();
    observedSidebars = [];
    trackedComposers = [];
    composerAncestors = new Set<Element>();
  };

  bindObservers();

  const stopUnreadWatches = (): void => {
    clearUnreadGraceTimer();
    clearUnreadRetryTimer();
    stopWatch(currentWatch);
    if (reportingWatch !== currentWatch) stopWatch(reportingWatch);
    currentWatch = null;
    reportingWatch = null;
    unreadIds = [];
    unreadRetryAttempt = 0;
    unreadExpiredForHiding = false;
    forgetRecentsMemory();
  };

  const applySettings = (values: unknown): void => {
    if (disposed || api.signal.aborted) return;
    const nextColor = pathColorOf(values);
    if (nextColor !== pathColor) {
      pathColor = nextColor;
      setSidebarThreadTreePathColor(api, root, nextColor);
    }
    const nextHideRecents = hideProjectTreesInRecentsOf(values);
    if (nextHideRecents !== hideProjectTreesInRecents) {
      hideProjectTreesInRecents = nextHideRecents;
      if (!nextHideRecents) forgetRecentsMemory();
      // What the sidebar observer watches depends on the setting, so it is bound again. A pass
      // follows, for a change the old observer had not delivered yet.
      bindObservers();
      if (snapshot) scheduleApply();
    }
  };

  /**
   * Reads Desktop extension settings (`pathColor`, `hideProjectTreesInRecents`) and follows what
   * Desktop's settings form saves. On a host without `storage`, or when reading fails, defaults
   * stay in effect.
   */
  const watchSettings = (): void => {
    const storage = (api as { readonly storage?: Partial<DesktopExtensionStorageApi> }).storage;
    if (typeof storage?.get !== "function" || typeof storage.onChange !== "function") return;
    // A save reported while the settings are still being read is newer than what they return.
    let saved = false;
    try {
      stopSettings = storage.onChange((values) => {
        saved = true;
        applySettings(values);
      });
    } catch (error) {
      if (!api.signal.aborted) console.warn("codexhost could not watch the extension's settings", error);
    }
    let reading: Promise<Record<string, unknown>>;
    try {
      reading = storage.get();
    } catch (error) {
      reading = Promise.reject(error);
    }
    reading.then(
      (values) => {
        if (!saved) applySettings(values);
      },
      (error: unknown) => {
        if (!api.signal.aborted) console.warn("codexhost could not read the extension's settings", error);
      },
    );
  };

  const onFocusOut = (): void => {
    if (disposed || api.signal.aborted || !hideProjectTreesInRecents || !keptForFocus) return;
    scheduleApply();
  };
  root.addEventListener("focusout", onFocusOut, { signal: api.signal });

  const stopSettingsWatch = (): void => {
    try {
      stopSettings?.();
    } catch {
      // The host is unloading the extension and reclaims the subscription itself.
    }
    stopSettings = null;
  };

  const stopThreadLinksWatch = (): void => {
    try {
      stopThreadLinks?.();
    } catch {
      // The host is unloading the extension.
    }
    stopThreadLinks = null;
  };

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    cancelScheduledApply();
    root.removeEventListener("focusout", onFocusOut);
    stopUnreadWatches();
    stopSettingsWatch();
    stopThreadLinksWatch();
    disconnectObservers();
    inert.release();
    for (const row of lastTouchedRows) {
      clearSidebarThreadTreeRow(api, row);
      setSidebarThreadTreeRowHidden(api, row, false);
    }
    clearSidebarThreadTree(api, root);
    lastTouchedRows.clear();
  };

  api.track(() => {
    cancelScheduledApply();
    root.removeEventListener("focusout", onFocusOut);
    stopUnreadWatches();
    stopSettingsWatch();
    stopThreadLinksWatch();
    disconnectObservers();
    cancelSidebarThreadTreeMotion();
  });
  // The host reclaims marks and mounted DOM, but not `inert` on Desktop's own elements. Tracked on
  // its own so that it runs even if another teardown throws.
  api.track(() => {
    inert.release();
  });

  mountSidebarThreadTreePathColors(api, root);
  watchSettings();
  if (!disposed && !api.signal.aborted) {
    stopThreadLinks = subscribeThreadLinks(root, (next) => {
      if (disposed || api.signal.aborted) return;
      if (!applyThreadLinksSnapshot(externalLinks, next)) return;
      const nextHandoffs = mergeHandoffs(snapshot, externalLinks.values());
      if (sameHandoffs(nextHandoffs, handoffs)) return;
      handoffs = nextHandoffs;
      if (!snapshot) return;
      watchUnread([...Object.keys(snapshot.nodes), ...Object.keys(handoffs.threads)]);
      scheduleApply();
    });
  }

  api.sidebar.observeRows((current) => {
    observedRows = current;
    apply();
  });
  api.threads.watchTree((current) => {
    snapshot = current;
    handoffs = mergeHandoffs(current, externalLinks.values());
    delegationTimes = delegationTimesOfTree(current);
    watchUnread([...Object.keys(current.nodes), ...Object.keys(handoffs.threads)]);
    apply();
  });

  return cleanup;
}
