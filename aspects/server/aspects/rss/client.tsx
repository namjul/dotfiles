import { Dialog } from "@ark-ui/react/dialog";
import { Field } from "@ark-ui/react/field";
import { Portal } from "@ark-ui/react/portal";
import { ScrollArea } from "@ark-ui/react/scroll-area";
import { SegmentGroup } from "@ark-ui/react/segment-group";
import { createListCollection, Select } from "@ark-ui/react/select";
import { Slider } from "@ark-ui/react/slider";
import { Tabs } from "@ark-ui/react/tabs";
import { createToaster, Toast, Toaster } from "@ark-ui/react/toast";
import { type JSX, useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { createActor, createAsyncLogic, setup, types } from "xstate";
import type {
  FeedDimension,
  FeedItem,
  FeedRecord,
  ReadApiResponse,
  RefreshApiResponse,
  SliderMode,
  SnapshotPayload,
} from "./server.ts";

// ============================================================================
// 1. Pure Filter, Projection & Vim Keybinding Logic (Testable in Deno)
// ============================================================================

export const DIMENSIONS: ReadonlyArray<FeedDimension> = ["author", "platform", "topics"];

export const AGE_STEPS: ReadonlyArray<{ readonly key: string; readonly ms: number | undefined; readonly label: string }> = [
  { key: "12h", ms: 12 * 3_600_000, label: "12h" },
  { key: "1d", ms: 24 * 3_600_000, label: "1d" },
  { key: "2d", ms: 2 * 24 * 3_600_000, label: "2d" },
  { key: "4d", ms: 4 * 24 * 3_600_000, label: "4d" },
  { key: "1w", ms: 7 * 24 * 3_600_000, label: "1w" },
  { key: "2w", ms: 14 * 24 * 3_600_000, label: "2w" },
  { key: "1mo", ms: 30 * 24 * 3_600_000, label: "1mo" },
  { key: "all", ms: undefined, label: "∞" },
];

export const VELOCITY_STEPS: ReadonlyArray<{ readonly key: string; readonly maxPerWeek: number | undefined; readonly label: string }> = [
  { key: "0.25", maxPerWeek: 0.25, label: "1/mo" },
  { key: "0.5", maxPerWeek: 0.5, label: "2/mo" },
  { key: "1", maxPerWeek: 1, label: "1/w" },
  { key: "2", maxPerWeek: 2, label: "2/w" },
  { key: "3", maxPerWeek: 3, label: "3/w" },
  { key: "7", maxPerWeek: 7, label: "1/d" },
  { key: "14", maxPerWeek: 14, label: "2/d" },
  { key: "all", maxPerWeek: undefined, label: "∞" },
];

const HALF_PAGE_STEP = 10;
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export interface FilterState {
  readonly tab: FeedDimension;
  readonly filter: string | undefined;
  readonly sliderMode: SliderMode;
  readonly ageIndex: number;
  readonly velocityIndex: number;
  readonly unreadOnly: boolean;
  readonly query: string;
}

export interface CategoryRowData {
  readonly value: string;
  readonly urls: ReadonlyArray<string>;
  readonly count: number;
  readonly errorCount: number;
}

export interface DerivedView {
  readonly categories: ReadonlyArray<CategoryRowData>;
  readonly items: ReadonlyArray<FeedItem>;
  readonly allCount: number;
  readonly unreadCount: number;
  readonly last24hCount: number;
  readonly fetchedFeeds: number;
  readonly errorFeeds: ReadonlyArray<FeedRecord>;
}

export type RssVimCommand =
  | { readonly type: "next" }
  | { readonly type: "prev" }
  | { readonly type: "half_page_down" }
  | { readonly type: "half_page_up" }
  | { readonly type: "first" }
  | { readonly type: "last" }
  | { readonly type: "open_selected" }
  | { readonly type: "toggle_read_selected" }
  | { readonly type: "undo_last" }
  | { readonly type: "refresh_current" }
  | { readonly type: "goto_tab"; readonly tab: FeedDimension }
  | { readonly type: "toggle_unread_only" }
  | { readonly type: "toggle_slider_mode" }
  | { readonly type: "focus_search" }
  | { readonly type: "toggle_help" }
  | { readonly type: "escape" };

export const dimValues = (
  feed: Pick<FeedRecord, "author" | "platform" | "topics">,
  dim: FeedDimension,
): ReadonlyArray<string> =>
  dim === "author" ? [feed.author] : dim === "platform" ? [feed.platform] : feed.topics;

export const parseFilterFromSearch = (search: string): FilterState => {
  const sp = new URLSearchParams(search);
  const rawTab = sp.get("tab");
  const tab: FeedDimension = rawTab === "platform" || rawTab === "topics" ? rawTab : "author";
  const ageIdx = AGE_STEPS.findIndex((s) => s.key === sp.get("age"));
  const velIdx = VELOCITY_STEPS.findIndex((s) => s.key === sp.get("vel"));
  return {
    tab,
    filter: sp.get("filter")?.trim() || undefined,
    sliderMode: sp.get("mode") === "velocity" ? "velocity" : "age",
    ageIndex: ageIdx === -1 ? AGE_STEPS.length - 1 : ageIdx,
    velocityIndex: velIdx === -1 ? VELOCITY_STEPS.length - 1 : velIdx,
    unreadOnly: sp.get("unread") === "1",
    query: sp.get("q") ?? "",
  };
};

export const buildUrlFromFilter = (f: FilterState): string => {
  const sp = new URLSearchParams();
  if (f.tab !== "author") sp.set("tab", f.tab);
  if (f.filter) sp.set("filter", f.filter);
  if (f.sliderMode !== "age") sp.set("mode", f.sliderMode);
  const ageKey = AGE_STEPS[f.ageIndex]?.key ?? "all";
  if (ageKey !== "all") sp.set("age", ageKey);
  const velKey = VELOCITY_STEPS[f.velocityIndex]?.key ?? "all";
  if (velKey !== "all") sp.set("vel", velKey);
  if (f.unreadOnly) sp.set("unread", "1");
  if (f.query.trim()) sp.set("q", f.query.trim());
  const qs = sp.toString();
  return qs ? `/?${qs}` : "/";
};

export const deriveView = (
  feeds: ReadonlyArray<FeedRecord>,
  items: ReadonlyArray<FeedItem>,
  filter: FilterState,
  nowMs: number = Date.now(),
): DerivedView => {
  const ageMs = AGE_STEPS[filter.ageIndex]?.ms;
  const maxVel = VELOCITY_STEPS[filter.velocityIndex]?.maxPerWeek;
  const ageCutoff = filter.sliderMode === "age" && ageMs !== undefined ? nowMs - ageMs : undefined;

  const activeFeeds = feeds.filter((f) => {
    if (filter.sliderMode === "age") {
      if (ageCutoff === undefined || f.itemCount === 0) return true;
      return f.latestPublishedAt !== undefined && f.latestPublishedAt >= ageCutoff;
    }
    return maxVel === undefined || f.postsPerWeek === undefined || f.postsPerWeek <= maxVel;
  });
  const activeUrls = new Set(activeFeeds.map((f) => f.url));

  const sliderItems = items.filter((item) => {
    if (!activeUrls.has(item.feedUrl)) return false;
    if (ageCutoff !== undefined) return item.publishedAt !== undefined && item.publishedAt >= ageCutoff;
    return true;
  });

  const perFeedCount = new Map<string, number>();
  let unreadCount = 0;
  for (const item of sliderItems) {
    if (item.readAt === undefined) unreadCount += 1;
    if (!filter.unreadOnly || item.readAt === undefined) {
      perFeedCount.set(item.feedUrl, (perFeedCount.get(item.feedUrl) ?? 0) + 1);
    }
  }

  const catMap = new Map<string, { urls: Array<string>; count: number; errorCount: number }>();
  for (const f of activeFeeds) {
    const c = perFeedCount.get(f.url) ?? 0;
    const err = f.lastError ? 1 : 0;
    for (const val of dimValues(f, filter.tab)) {
      const cur = catMap.get(val) ?? { urls: [], count: 0, errorCount: 0 };
      cur.urls.push(f.url);
      cur.count += c;
      cur.errorCount += err;
      catMap.set(val, cur);
    }
  }

  const categories: ReadonlyArray<CategoryRowData> = [...catMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([value, d]) => ({ value, urls: d.urls, count: d.count, errorCount: d.errorCount }));

  const q = filter.query.toLowerCase().trim();
  const visible = sliderItems.filter((item) => {
    if (filter.unreadOnly && item.readAt !== undefined) return false;
    if (filter.filter !== undefined) {
      const vals = filter.tab === "author"
        ? [item.feedAuthor]
        : filter.tab === "platform"
        ? [item.platform]
        : item.topics;
      if (!vals.includes(filter.filter)) return false;
    }
    if (q) {
      return item.title.toLowerCase().includes(q) ||
        (item.author ?? "").toLowerCase().includes(q) ||
        item.feedAuthor.toLowerCase().includes(q) ||
        item.snippet.toLowerCase().includes(q);
    }
    return true;
  });

  const cutoff24h = nowMs - 24 * 3_600_000;
  let last24hCount = 0;
  for (const item of items) {
    if (item.publishedAt !== undefined && item.publishedAt >= cutoff24h) last24hCount += 1;
  }

  return {
    categories,
    items: visible,
    allCount: sliderItems.length,
    unreadCount,
    last24hCount,
    fetchedFeeds: feeds.filter((f) => f.lastFetchedAt !== undefined).length,
    errorFeeds: feeds.filter((f) => f.lastError !== undefined),
  };
};

export const formatRelativeDate = (ms: number | undefined, nowMs: number = Date.now()): string => {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  const mins = Math.floor(Math.max(0, nowMs - ms) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d`;
  const d = new Date(ms);
  return `${SHORT_MONTHS[d.getMonth()] ?? ""} ${d.getDate()}`;
};

export const formatItemMetaLine = (
  item: Pick<FeedItem, "feedTitle" | "publishedAt" | "wordCount">,
  nowMs: number = Date.now(),
): string => {
  const wc = item.wordCount && item.wordCount > 0
    ? item.wordCount >= 1000 ? `${(item.wordCount / 1000).toFixed(1)}k` : `${item.wordCount}w`
    : "";
  return [item.feedTitle, formatRelativeDate(item.publishedAt, nowMs), wc].filter(Boolean).join(" · ");
};

export const resolveRssVimKey = (input: {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly altGraph?: boolean | undefined;
  readonly isEditable: boolean;
  readonly hasOpenDialog: boolean;
  readonly pendingG: boolean;
}): { readonly nextPendingG: boolean; readonly command: RssVimCommand | undefined } => {
  if (input.hasOpenDialog) {
    if (input.key === "Escape") return { nextPendingG: false, command: { type: "escape" } };
    if (input.key === "?") return { nextPendingG: false, command: { type: "toggle_help" } };
    return { nextPendingG: false, command: undefined };
  }
  if (input.isEditable) {
    return { nextPendingG: false, command: input.key === "Escape" ? { type: "escape" } : undefined };
  }
  if (input.metaKey) return { nextPendingG: false, command: undefined };
  if (input.ctrlKey && !input.altKey) {
    if (input.key === "d" || input.key === "D") return { nextPendingG: false, command: { type: "half_page_down" } };
    if (input.key === "u" || input.key === "U") return { nextPendingG: false, command: { type: "half_page_up" } };
    return { nextPendingG: false, command: undefined };
  }
  const isAltGr = input.altGraph === true || (input.ctrlKey && input.altKey);
  if (input.altKey && !isAltGr) return { nextPendingG: false, command: undefined };

  if (input.pendingG) {
    const gMap: Readonly<Record<string, RssVimCommand>> = {
      g: { type: "first" },
      a: { type: "goto_tab", tab: "author" },
      p: { type: "goto_tab", tab: "platform" },
      t: { type: "goto_tab", tab: "topics" },
      u: { type: "toggle_unread_only" },
    };
    return { nextPendingG: false, command: gMap[input.key] };
  }

  if (input.key === "g") return { nextPendingG: true, command: undefined };
  const map: Readonly<Record<string, RssVimCommand>> = {
    G: { type: "last" },
    j: { type: "next" },
    ArrowDown: { type: "next" },
    k: { type: "prev" },
    ArrowUp: { type: "prev" },
    Enter: { type: "open_selected" },
    o: { type: "open_selected" },
    m: { type: "toggle_read_selected" },
    e: { type: "toggle_read_selected" },
    u: { type: "undo_last" },
    r: { type: "refresh_current" },
    v: { type: "toggle_slider_mode" },
    "/": { type: "focus_search" },
    "?": { type: "toggle_help" },
    Escape: { type: "escape" },
  };
  return { nextPendingG: false, command: map[input.key] };
};

// ============================================================================
// 2. XState v6 Machine (Refresh, Chord Timer, Dialogs & Filter State)
// ============================================================================

export interface RssToast {
  readonly level: "info" | "error";
  readonly title: string;
  readonly description: string;
  readonly undo?: { readonly id: number; readonly title: string; readonly read: boolean } | undefined;
}

export interface RssApiClient {
  readonly refresh: (urls?: ReadonlyArray<string>, signal?: AbortSignal) => Promise<RefreshApiResponse>;
  readonly setItemRead: (id: number, read: boolean) => Promise<ReadApiResponse>;
}

export interface RssMachineContext {
  readonly feeds: ReadonlyArray<FeedRecord>;
  readonly items: ReadonlyArray<FeedItem>;
  readonly filter: FilterState;
  readonly focusedId: number | undefined;
  readonly lastUndo: { readonly id: number; readonly title: string; readonly previousRead: boolean } | undefined;
  readonly refreshingKey: string | undefined;
  readonly pendingRefreshUrls: ReadonlyArray<string> | undefined;
}

export const browserApiClient: RssApiClient = {
  refresh: async (urls, signal) => {
    const res = await fetch("/api/refresh", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(urls ? { urls } : {}),
      signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as RefreshApiResponse;
  },
  setItemRead: async (id, read) => {
    const res = await fetch(`/api/items/${id}/read`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ read }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as ReadApiResponse;
  },
};

export const createRssMachine = (opts: {
  readonly initial: SnapshotPayload;
  readonly initialFilter: FilterState;
  readonly api: RssApiClient;
  readonly nowMs?: (() => number) | undefined;
}) => {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const firstId = deriveView(opts.initial.feeds, opts.initial.items, opts.initialFilter, nowMs()).items[0]?.id;

  return setup({
    schemas: {
      context: types<RssMachineContext>(),
      events: {
        SET_FILTER: types<{ readonly patch: Partial<FilterState> }>(),
        MOVE_FOCUS: types<{ readonly delta: number | "first" | "last"; readonly visibleIds: ReadonlyArray<number> }>(),
        SET_ITEM_READ: types<{ readonly id: number; readonly title: string; readonly read: boolean; readonly showUndoToast: boolean }>(),
        READ_FAILED: types<{ readonly id: number; readonly prevReadAt: number | undefined; readonly error: string }>(),
        UNDO_LAST_READ: types<Record<never, never>>(),
        REFRESH: types<{ readonly key: string; readonly urls?: ReadonlyArray<string> | undefined }>(),
        START_G: types<Record<never, never>>(),
        CLEAR_CHORD: types<Record<never, never>>(),
        TOGGLE_HELP: types<Record<never, never>>(),
        SET_HELP: types<{ readonly open: boolean }>(),
        SET_MOBILE_NAV: types<{ readonly open: boolean }>(),
      },
      emitted: {
        urlSync: types<FilterState>(),
        toast: types<RssToast>(),
        persistRead: types<{ readonly id: number; readonly read: boolean; readonly prevReadAt: number | undefined }>(),
      },
    },
    actors: {
      refreshFeeds: createAsyncLogic({
        run: ({ input, signal }: { readonly input: ReadonlyArray<string> | undefined; readonly signal: AbortSignal }) =>
          opts.api.refresh(input, signal),
      }),
    },
  }).createMachine({
    id: "rss",
    type: "parallel",
    context: {
      feeds: opts.initial.feeds,
      items: opts.initial.items,
      filter: opts.initialFilter,
      focusedId: firstId,
      lastUndo: undefined,
      refreshingKey: undefined,
      pendingRefreshUrls: undefined,
    },
    on: {
      SET_FILTER: {
        to: ({ context, event }, enq) => {
          const nextFilter: FilterState = { ...context.filter, ...event.patch };
          enq.emit({ type: "urlSync", ...nextFilter });
          return { context: { filter: nextFilter } };
        },
      },
      MOVE_FOCUS: {
        context: ({ context, event }) => {
          const ids = event.visibleIds;
          if (ids.length === 0) return { focusedId: undefined };
          if (event.delta === "first") return { focusedId: ids[0] };
          if (event.delta === "last") return { focusedId: ids[ids.length - 1] };
          const cur = context.focusedId !== undefined ? ids.indexOf(context.focusedId) : -1;
          const base = cur === -1 ? (event.delta > 0 ? -1 : ids.length) : cur;
          return { focusedId: ids[Math.max(0, Math.min(ids.length - 1, base + event.delta))] };
        },
      },
      SET_ITEM_READ: {
        to: ({ context, event }, enq) => {
          const target = context.items.find((i) => i.id === event.id);
          if (!target) return {};
          const prevReadAt = target.readAt;
          const nextReadAt = event.read ? nowMs() : undefined;
          enq.emit({ type: "persistRead", id: event.id, read: event.read, prevReadAt });
          if (event.showUndoToast) {
            enq.emit({
              type: "toast",
              level: "info",
              title: event.read ? "Marked read" : "Marked unread",
              description: event.title,
              undo: { id: event.id, title: event.title, read: !event.read },
            });
          }
          return {
            context: {
              items: context.items.map((i) => (i.id === event.id ? { ...i, readAt: nextReadAt } : i)),
              lastUndo: { id: event.id, title: event.title, previousRead: prevReadAt !== undefined },
            },
          };
        },
      },
      READ_FAILED: {
        to: ({ context, event }, enq) => {
          enq.emit({ type: "toast", level: "error", title: "Could not save read state", description: event.error });
          return {
            context: {
              items: context.items.map((i) => (i.id === event.id ? { ...i, readAt: event.prevReadAt } : i)),
            },
          };
        },
      },
      UNDO_LAST_READ: {
        to: ({ context }, enq) => {
          if (context.lastUndo) {
            enq.raise({
              type: "SET_ITEM_READ",
              id: context.lastUndo.id,
              title: context.lastUndo.title,
              read: context.lastUndo.previousRead,
              showUndoToast: false,
            });
          }
          return {};
        },
      },
    },
    states: {
      refresh: {
        initial: "idle",
        states: {
          idle: {
            on: {
              REFRESH: {
                target: "refreshing",
                context: ({ event }) => ({ refreshingKey: event.key, pendingRefreshUrls: event.urls }),
              },
            },
          },
          refreshing: {
            invoke: {
              src: "refreshFeeds",
              input: ({ context }) => context.pendingRefreshUrls,
              onDone: {
                to: ({ event }, enq) => {
                  const s = event.output.summary;
                  const errSuffix = s.failed > 0 ? ` · ${s.failed} failed` : "";
                  enq.emit({
                    type: "toast",
                    level: s.failed > 0 && s.succeeded === 0 ? "error" : "info",
                    title: s.newItems > 0 ? `${s.newItems} new ${s.newItems === 1 ? "item" : "items"}` : "Feeds up to date",
                    description: `Checked ${s.attempted} ${s.attempted === 1 ? "feed" : "feeds"}${errSuffix}.`,
                  });
                  return {
                    target: "idle",
                    context: {
                      feeds: event.output.feeds,
                      items: event.output.items,
                      refreshingKey: undefined,
                      pendingRefreshUrls: undefined,
                    },
                  };
                },
              },
              onError: {
                to: ({ event }, enq) => {
                  enq.emit({
                    type: "toast",
                    level: "error",
                    title: "Feed refresh failed",
                    description: event.error instanceof Error ? event.error.message : String(event.error),
                  });
                  return { target: "idle", context: { refreshingKey: undefined, pendingRefreshUrls: undefined } };
                },
              },
            },
          },
        },
      },
      chord: {
        initial: "idle",
        states: {
          idle: { on: { START_G: { target: "awaitingG" } } },
          awaitingG: {
            after: { 1000: { target: "idle" } },
            on: { CLEAR_CHORD: { target: "idle" } },
          },
        },
      },
      help: {
        initial: "closed",
        states: {
          closed: {
            on: {
              TOGGLE_HELP: { target: "open" },
              SET_HELP: { to: ({ event }) => (event.open ? { target: "open" } : {}) },
            },
          },
          open: {
            on: {
              TOGGLE_HELP: { target: "closed" },
              SET_HELP: { to: ({ event }) => (!event.open ? { target: "closed" } : {}) },
            },
          },
        },
      },
      mobileNav: {
        initial: "closed",
        states: {
          closed: { on: { SET_MOBILE_NAV: { to: ({ event }) => (event.open ? { target: "open" } : {}) } } },
          open: {
            on: {
              SET_MOBILE_NAV: { to: ({ event }) => (!event.open ? { target: "closed" } : {}) },
              SET_FILTER: { target: "closed" },
            },
          },
        },
      },
    },
  });
};

// ============================================================================
// 3. React UI (Ark UI + Tailwind v4 system theme, zero custom CSS)
// ============================================================================

const toaster = createToaster({ placement: "bottom-end", overlap: true, gap: 8 });

const isEditable = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);

const isSafeUrl = (raw: string): boolean => {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
};

const SidebarPanel = ({
  filter,
  view,
  refreshingKey,
  searchRef,
  onPatch,
  onRefresh,
  onHelp,
}: {
  readonly filter: FilterState;
  readonly view: DerivedView;
  readonly refreshingKey: string | undefined;
  readonly searchRef: React.RefObject<HTMLInputElement | null>;
  readonly onPatch: (patch: Partial<FilterState>) => void;
  readonly onRefresh: (key: string, urls?: ReadonlyArray<string>) => void;
  readonly onHelp: () => void;
}): JSX.Element => {
  const modeCollection = useMemo(
    () =>
      createListCollection({
        items: [
          { value: "age", label: `age:${AGE_STEPS[filter.ageIndex]?.label ?? "∞"}` },
          { value: "velocity", label: `vel:${VELOCITY_STEPS[filter.velocityIndex]?.label ?? "∞"}` },
        ],
      }),
    [filter.ageIndex, filter.velocityIndex],
  );

  const sliderVal = filter.sliderMode === "age" ? filter.ageIndex : filter.velocityIndex;
  const maxStep = (filter.sliderMode === "age" ? AGE_STEPS.length : VELOCITY_STEPS.length) - 1;

  return (
    <div className="flex h-full flex-col bg-neutral-50 dark:bg-neutral-900 border-r border-neutral-200 dark:border-neutral-800">
      <div className="flex shrink-0 items-center gap-2 border-b border-neutral-200 dark:border-neutral-800 h-12 px-3">
        <span className="font-semibold text-sm tracking-tight flex-1">RSS Reader</span>
        {view.last24hCount > 0
          ? (
            <span
              title="Items published in the last 24 hours"
              className="inline-flex items-center rounded-full border border-dashed border-neutral-400 dark:border-neutral-600 px-2 py-0.5 text-[11px] font-medium tabular-nums text-neutral-700 dark:text-neutral-300"
            >
              {view.last24hCount}
            </span>
          )
          : null}
        <button
          type="button"
          onClick={() => onRefresh("all")}
          disabled={refreshingKey !== undefined}
          title="Refresh all feeds (r)"
          className="min-h-8 min-w-8 inline-flex items-center justify-center rounded-md text-sm text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200 dark:hover:bg-neutral-800 disabled:opacity-40 cursor-pointer"
        >
          <span className={refreshingKey === "all" ? "inline-block animate-spin" : ""}>↻</span>
        </button>
        <button
          type="button"
          onClick={onHelp}
          title="Keyboard shortcuts (?)"
          className="hidden lg:inline-flex min-h-8 min-w-8 items-center justify-center rounded-md text-xs font-mono text-neutral-500 dark:text-neutral-400 hover:bg-neutral-200 dark:hover:bg-neutral-800 cursor-pointer"
        >
          ?
        </button>
      </div>

      <div className="shrink-0 px-2 pt-2 pb-1 border-b border-neutral-200 dark:border-neutral-800">
        <Tabs.Root
          value={filter.tab}
          onValueChange={(d) => {
            if (d.value === "author" || d.value === "platform" || d.value === "topics") {
              onPatch({ tab: d.value, filter: undefined });
            }
          }}
        >
          <Tabs.List className="grid grid-cols-3 gap-1">
            {DIMENSIONS.map((dim) => (
              <Tabs.Trigger
                key={dim}
                value={dim}
                className="min-h-9 lg:min-h-7 px-2 py-1 rounded-md text-xs font-medium capitalize cursor-pointer text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 data-[selected]:bg-neutral-200 dark:data-[selected]:bg-neutral-800 data-[selected]:text-neutral-900 dark:data-[selected]:text-neutral-100"
              >
                {dim}
              </Tabs.Trigger>
            ))}
          </Tabs.List>
        </Tabs.Root>
      </div>

      <ScrollArea.Root className="relative flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden">
        <ScrollArea.Viewport className="h-full w-full min-w-0 overflow-y-auto overflow-x-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <ScrollArea.Content
            style={{ minWidth: 0, width: "100%" }}
            className="w-full max-w-full min-w-0! overflow-x-hidden p-2 space-y-0.5"
          >
            <button
              type="button"
              onClick={() => onPatch({ filter: undefined })}
              className={`w-full min-h-10 lg:min-h-8 px-2.5 py-1.5 rounded-md flex items-center justify-between gap-2 text-left text-xs font-medium cursor-pointer ${
                filter.filter === undefined
                  ? "bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-950"
                  : "text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-800/70"
              }`}
            >
              <span>All</span>
              <span className="text-[11px] tabular-nums opacity-70">
                {filter.unreadOnly ? view.unreadCount : view.allCount}
              </span>
            </button>

            {view.categories.map((cat) => {
              const active = filter.filter === cat.value;
              const key = `${filter.tab}:${cat.value}`;
              return (
                <div
                  key={cat.value}
                  className={`group flex items-center gap-1 rounded-md ${
                    active
                      ? "bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-950"
                      : "text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-800/70"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onPatch({ filter: active ? undefined : cat.value })}
                    className="flex-1 min-w-0 min-h-10 lg:min-h-8 pl-2.5 pr-1 py-1.5 flex items-center justify-between gap-2 text-left text-xs cursor-pointer"
                  >
                    <span className="truncate flex items-center gap-1.5">
                      {cat.errorCount > 0 ? <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" /> : null}
                      <span className="truncate">{cat.value}</span>
                    </span>
                    <span className="text-[11px] tabular-nums opacity-60 shrink-0">{cat.count}</span>
                  </button>
                  <button
                    type="button"
                    disabled={refreshingKey !== undefined}
                    title={`Refresh ${cat.value}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRefresh(key, cat.urls);
                    }}
                    className={`min-h-8 min-w-7 inline-flex items-center justify-center rounded-md text-xs shrink-0 mr-1 cursor-pointer disabled:opacity-30 ${
                      active ? "opacity-70 hover:opacity-100" : "opacity-30 group-hover:opacity-100"
                    }`}
                  >
                    <span className={refreshingKey === key ? "inline-block animate-spin" : ""}>↻</span>
                  </button>
                </div>
              );
            })}
          </ScrollArea.Content>
        </ScrollArea.Viewport>
        <ScrollArea.Scrollbar
          orientation="vertical"
          className="flex absolute top-0 right-0 h-full w-2.5 touch-none select-none p-0.5 transition-opacity opacity-0 data-[hover]:opacity-100 data-[scrolling]:opacity-100"
        >
          <ScrollArea.Thumb className="relative flex-1 rounded-full bg-neutral-400/70 dark:bg-neutral-600/80 hover:bg-neutral-500" />
        </ScrollArea.Scrollbar>
        <ScrollArea.Corner />
      </ScrollArea.Root>

      <div className="shrink-0 border-t border-neutral-200 dark:border-neutral-800 p-2.5 space-y-2.5">
        <div className="flex items-center gap-2">
          <div className="flex-1 min-w-0">
            <Slider.Root
              min={0}
              max={maxStep}
              step={1}
              value={[sliderVal]}
              onValueChange={(d) => {
                const v = d.value[0];
                if (v !== undefined) {
                  onPatch(filter.sliderMode === "age" ? { ageIndex: v } : { velocityIndex: v });
                }
              }}
            >
              <Slider.Control className="relative flex items-center h-8 lg:h-5 select-none touch-none">
                <Slider.Track className="relative h-1.5 flex-1 rounded-full bg-neutral-300 dark:bg-neutral-700 overflow-hidden">
                  <Slider.Range className="absolute h-full bg-neutral-900 dark:bg-neutral-100" />
                </Slider.Track>
                <Slider.Thumb
                  index={0}
                  className="w-4 h-4 lg:w-3.5 lg:h-3.5 rounded-full bg-white dark:bg-neutral-950 border-2 border-neutral-900 dark:border-neutral-100 shadow-sm cursor-pointer"
                >
                  <Slider.HiddenInput />
                </Slider.Thumb>
              </Slider.Control>
            </Slider.Root>
          </div>

          <Select.Root
            collection={modeCollection}
            value={[filter.sliderMode]}
            onValueChange={(d) => {
              const next = d.value[0];
              if (next === "age" || next === "velocity") onPatch({ sliderMode: next });
            }}
          >
            <Select.Control>
              <Select.Trigger
                title={filter.sliderMode === "age" ? "Hide older items (v)" : "Hide high-frequency feeds (v)"}
                className="min-h-8 lg:min-h-7 w-24 px-2 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-[11px] font-mono tabular-nums flex items-center justify-between gap-1 cursor-pointer"
              >
                <Select.ValueText />
                <Select.Indicator className="opacity-50 text-[10px]">▾</Select.Indicator>
              </Select.Trigger>
            </Select.Control>
            <Portal>
              <Select.Positioner>
                <Select.Content className="z-50 min-w-28 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 shadow-lg p-1 text-xs">
                  {modeCollection.items.map((item) => (
                    <Select.Item
                      key={item.value}
                      item={item}
                      className="px-2 py-1.5 rounded cursor-pointer font-mono hover:bg-neutral-100 dark:hover:bg-neutral-800 data-[highlighted]:bg-neutral-100 dark:data-[highlighted]:bg-neutral-800"
                    >
                      <Select.ItemText>{item.label}</Select.ItemText>
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Positioner>
            </Portal>
            <Select.HiddenSelect />
          </Select.Root>
        </div>

        <SegmentGroup.Root
          value={filter.unreadOnly ? "unread" : "all"}
          onValueChange={(d) => onPatch({ unreadOnly: d.value === "unread" })}
          className="grid grid-cols-2 rounded-md border border-neutral-300 dark:border-neutral-700 bg-neutral-200/50 dark:bg-neutral-950/60 p-0.5 gap-0.5"
        >
          {[
            { value: "all", label: `All (${view.allCount})` },
            { value: "unread", label: `Unread (${view.unreadCount})` },
          ].map((opt) => (
            <SegmentGroup.Item
              key={opt.value}
              value={opt.value}
              className="min-h-8 lg:min-h-6 px-2 py-1 rounded text-[11px] font-medium text-center cursor-pointer text-neutral-600 dark:text-neutral-400 data-[state=checked]:bg-white dark:data-[state=checked]:bg-neutral-800 data-[state=checked]:text-neutral-900 dark:data-[state=checked]:text-neutral-100"
            >
              <SegmentGroup.ItemText>{opt.label}</SegmentGroup.ItemText>
              <SegmentGroup.ItemHiddenInput />
            </SegmentGroup.Item>
          ))}
        </SegmentGroup.Root>

        <Field.Root>
          <Field.Input
            ref={searchRef}
            type="search"
            value={filter.query}
            onChange={(e) => onPatch({ query: e.target.value })}
            placeholder="Search… (/)"
            className="w-full min-h-9 lg:min-h-8 px-2.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-xs placeholder:text-neutral-400 focus:outline-none focus:ring-2 focus:ring-neutral-400"
          />
        </Field.Root>

        {view.errorFeeds.length > 0
          ? (
            <p
              className="text-[11px] text-amber-600 dark:text-amber-400 m-0 truncate"
              title={view.errorFeeds.map((f) => `${f.author}: ${f.lastError}`).join("\n")}
            >
              {view.errorFeeds.length} {view.errorFeeds.length === 1 ? "feed" : "feeds"} had fetch errors
            </p>
          )
          : null}
      </div>
    </div>
  );
};

const RssApp = ({ initial }: { readonly initial: SnapshotPayload }): JSX.Element => {
  const actorRef = useRef<ReturnType<typeof createActor<ReturnType<typeof createRssMachine>>> | null>(null);
  if (actorRef.current === null) {
    actorRef.current = createActor(
      createRssMachine({
        initial,
        initialFilter: parseFilterFromSearch(window.location.search),
        api: browserApiClient,
      }),
    );
    actorRef.current.start();
  }
  const actor = actorRef.current;

  const snap = useSyncExternalStore(
    useCallback((cb) => actor.subscribe(cb).unsubscribe, [actor]),
    useCallback(() => actor.getSnapshot(), [actor]),
  );

  const searchRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Map<number, HTMLLIElement>>(new Map());

  const ctx = snap.context;
  const view = useMemo(() => deriveView(ctx.feeds, ctx.items, ctx.filter), [ctx.feeds, ctx.items, ctx.filter]);
  const isHelpOpen = snap.matches({ help: "open" });
  const isMobileNavOpen = snap.matches({ mobileNav: "open" });
  const isPendingG = snap.matches({ chord: "awaitingG" });

  useEffect(() => {
    const s1 = actor.on("urlSync", (f) => {
      const next = buildUrlFromFilter(f);
      if (window.location.pathname + window.location.search !== next) {
        window.history.replaceState(null, "", next);
      }
    });
    const s2 = actor.on("toast", (t) => {
      toaster.create({
        title: t.title,
        description: t.description,
        type: t.level,
        action: t.undo
          ? {
            label: "Undo",
            onClick: () =>
              actor.send({
                type: "SET_ITEM_READ",
                id: t.undo!.id,
                title: t.undo!.title,
                read: t.undo!.read,
                showUndoToast: false,
              }),
          }
          : undefined,
      });
    });
    const s3 = actor.on("persistRead", ({ id, read, prevReadAt }) => {
      browserApiClient.setItemRead(id, read).catch((e) => {
        actor.send({ type: "READ_FAILED", id, prevReadAt, error: e instanceof Error ? e.message : String(e) });
      });
    });
    return () => {
      s1.unsubscribe();
      s2.unsubscribe();
      s3.unsubscribe();
    };
  }, [actor]);

  useEffect(() => {
    if (ctx.focusedId !== undefined) rowRefs.current.get(ctx.focusedId)?.scrollIntoView({ block: "nearest" });
  }, [ctx.focusedId]);

  const openItem = useCallback((item: FeedItem) => {
    if (item.readAt === undefined) {
      actor.send({ type: "SET_ITEM_READ", id: item.id, title: item.title, read: true, showUndoToast: false });
    }
    if (isSafeUrl(item.link)) window.open(item.link, "_blank", "noopener,noreferrer");
  }, [actor]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const resolved = resolveRssVimKey({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        altGraph: e.getModifierState("AltGraph"),
        isEditable: isEditable(e.target),
        hasOpenDialog: isHelpOpen || isMobileNavOpen,
        pendingG: isPendingG,
      });
      if (resolved.nextPendingG) {
        e.preventDefault();
        actor.send({ type: "START_G" });
        return;
      }
      if (isPendingG && !resolved.nextPendingG) actor.send({ type: "CLEAR_CHORD" });
      if (!resolved.command) return;

      e.preventDefault();
      const ids = view.items.map((i) => i.id);
      const focused = view.items.find((i) => i.id === ctx.focusedId) ?? view.items[0];
      switch (resolved.command.type) {
        case "next":
          actor.send({ type: "MOVE_FOCUS", delta: 1, visibleIds: ids });
          break;
        case "prev":
          actor.send({ type: "MOVE_FOCUS", delta: -1, visibleIds: ids });
          break;
        case "half_page_down":
          actor.send({ type: "MOVE_FOCUS", delta: HALF_PAGE_STEP, visibleIds: ids });
          break;
        case "half_page_up":
          actor.send({ type: "MOVE_FOCUS", delta: -HALF_PAGE_STEP, visibleIds: ids });
          break;
        case "first":
          actor.send({ type: "MOVE_FOCUS", delta: "first", visibleIds: ids });
          break;
        case "last":
          actor.send({ type: "MOVE_FOCUS", delta: "last", visibleIds: ids });
          break;
        case "open_selected":
          if (focused) openItem(focused);
          break;
        case "toggle_read_selected":
          if (focused) {
            actor.send({
              type: "SET_ITEM_READ",
              id: focused.id,
              title: focused.title,
              read: focused.readAt === undefined,
              showUndoToast: true,
            });
          }
          break;
        case "undo_last":
          actor.send({ type: "UNDO_LAST_READ" });
          break;
        case "refresh_current": {
          const cat = ctx.filter.filter
            ? view.categories.find((c) => c.value === ctx.filter.filter)
            : undefined;
          actor.send(
            cat
              ? { type: "REFRESH", key: `${ctx.filter.tab}:${cat.value}`, urls: cat.urls }
              : { type: "REFRESH", key: "all" },
          );
          break;
        }
        case "goto_tab":
          actor.send({ type: "SET_FILTER", patch: { tab: resolved.command.tab, filter: undefined } });
          break;
        case "toggle_unread_only":
          actor.send({ type: "SET_FILTER", patch: { unreadOnly: !ctx.filter.unreadOnly } });
          break;
        case "toggle_slider_mode":
          actor.send({
            type: "SET_FILTER",
            patch: { sliderMode: ctx.filter.sliderMode === "age" ? "velocity" : "age" },
          });
          break;
        case "focus_search":
          searchRef.current?.focus();
          searchRef.current?.select();
          break;
        case "toggle_help":
          actor.send({ type: "TOGGLE_HELP" });
          break;
        case "escape":
          if (isHelpOpen) actor.send({ type: "SET_HELP", open: false });
          else if (isMobileNavOpen) actor.send({ type: "SET_MOBILE_NAV", open: false });
          else if (isEditable(document.activeElement)) (document.activeElement as HTMLElement).blur();
          else if (ctx.filter.filter || ctx.filter.query) {
            actor.send({ type: "SET_FILTER", patch: { filter: undefined, query: "" } });
          }
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [actor, ctx.filter, ctx.focusedId, isHelpOpen, isMobileNavOpen, isPendingG, openItem, view]);

  const sidebarProps = {
    filter: ctx.filter,
    view,
    refreshingKey: ctx.refreshingKey,
    searchRef,
    onPatch: (patch: Partial<FilterState>) => actor.send({ type: "SET_FILTER", patch }),
    onRefresh: (key: string, urls?: ReadonlyArray<string>) => actor.send({ type: "REFRESH", key, urls }),
    onHelp: () => actor.send({ type: "TOGGLE_HELP" }),
  };

  return (
    <div className="h-dvh w-full flex overflow-hidden bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100">
      <aside className="hidden lg:block w-72 shrink-0 h-full">
        <SidebarPanel {...sidebarProps} />
      </aside>

      <div className="flex-1 min-w-0 flex flex-col h-full overflow-hidden">
        <header className="lg:hidden shrink-0 h-12 px-3 border-b border-neutral-200 dark:border-neutral-800 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => actor.send({ type: "SET_MOBILE_NAV", open: true })}
              aria-label="Open feed filters"
              className="min-h-10 min-w-10 -ml-1 inline-flex items-center justify-center rounded-md hover:bg-neutral-100 dark:hover:bg-neutral-900 cursor-pointer"
            >
              ☰
            </button>
            <span className="text-sm font-semibold truncate">{ctx.filter.filter ?? "RSS Reader"}</span>
            <span className="text-xs text-neutral-400 tabular-nums">{view.items.length}</span>
          </div>
          <button
            type="button"
            disabled={ctx.refreshingKey !== undefined}
            onClick={() => actor.send({ type: "REFRESH", key: "all" })}
            aria-label="Refresh feeds"
            className="min-h-10 min-w-10 inline-flex items-center justify-center rounded-md border border-neutral-300 dark:border-neutral-700 cursor-pointer disabled:opacity-40"
          >
            <span className={ctx.refreshingKey !== undefined ? "inline-block animate-spin" : ""}>↻</span>
          </button>
        </header>

        <ScrollArea.Root className="relative flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden">
          <ScrollArea.Viewport className="h-full w-full min-w-0 overflow-y-auto overflow-x-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <ScrollArea.Content
              style={{ minWidth: 0, width: "100%" }}
              className="w-full max-w-full min-w-0! overflow-x-hidden"
            >
              {view.items.length === 0
                ? (
                  <div className="flex flex-col items-center justify-center text-center px-6 py-20 gap-2">
                    <p className="text-sm font-medium text-neutral-600 dark:text-neutral-400 m-0">
                      {view.fetchedFeeds === 0
                        ? "Feeds have not been fetched yet."
                        : ctx.filter.query.trim()
                        ? `No results for "${ctx.filter.query.trim()}".`
                        : "All quiet on the wire."}
                    </p>
                    {view.fetchedFeeds === 0
                      ? (
                        <button
                          type="button"
                          onClick={() => actor.send({ type: "REFRESH", key: "all" })}
                          className="mt-1 min-h-10 lg:min-h-8 px-3 rounded-md bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-950 text-xs font-medium cursor-pointer"
                        >
                          Refresh feeds
                        </button>
                      )
                      : null}
                  </div>
                )
                : (
                  <ul className="list-none m-0 p-0">
                    {view.items.map((item) => {
                      const unread = item.readAt === undefined;
                      const focused = ctx.focusedId === item.id;
                      const showAuthor = Boolean(item.author && item.author.toLowerCase() !== item.feedTitle.toLowerCase());
                      return (
                        <li
                          key={item.id}
                          ref={(el) => {
                            if (el) rowRefs.current.set(item.id, el);
                            else rowRefs.current.delete(item.id);
                          }}
                          className={`group flex items-start gap-2.5 px-4 py-3 border-b border-neutral-200/80 dark:border-neutral-800/80 ${
                            focused
                              ? "bg-neutral-100 dark:bg-neutral-900/90 ring-1 ring-inset ring-neutral-300 dark:ring-neutral-700"
                              : "hover:bg-neutral-50 dark:hover:bg-neutral-900/50"
                          }`}
                        >
                          <button
                            type="button"
                            title={unread ? "Mark read (m)" : "Mark unread (m)"}
                            aria-label={unread ? "Mark read" : "Mark unread"}
                            onClick={(e) => {
                              e.stopPropagation();
                              actor.send({
                                type: "SET_ITEM_READ",
                                id: item.id,
                                title: item.title,
                                read: unread,
                                showUndoToast: true,
                              });
                            }}
                            className="mt-1 min-h-8 min-w-8 -m-2 inline-flex items-center justify-center shrink-0 cursor-pointer"
                          >
                            <span
                              className={`inline-block w-2 h-2 rounded-full ${
                                unread
                                  ? "bg-blue-500 dark:bg-blue-400"
                                  : "bg-neutral-300 dark:bg-neutral-700 opacity-50 group-hover:opacity-100"
                              }`}
                            />
                          </button>

                          <div
                            role="button"
                            tabIndex={0}
                            onClick={() => openItem(item)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                openItem(item);
                              }
                            }}
                            className="flex-1 min-w-0 space-y-1 cursor-pointer"
                          >
                            <div
                              className={`text-sm leading-snug ${
                                unread
                                  ? "font-medium text-neutral-950 dark:text-neutral-50"
                                  : "font-normal text-neutral-500 dark:text-neutral-400"
                              }`}
                            >
                              {item.title}
                            </div>
                            {showAuthor
                              ? (
                                <div className="text-[11px] uppercase tracking-wide font-semibold text-neutral-500 dark:text-neutral-400">
                                  {item.author}
                                </div>
                              )
                              : null}
                            {item.snippet
                              ? (
                                <p className="text-xs text-neutral-600 dark:text-neutral-400 leading-relaxed m-0 line-clamp-2">
                                  {item.snippet}
                                </p>
                              )
                              : null}
                            <p className="text-[11px] text-neutral-400 dark:text-neutral-500 m-0 tabular-nums">
                              {formatItemMetaLine(item)}
                            </p>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
            </ScrollArea.Content>
          </ScrollArea.Viewport>
          <ScrollArea.Scrollbar
            orientation="vertical"
            className="hidden lg:flex absolute top-0 right-0 h-full w-2.5 touch-none select-none p-0.5 transition-opacity opacity-0 data-[hover]:opacity-100 data-[scrolling]:opacity-100"
          >
            <ScrollArea.Thumb className="relative flex-1 rounded-full bg-neutral-400/70 dark:bg-neutral-600/80 hover:bg-neutral-500" />
          </ScrollArea.Scrollbar>
          <ScrollArea.Corner />
        </ScrollArea.Root>
      </div>

      <Dialog.Root
        open={isMobileNavOpen}
        onOpenChange={(d) => actor.send({ type: "SET_MOBILE_NAV", open: d.open })}
      >
        <Portal>
          <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/40 lg:hidden" />
          <Dialog.Positioner className="fixed inset-y-0 left-0 z-50 w-80 max-w-[85vw] lg:hidden">
            <Dialog.Content className="h-full w-full shadow-2xl">
              <SidebarPanel {...sidebarProps} />
            </Dialog.Content>
          </Dialog.Positioner>
        </Portal>
      </Dialog.Root>

      <Dialog.Root
        open={isHelpOpen}
        onOpenChange={(d) => actor.send({ type: "SET_HELP", open: d.open })}
      >
        <Portal>
          <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/50" />
          <Dialog.Positioner className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <Dialog.Content className="w-full max-w-md rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 shadow-2xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <Dialog.Title className="text-sm font-semibold m-0">Keyboard shortcuts</Dialog.Title>
                <Dialog.CloseTrigger className="min-h-8 min-w-8 rounded-md text-xs hover:bg-neutral-200 dark:hover:bg-neutral-800 cursor-pointer">
                  ✕
                </Dialog.CloseTrigger>
              </div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs m-0">
                {[
                  ["j / k", "Next / previous item"],
                  ["gg / G", "First / last item"],
                  ["Ctrl-d / Ctrl-u", "Half-page down / up"],
                  ["Enter / o", "Open item in new tab and mark read"],
                  ["m / e", "Toggle read / unread"],
                  ["u", "Undo last read change"],
                  ["r", "Refresh current category (or all)"],
                  ["ga / gp / gt", "Switch tab: author / platform / topics"],
                  ["gu", "Toggle Unread filter"],
                  ["v", "Toggle slider mode (age / velocity)"],
                  ["/", "Focus search"],
                  ["Esc", "Close dialog / clear filter"],
                ].map(([keys, desc]) => (
                  <div key={keys} className="contents">
                    <dt className="font-mono text-neutral-700 dark:text-neutral-300">{keys}</dt>
                    <dd className="text-neutral-500 dark:text-neutral-400 m-0">{desc}</dd>
                  </div>
                ))}
              </dl>
            </Dialog.Content>
          </Dialog.Positioner>
        </Portal>
      </Dialog.Root>

      <Toaster toaster={toaster}>
        {(toast) => (
          <Toast.Root
            key={toast.id}
            className="rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 shadow-lg px-3.5 py-2.5 min-w-64 max-w-sm flex items-start justify-between gap-3"
          >
            <div className="min-w-0 space-y-0.5">
              <Toast.Title className="text-xs font-semibold">{toast.title}</Toast.Title>
              {toast.description
                ? <Toast.Description className="text-xs text-neutral-500 dark:text-neutral-400 truncate">{toast.description}</Toast.Description>
                : null}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {toast.action
                ? (
                  <Toast.ActionTrigger className="px-2 py-1 rounded text-xs font-medium bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-950 cursor-pointer">
                    {toast.action.label}
                  </Toast.ActionTrigger>
                )
                : null}
              <Toast.CloseTrigger className="px-1.5 py-1 rounded text-xs text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 cursor-pointer">
                ✕
              </Toast.CloseTrigger>
            </div>
          </Toast.Root>
        )}
      </Toaster>
    </div>
  );
};

if (typeof document !== "undefined") {
  const rootEl = document.getElementById("root");
  const stateEl = document.getElementById("initial-state");
  if (rootEl && stateEl?.textContent) {
    createRoot(rootEl).render(<RssApp initial={JSON.parse(stateEl.textContent) as SnapshotPayload} />);
  }
}
