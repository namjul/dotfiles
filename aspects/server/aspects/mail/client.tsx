import { Collapsible } from "@ark-ui/react/collapsible";
import { Dialog } from "@ark-ui/react/dialog";
import { Field } from "@ark-ui/react/field";
import { Format } from "@ark-ui/react/format";
import { createListCollection, Listbox } from "@ark-ui/react/listbox";
import { Pagination } from "@ark-ui/react/pagination";
import { Portal } from "@ark-ui/react/portal";
import { ScrollArea } from "@ark-ui/react/scroll-area";
import { SegmentGroup } from "@ark-ui/react/segment-group";
import { Tabs } from "@ark-ui/react/tabs";
import { createToaster, Toast, Toaster } from "@ark-ui/react/toast";
import { Toggle } from "@ark-ui/react/toggle";
import { type FormEvent, type JSX, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  AttachmentRecord,
  CategoryCount,
  ListMessagesResult,
  MessageDetail,
  MessageSummary,
} from "./store.ts";
import type {
  DismissApiResponse,
  MailInitialPayload,
  MessagesApiResponse,
  RecencyWindow,
} from "./web.ts";

// ============================================================================
// 1. Pure Client State, Vim Keybinding & Projection Logic (Directly Testable)
// ============================================================================

const TRIAGE_ORDER: ReadonlyArray<string> = ["urgent", "action", "review", "done"];
const TRIAGE_SET = new Set(TRIAGE_ORDER);
const ACTIVE_TRIAGE_SET = new Set(["urgent", "action", "review"]);

export interface SplitCategories {
  readonly triage: ReadonlyArray<CategoryCount>;
  readonly archive: ReadonlyArray<CategoryCount>;
}

export interface ClassificationRow {
  readonly question: string;
  readonly choice: string;
  readonly probsText: string;
}

export interface ParsedClassification {
  readonly model: string;
  readonly rows: ReadonlyArray<ClassificationRow>;
}

export type VimCommand =
  | { readonly type: "next" }
  | { readonly type: "prev" }
  | { readonly type: "half_page_down" }
  | { readonly type: "half_page_up" }
  | { readonly type: "first" }
  | { readonly type: "last" }
  | { readonly type: "next_page" }
  | { readonly type: "prev_page" }
  | { readonly type: "toggle_done" }
  | { readonly type: "undo_last" }
  | { readonly type: "toggle_view_mode" }
  | { readonly type: "focus_search" }
  | { readonly type: "goto_tab"; readonly tab: string }
  | { readonly type: "set_window"; readonly window: RecencyWindow }
  | { readonly type: "toggle_help" }
  | { readonly type: "escape" };

export interface VimKeyInput {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly altGraph?: boolean | undefined;
  readonly isEditable: boolean;
  readonly hasOpenDialog: boolean;
  readonly pendingG: boolean;
}

export interface VimKeyResolution {
  readonly nextPendingG: boolean;
  readonly command: VimCommand | undefined;
}

export interface OptimisticDismissResult {
  readonly items: ReadonlyArray<MessageSummary>;
  readonly nextSelectedId: number | undefined;
  readonly removedFromList: boolean;
}

export const isTriageTab = (name: string): boolean => TRIAGE_SET.has(name);

export const splitNavCategories = (
  categories: ReadonlyArray<CategoryCount>,
  activeCategory?: string,
): SplitCategories => {
  const byName = new Map(categories.map((c) => [c.name, c]));
  const triage: Array<CategoryCount> = [];
  for (const name of TRIAGE_ORDER) {
    const entry = byName.get(name);
    if (entry !== undefined && entry.count > 0) {
      triage.push(entry);
    } else if (activeCategory === name) {
      triage.push({ name, count: 0 });
    }
  }
  const archive = categories.filter((c) => !TRIAGE_SET.has(c.name));
  return { triage, archive };
};

export const formatCategoryLabel = (name: string): string => {
  switch (name) {
    case "all":
      return "All";
    case "urgent":
      return "Urgent";
    case "action":
      return "Action";
    case "review":
      return "Review";
    case "done":
      return "Done";
    case "unclassified":
      return "Unclassified";
    case "email_lists":
      return "Email Lists";
    case "potential_spam":
      return "Potential Spam";
    default:
      return name.charAt(0).toUpperCase() + name.slice(1);
  }
};

const SHORT_MONTHS: ReadonlyArray<string> = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export interface EmptyStateCopy {
  readonly headline: string;
  readonly detail: string;
  readonly actionLabel?: string | undefined;
  readonly actionKind?: "clear_search" | "all_time" | "goto_action" | "goto_all" | undefined;
}

export interface InboxPulse {
  readonly label: string;
  readonly tone: "urgent" | "action" | "clear";
  readonly targetTab: string;
}

export const formatDate = (ms: number): string => {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
};

export const formatListDate = (ms: number, nowMs: number = Date.now()): string => {
  const d = new Date(ms);
  const now = new Date(nowMs);
  if (Number.isNaN(d.getTime())) return "";

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfMsg = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfMsg) / 86_400_000);

  if (dayDiff === 0) {
    const hh = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    return `Today ${hh}:${min}`;
  }
  if (dayDiff === 1) return "Yesterday";
  if (d.getFullYear() === now.getFullYear()) {
    return `${SHORT_MONTHS[d.getMonth()] ?? ""} ${d.getDate()}`;
  }
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
};

export const describeInboxPulse = (
  categories: ReadonlyArray<CategoryCount>,
): InboxPulse => {
  const counts = new Map(categories.map((c) => [c.name, c.count]));
  const urgent = counts.get("urgent") ?? 0;
  const action = counts.get("action") ?? 0;
  if (urgent > 0 && action > 0) {
    return { label: `${urgent} urgent · ${action} action`, tone: "urgent", targetTab: "urgent" };
  }
  if (urgent > 0) {
    return { label: `${urgent} urgent`, tone: "urgent", targetTab: "urgent" };
  }
  if (action > 0) {
    return { label: `${action} action`, tone: "action", targetTab: "action" };
  }
  return { label: "All clear", tone: "clear", targetTab: "all" };
};

export const describeEmptyState = (params: {
  readonly activeCategory: string;
  readonly query: string;
  readonly window: RecencyWindow;
  readonly categories: ReadonlyArray<CategoryCount>;
}): EmptyStateCopy => {
  const trimmedQ = params.query.trim();
  if (trimmedQ.length > 0) {
    return {
      headline: `Nothing matched "${trimmedQ}".`,
      detail: params.window !== "all"
        ? `Only searched the last ${params.window} in ${formatCategoryLabel(params.activeCategory)}.`
        : `Try another keyword or widen to All.`,
      actionLabel: params.window !== "all" ? "Search All time" : "Clear search",
      actionKind: params.window !== "all" ? "all_time" : "clear_search",
    };
  }
  if (params.window !== "all") {
    return {
      headline: `Quiet stretch — nothing in the last ${params.window}.`,
      detail: `Older mail is still indexed in the archive.`,
      actionLabel: "Show All time",
      actionKind: "all_time",
    };
  }

  const counts = new Map(params.categories.map((c) => [c.name, c.count]));
  switch (params.activeCategory) {
    case "urgent":
      return (counts.get("action") ?? 0) > 0
        ? {
          headline: "Nothing on fire.",
          detail: "Zero urgent messages right now.",
          actionLabel: "Check Action",
          actionKind: "goto_action",
        }
        : {
          headline: "Nothing on fire.",
          detail: "Zero urgent messages right now.",
          actionLabel: "Browse All",
          actionKind: "goto_all",
        };
    case "action":
      return {
        headline: "Desk clear.",
        detail: "Nothing waiting on a reply or decision.",
        actionLabel: "Browse All",
        actionKind: "goto_all",
      };
    case "review":
      return {
        headline: "Nothing uncertain left to check.",
        detail: "Every classified message met the confidence threshold.",
      };
    case "done":
      return {
        headline: "Nothing tucked away yet.",
        detail: "Press e on any message (or tap Done) to clear it from triage.",
      };
    default:
      return {
        headline: `All quiet in ${formatCategoryLabel(params.activeCategory)}.`,
        detail: "No messages sit in this view right now.",
      };
  }
};

export const formatSender = (msg: Pick<MessageSummary, "fromName" | "fromAddress">): string => {
  if (msg.fromName && msg.fromAddress) return `${msg.fromName} <${msg.fromAddress}>`;
  return msg.fromName || msg.fromAddress || "(unknown sender)";
};

export const formatShortSender = (
  msg: Pick<MessageSummary, "fromName" | "fromAddress">,
): string => msg.fromName.trim() || msg.fromAddress.trim() || "(unknown sender)";

export const describeRowTag = (
  msg: MessageSummary,
  activeCategory: string,
): string | undefined => {
  if (msg.dismissedAt !== undefined && activeCategory !== "done") return "done";
  if (msg.needsReview && activeCategory !== "review") return "review";
  if (activeCategory === "all" && msg.category) return formatCategoryLabel(msg.category);
  if (activeCategory === "urgent" && msg.needsAction) return "action";
  if (activeCategory === "action" && msg.urgency === "high") return "urgent";
  if (activeCategory === "action" && msg.urgency === "low") return "soon";
  return undefined;
};

export const buildAppUrl = (params: {
  readonly cat: string;
  readonly q: string;
  readonly win: RecencyWindow;
  readonly page: number;
  readonly m?: number | undefined;
}): string => {
  const sp = new URLSearchParams();
  if (params.q.trim().length > 0) sp.set("q", params.q.trim());
  if (params.cat && params.cat !== "all") sp.set("cat", params.cat);
  if (params.win !== "all") sp.set("win", params.win);
  if (params.page > 1) sp.set("page", String(params.page));
  if (params.m !== undefined) sp.set("m", String(params.m));
  const qs = sp.toString();
  return qs ? `/?${qs}` : "/";
};

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const parseClassification = (rawJson: string | undefined): ParsedClassification | undefined => {
  if (!rawJson) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed["answers"])) return undefined;
  const model = typeof parsed["model"] === "string" ? parsed["model"] : "unknown";
  const rows: Array<ClassificationRow> = [];
  for (const [question, rawAns] of Object.entries(parsed["answers"])) {
    if (!isPlainRecord(rawAns)) continue;
    const choice = typeof rawAns["choice"] === "string" ? rawAns["choice"] : "-";
    const probsText = isPlainRecord(rawAns["probabilities"])
      ? Object.entries(rawAns["probabilities"])
        .filter((e): e is [string, number] => typeof e[1] === "number")
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([k, v]) => `${k} ${Math.round(v * 100)}%`)
        .join(" · ")
      : "";
    rows.push({ question, choice, probsText });
  }
  return rows.length > 0 ? { model, rows } : undefined;
};

export const resolveVimKey = (input: VimKeyInput): VimKeyResolution => {
  if (input.hasOpenDialog) {
    if (input.key === "Escape" || input.key === "?") {
      return { nextPendingG: false, command: { type: "toggle_help" } };
    }
    return { nextPendingG: false, command: undefined };
  }

  if (input.isEditable) {
    return {
      nextPendingG: false,
      command: input.key === "Escape" ? { type: "escape" } : undefined,
    };
  }

  if (input.metaKey) {
    return { nextPendingG: false, command: undefined };
  }

  // Standard Vim Ctrl-d / Ctrl-u half-page jumps.
  if (input.ctrlKey && !input.altKey) {
    if (input.key === "d" || input.key === "D") {
      return { nextPendingG: false, command: { type: "half_page_down" } };
    }
    if (input.key === "u" || input.key === "U") {
      return { nextPendingG: false, command: { type: "half_page_up" } };
    }
    return { nextPendingG: false, command: undefined };
  }

  // Allow AltGr-produced punctuation (e.g. [ and ] on German/EU keyboards) while ignoring plain Alt shortcuts.
  const isAltGr = input.altGraph === true || (input.ctrlKey && input.altKey);
  if (input.altKey && !isAltGr) {
    return { nextPendingG: false, command: undefined };
  }

  if (input.pendingG) {
    switch (input.key) {
      case "g":
        return { nextPendingG: false, command: { type: "first" } };
      case "u":
        return { nextPendingG: false, command: { type: "goto_tab", tab: "urgent" } };
      case "a":
        return { nextPendingG: false, command: { type: "goto_tab", tab: "action" } };
      case "r":
        return { nextPendingG: false, command: { type: "goto_tab", tab: "review" } };
      case "d":
        return { nextPendingG: false, command: { type: "goto_tab", tab: "done" } };
      case "i":
        return { nextPendingG: false, command: { type: "goto_tab", tab: "all" } };
      default:
        return { nextPendingG: false, command: undefined };
    }
  }

  switch (input.key) {
    case "g":
      return { nextPendingG: true, command: undefined };
    case "G":
      return { nextPendingG: false, command: { type: "last" } };
    case "j":
    case "ArrowDown":
      return { nextPendingG: false, command: { type: "next" } };
    case "k":
    case "ArrowUp":
      return { nextPendingG: false, command: { type: "prev" } };
    case "]":
    case "L":
    case "PageDown":
      return { nextPendingG: false, command: { type: "next_page" } };
    case "[":
    case "H":
    case "PageUp":
      return { nextPendingG: false, command: { type: "prev_page" } };
    case "e":
      return { nextPendingG: false, command: { type: "toggle_done" } };
    case "u":
      return { nextPendingG: false, command: { type: "undo_last" } };
    case "t":
      return { nextPendingG: false, command: { type: "toggle_view_mode" } };
    case "/":
      return { nextPendingG: false, command: { type: "focus_search" } };
    case "1":
      return { nextPendingG: false, command: { type: "set_window", window: "7d" } };
    case "2":
      return { nextPendingG: false, command: { type: "set_window", window: "30d" } };
    case "3":
      return { nextPendingG: false, command: { type: "set_window", window: "all" } };
    case "?":
      return { nextPendingG: false, command: { type: "toggle_help" } };
    case "Escape":
      return { nextPendingG: false, command: { type: "escape" } };
    default:
      return { nextPendingG: false, command: undefined };
  }
};

export const applyOptimisticDismiss = (
  items: ReadonlyArray<MessageSummary>,
  activeCategory: string,
  messageId: number,
  dismissed: boolean,
  nowMs: number,
): OptimisticDismissResult => {
  const shouldRemove = (ACTIVE_TRIAGE_SET.has(activeCategory) && dismissed) ||
    (activeCategory === "done" && !dismissed);
  const idx = items.findIndex((m) => m.id === messageId);
  if (idx === -1) {
    return { items, nextSelectedId: items[0]?.id, removedFromList: false };
  }

  if (shouldRemove) {
    const remaining = items.filter((m) => m.id !== messageId);
    const nextItem = remaining[Math.min(idx, remaining.length - 1)];
    return {
      items: remaining,
      nextSelectedId: nextItem?.id,
      removedFromList: true,
    };
  }

  const updated = items.map((m) =>
    m.id === messageId ? { ...m, dismissedAt: dismissed ? nowMs : undefined } : m
  );
  return { items: updated, nextSelectedId: messageId, removedFromList: false };
};

// ============================================================================
// 2. React 19 + Ark UI Views
// ============================================================================

const TW_PILL =
  "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border border-neutral-300 dark:border-neutral-700";
const TW_PILL_ON =
  "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border border-amber-600 dark:border-amber-400 bg-amber-500/20 font-semibold";
const TW_PILL_URGENT =
  "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border border-red-600 dark:border-red-400 bg-red-500/15 text-red-700 dark:text-red-300 font-semibold";
const TW_PILL_DONE =
  "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border border-emerald-600/60 dark:border-emerald-400/50 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
const TW_BTN =
  "inline-flex items-center justify-center gap-1.5 min-h-10 lg:min-h-8 px-3 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 text-sm cursor-pointer no-underline hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed";
const TW_BTN_PRIMARY =
  "inline-flex items-center justify-center gap-1.5 min-h-10 lg:min-h-8 px-3 py-1.5 rounded-md border border-amber-600 dark:border-amber-400 bg-amber-500/15 font-semibold text-sm cursor-pointer hover:bg-amber-500/25 disabled:opacity-40 disabled:cursor-not-allowed";
const TW_TAB_TRIGGER =
  "inline-flex items-center gap-1.5 min-h-10 lg:min-h-8 px-3 py-1 rounded-full text-xs whitespace-nowrap cursor-pointer border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 data-[selected]:border-amber-600 dark:data-[selected]:border-amber-400 data-[selected]:bg-amber-500/20 data-[selected]:font-semibold";
const TW_CARD =
  "rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-4 grid gap-3 content-start";

const WINDOW_OPTIONS: ReadonlyArray<{ readonly value: RecencyWindow; readonly label: string }> = [
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "all", label: "All" },
];

const HALF_PAGE_STEP = 10;

const SHORTCUT_ITEMS: ReadonlyArray<readonly [string, string]> = [
  ["j / k or ↓ / ↑", "Next / previous message"],
  ["Ctrl-d / Ctrl-u", "Jump half-page down / up (10 messages)"],
  ["gg / G", "First / last message on page"],
  ["L / H or ] / [", "Next / previous page (also PageDown / PageUp)"],
  ["e", "Mark selected message Done / Undo"],
  ["u", "Undo last Done action"],
  ["t", "Toggle HTML / Plain text in reader"],
  ["/", "Focus search"],
  ["gu / ga / gr / gd / gi", "Jump to Urgent / Action / Review / Done / All"],
  ["1 / 2 / 3", "Recency window: 7d / 30d / All"],
  ["?", "Toggle this shortcut guide"],
  ["Esc", "Blur search, close help, or go back on mobile"],
];

const toaster = createToaster({
  placement: "bottom-end",
  overlap: true,
  gap: 8,
  duration: 6000,
});

interface LastUndoAction {
  readonly id: number;
  readonly previousDismissed: boolean;
  readonly subject: string;
}

const isEditableElement = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
};

const TriagePills = ({ msg }: { readonly msg: MessageSummary }): JSX.Element => (
  <>
    {msg.urgency === "high" ? <span className={TW_PILL_URGENT}>urgent</span> : null}
    {msg.urgency === "low" ? <span className={TW_PILL_ON}>soon</span> : null}
    {msg.needsAction ? <span className={TW_PILL_ON}>action</span> : null}
    {msg.needsReview ? <span className={TW_PILL}>review</span> : null}
    {msg.dismissedAt !== undefined ? <span className={TW_PILL_DONE}>done</span> : null}
    {msg.category ? <span className={TW_PILL}>{formatCategoryLabel(msg.category)}</span> : null}
  </>
);

const ClassificationBreakdown = ({ rawJson }: { readonly rawJson: string | undefined }): JSX.Element | null => {
  const parsed = useMemo(() => parseClassification(rawJson), [rawJson]);
  if (parsed === undefined) return null;

  return (
    <Collapsible.Root className="pt-3 border-t border-neutral-200 dark:border-neutral-800">
      <Collapsible.Trigger className="inline-flex items-center gap-1.5 text-xs opacity-70 hover:opacity-100 cursor-pointer">
        <span>Classification ({parsed.model})</span>
        <Collapsible.Indicator className="font-mono text-[10px] opacity-60 transition-transform data-[state=open]:rotate-180">
          ▾
        </Collapsible.Indicator>
      </Collapsible.Trigger>
      <Collapsible.Content className="mt-2">
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 m-0">
          {parsed.rows.map((row) => (
            <div key={row.question} className="contents">
              <dt className="font-mono text-xs opacity-65">{row.question}</dt>
              <dd className="m-0 font-mono text-xs">
                <strong>{row.choice}</strong>
                {row.probsText ? <span className="opacity-65"> ({row.probsText})</span> : null}
              </dd>
            </div>
          ))}
        </dl>
      </Collapsible.Content>
    </Collapsible.Root>
  );
};

const AttachmentBar = ({
  msgId,
  attachments,
}: {
  readonly msgId: number;
  readonly attachments: ReadonlyArray<AttachmentRecord>;
}): JSX.Element | null => {
  if (attachments.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2 pt-3 border-t border-neutral-200 dark:border-neutral-800">
      {attachments.map((att) => (
        <a
          key={att.partIndex}
          href={`/m/${msgId}/attachments/${att.partIndex}`}
          className={`${TW_BTN} text-xs`}
        >
          <span>{att.filename}</span>
          <span className="font-mono opacity-60">
            <Format.Byte value={att.sizeBytes} />
          </span>
        </a>
      ))}
    </div>
  );
};

const MessageReaderPane = ({
  msg,
  loading,
  listEmpty,
  forceText,
  onToggleViewMode,
  onToggleDone,
  onBackMobile,
}: {
  readonly msg: MessageDetail | undefined;
  readonly loading: boolean;
  readonly listEmpty: boolean;
  readonly forceText: boolean;
  readonly onToggleViewMode: () => void;
  readonly onToggleDone: (msg: MessageDetail) => void;
  readonly onBackMobile: () => void;
}): JSX.Element => {
  if (loading && msg === undefined) {
    return (
      <div className={TW_CARD}>
        <p className="text-sm opacity-65 m-0">Loading message…</p>
      </div>
    );
  }
  if (msg === undefined) {
    return (
      <div className={`${TW_CARD} min-h-48 items-center justify-center text-center`}>
        {listEmpty
          ? (
            <div className="grid gap-2 justify-items-center">
              <p className="text-sm font-medium m-0">Clear horizon.</p>
              <p className="text-xs opacity-65 m-0">
                Jump with{" "}
                <kbd className="font-mono px-1.5 py-0.5 rounded border border-neutral-400/50">gu</kbd> Urgent,{" "}
                <kbd className="font-mono px-1.5 py-0.5 rounded border border-neutral-400/50">ga</kbd> Action,{" "}
                <kbd className="font-mono px-1.5 py-0.5 rounded border border-neutral-400/50">gi</kbd> All, or{" "}
                <kbd className="font-mono px-1.5 py-0.5 rounded border border-neutral-400/50">/</kbd> Search.
              </p>
            </div>
          )
          : (
            <p className="text-sm opacity-65 m-0">
              Select a message or press{" "}
              <kbd className="font-mono px-1.5 py-0.5 rounded border border-neutral-400/50 text-xs">j</kbd> /{" "}
              <kbd className="font-mono px-1.5 py-0.5 rounded border border-neutral-400/50 text-xs">k</kbd> to read,{" "}
              <kbd className="font-mono px-1.5 py-0.5 rounded border border-neutral-400/50 text-xs">?</kbd> for shortcuts.
            </p>
          )}
      </div>
    );
  }

  const showHtml = msg.hasHtml && !forceText;
  const isDone = msg.dismissedAt !== undefined;

  return (
    <div className="grid gap-4 content-start">
      <div className="flex flex-wrap justify-between items-center gap-2 sticky top-0 z-10 py-2 bg-white/95 dark:bg-neutral-950/95 backdrop-blur border-b border-neutral-200 dark:border-neutral-800 lg:static lg:py-0 lg:bg-transparent lg:border-0">
        <div className="flex items-center gap-2">
          <button type="button" className={`${TW_BTN} lg:hidden`} onClick={onBackMobile}>
            ← Back
          </button>
          <Toggle.Root
            pressed={isDone}
            onPressedChange={() => onToggleDone(msg)}
            className="inline-flex items-center justify-center gap-1.5 min-h-10 lg:min-h-8 px-3 py-1.5 rounded-md border text-sm cursor-pointer border-amber-600 dark:border-amber-400 bg-amber-500/15 font-semibold hover:bg-amber-500/25 data-[state=on]:border-neutral-300 dark:data-[state=on]:border-neutral-700 data-[state=on]:bg-transparent data-[state=on]:font-normal data-[state=on]:hover:bg-neutral-100 dark:data-[state=on]:hover:bg-neutral-800"
          >
            <Toggle.Indicator fallback={<span>Done</span>}>
              <span>Undo done</span>
            </Toggle.Indicator>
            <kbd className="hidden lg:inline font-mono text-[11px] opacity-65">e</kbd>
          </Toggle.Root>
          {msg.hasHtml
            ? (
              <Toggle.Root
                pressed={forceText}
                onPressedChange={() => onToggleViewMode()}
                className={`${TW_BTN} data-[state=on]:border-amber-600 dark:data-[state=on]:border-amber-400 data-[state=on]:bg-amber-500/15`}
              >
                <Toggle.Indicator fallback={<span>Plain text</span>}>
                  <span>HTML</span>
                </Toggle.Indicator>
                <kbd className="hidden lg:inline font-mono text-[11px] opacity-65">t</kbd>
              </Toggle.Root>
            )
            : null}
        </div>
        <span className="font-mono text-xs opacity-60">
          {loading ? "updating..." : <Format.Byte value={msg.sizeBytes} />}
        </span>
      </div>

      <section className={TW_CARD}>
        <h1 className="text-lg font-semibold tracking-tight m-0 break-words">{msg.subject}</h1>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm m-0">
          <dt className="opacity-60 font-medium">From</dt>
          <dd className="m-0 break-words">{formatSender(msg)}</dd>
          {msg.toText
            ? (
              <>
                <dt className="opacity-60 font-medium">To</dt>
                <dd className="m-0 break-words">{msg.toText}</dd>
              </>
            )
            : null}
          <dt className="opacity-60 font-medium">Date</dt>
          <dd className="m-0 font-mono text-xs self-center">{formatDate(msg.dateMs)}</dd>
          {msg.category || msg.urgency || msg.needsAction || msg.needsReview || isDone
            ? (
              <>
                <dt className="opacity-60 font-medium">Triage</dt>
                <dd className="m-0 flex flex-wrap gap-1.5">
                  <TriagePills msg={msg} />
                </dd>
              </>
            )
            : null}
        </dl>
        <AttachmentBar msgId={msg.id} attachments={msg.attachments} />
        <ClassificationBreakdown rawJson={msg.classificationJson} />
      </section>

      <section className={TW_CARD}>
        {showHtml
          ? (
            <iframe
              key={msg.id}
              sandbox=""
              src={`/m/${msg.id}/html`}
              title="Message HTML body"
              className="w-full min-h-[60vh] border border-neutral-200 dark:border-neutral-800 rounded-lg bg-white"
            />
          )
          : (
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed m-0">
              {msg.bodyText || "(empty message body)"}
            </pre>
          )}
      </section>
    </div>
  );
};

const MailApp = ({ initial }: { readonly initial: MailInitialPayload }): JSX.Element => {
  const [indexReady, setIndexReady] = useState(initial.indexReady);
  const [categories, setCategories] = useState<ReadonlyArray<CategoryCount>>(initial.categories);
  const [list, setList] = useState<ListMessagesResult>(initial.list);
  const [activeCategory, setActiveCategory] = useState(initial.activeCategory);
  const [query, setQuery] = useState(initial.query);
  const [searchDraft, setSearchDraft] = useState(initial.query);
  const [windowVal, setWindowVal] = useState<RecencyWindow>(initial.window);
  const [page, setPage] = useState(initial.list.page);
  const [selectedId, setSelectedId] = useState<number | undefined>(() => {
    if (initial.selectedMessage !== undefined) return initial.selectedMessage.id;
    if (typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches) {
      return initial.list.items[0]?.id;
    }
    return undefined;
  });
  const [selectedDetail, setSelectedDetail] = useState<MessageDetail | undefined>(
    initial.selectedMessage,
  );
  const [listLoading, setListLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [forceText, setForceText] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [pendingG, setPendingG] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Map<number, HTMLElement>>(new Map());
  const detailCacheRef = useRef<Map<number, MessageDetail>>(
    initial.selectedMessage ? new Map([[initial.selectedMessage.id, initial.selectedMessage]]) : new Map(),
  );
  const lastUndoRef = useRef<LastUndoAction | undefined>(undefined);
  const pendingGTimerRef = useRef<number | undefined>(undefined);
  const listReqSeqRef = useRef(0);
  const detailReqSeqRef = useRef(0);

  const { triage, archive } = useMemo(
    () => splitNavCategories(categories, activeCategory),
    [categories, activeCategory],
  );

  const pulse = useMemo(() => describeInboxPulse(categories), [categories]);

  const emptyState = useMemo(
    () =>
      describeEmptyState({
        activeCategory,
        query,
        window: windowVal,
        categories,
      }),
    [activeCategory, query, windowVal, categories],
  );

  const messageCollection = useMemo(
    () =>
      createListCollection<MessageSummary>({
        items: [...list.items],
        itemToValue: (item) => String(item.id),
        itemToString: (item) => item.subject,
      }),
    [list.items],
  );

  const syncUrl = useCallback(
    (next: {
      readonly cat: string;
      readonly q: string;
      readonly win: RecencyWindow;
      readonly page: number;
      readonly m?: number | undefined;
    }): void => {
      if (typeof window === "undefined") return;
      const href = buildAppUrl(next);
      window.history.replaceState(null, "", href);
    },
    [],
  );

  const fetchDetail = useCallback(async (id: number): Promise<void> => {
    const cached = detailCacheRef.current.get(id);
    if (cached !== undefined) {
      setSelectedDetail(cached);
    }
    const seq = ++detailReqSeqRef.current;
    setDetailLoading(true);
    try {
      const res = await fetch(`/api/messages/${id}`, {
        headers: { accept: "application/json" },
      });
      if (!res.ok) {
        if (res.status === 401 || res.redirected) {
          toaster.error({
            title: "Session expired",
            description: "Reload the page to sign back in via Pocket ID.",
          });
        }
        return;
      }
      const data = (await res.json()) as MessageDetail;
      detailCacheRef.current.set(id, data);
      if (detailReqSeqRef.current === seq) {
        setSelectedDetail(data);
      }
    } catch (err) {
      toaster.error({
        title: "Failed to load message",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (detailReqSeqRef.current === seq) {
        setDetailLoading(false);
      }
    }
  }, []);

  // Load initial desktop auto-selected message detail on mount when not preloaded.
  useEffect(() => {
    if (selectedId !== undefined && selectedDetail?.id !== selectedId) {
      void fetchDetail(selectedId);
    }
  }, [selectedId, selectedDetail?.id, fetchDetail]);

  // Keep selected message row visible when moving with Vim motions.
  useEffect(() => {
    if (selectedId === undefined) return;
    const el = rowRefs.current.get(selectedId);
    if (el) el.scrollIntoView({ block: "nearest" });
  }, [selectedId]);

  const loadList = useCallback(
    async (params: {
      readonly cat: string;
      readonly q: string;
      readonly win: RecencyWindow;
      readonly page: number;
      readonly preserveSelectedId?: number | undefined;
    }): Promise<void> => {
      const seq = ++listReqSeqRef.current;
      setListLoading(true);
      setActiveCategory(params.cat);
      setQuery(params.q);
      setWindowVal(params.win);
      setPage(params.page);

      const sp = new URLSearchParams();
      if (params.q.trim()) sp.set("q", params.q.trim());
      if (params.cat !== "all") sp.set("cat", params.cat);
      if (params.win !== "all") sp.set("win", params.win);
      if (params.page > 1) sp.set("page", String(params.page));

      try {
        const res = await fetch(`/api/messages?${sp.toString()}`, {
          headers: { accept: "application/json" },
        });
        if (!res.ok) {
          toaster.error({
            title: res.status === 401 ? "Session expired" : "Failed to load messages",
            description: res.status === 401
              ? "Reload the page to sign back in."
              : `HTTP ${res.status}`,
          });
          return;
        }
        const data = (await res.json()) as MessagesApiResponse;
        if (listReqSeqRef.current !== seq) return;

        setIndexReady(data.indexReady);
        setCategories(data.categories);
        setList(data.list);

        const isDesktop = typeof window !== "undefined" &&
          window.matchMedia("(min-width: 1024px)").matches;
        const nextId = params.preserveSelectedId !== undefined &&
            data.list.items.some((m) => m.id === params.preserveSelectedId)
          ? params.preserveSelectedId
          : isDesktop
          ? data.list.items[0]?.id
          : undefined;
        setSelectedId(nextId);
        if (nextId === undefined) {
          setSelectedDetail(undefined);
        }
        syncUrl({
          cat: params.cat,
          q: params.q,
          win: params.win,
          page: data.list.page,
          m: nextId,
        });
      } catch (err) {
        toaster.error({
          title: "Network error",
          description: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (listReqSeqRef.current === seq) {
          setListLoading(false);
        }
      }
    },
    [syncUrl],
  );

  const selectMessage = useCallback(
    (id: number | undefined): void => {
      setSelectedId(id);
      setForceText(false);
      if (id === undefined) {
        setSelectedDetail(undefined);
      }
      syncUrl({ cat: activeCategory, q: query, win: windowVal, page, m: id });
    },
    [activeCategory, query, windowVal, page, syncUrl],
  );

  const performDismiss = useCallback(
    async (
      targetId: number,
      targetSubject: string,
      dismissed: boolean,
      showUndoToast: boolean,
    ): Promise<void> => {
      const nowMs = Date.now();
      const prevItems = list.items;
      const prevTotal = list.total;
      const prevSelectedId = selectedId;
      const prevCached = detailCacheRef.current.get(targetId);

      const optimistic = applyOptimisticDismiss(prevItems, activeCategory, targetId, dismissed, nowMs);
      setList((curr) => ({
        ...curr,
        items: optimistic.items,
        total: optimistic.removedFromList ? Math.max(0, curr.total - 1) : curr.total,
      }));
      if (optimistic.removedFromList) {
        const isDesktop = typeof window !== "undefined" &&
          window.matchMedia("(min-width: 1024px)").matches;
        const nextId = isDesktop ? optimistic.nextSelectedId : undefined;
        setSelectedId(nextId);
        if (nextId === undefined) setSelectedDetail(undefined);
        syncUrl({ cat: activeCategory, q: query, win: windowVal, page, m: nextId });
      } else {
        setSelectedDetail((curr) =>
          curr && curr.id === targetId ? { ...curr, dismissedAt: dismissed ? nowMs : undefined } : curr
        );
      }
      if (prevCached) {
        detailCacheRef.current.set(targetId, {
          ...prevCached,
          dismissedAt: dismissed ? nowMs : undefined,
        });
      }

      try {
        const sp = windowVal !== "all" ? `?win=${windowVal}` : "";
        const res = await fetch(`/api/messages/${targetId}/dismiss${sp}`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ dismissed }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const data = (await res.json()) as DismissApiResponse;
        setCategories(data.categories);
        const cachedAfter = detailCacheRef.current.get(targetId);
        if (cachedAfter) {
          detailCacheRef.current.set(targetId, { ...cachedAfter, dismissedAt: data.dismissedAt });
        }
        setSelectedDetail((curr) =>
          curr && curr.id === targetId ? { ...curr, dismissedAt: data.dismissedAt } : curr
        );
        lastUndoRef.current = {
          id: targetId,
          previousDismissed: !dismissed,
          subject: targetSubject,
        };

        if (showUndoToast) {
          toaster.create({
            type: "info",
            title: dismissed ? "Marked Done" : "Restored from Done",
            description: targetSubject.slice(0, 72),
            action: {
              label: "Undo",
              onClick: () => {
                void performDismiss(targetId, targetSubject, !dismissed, false).then(() =>
                  loadList({
                    cat: activeCategory,
                    q: query,
                    win: windowVal,
                    page,
                    preserveSelectedId: targetId,
                  })
                );
              },
            },
          });
        }
      } catch (err) {
        // Revert optimistic update on failure.
        setList((curr) => ({ ...curr, items: prevItems, total: prevTotal }));
        setSelectedId(prevSelectedId);
        if (prevCached) {
          detailCacheRef.current.set(targetId, prevCached);
          setSelectedDetail((curr) => (curr && curr.id === targetId ? prevCached : curr));
        }
        toaster.error({
          title: "Failed to update triage state",
          description: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [list.items, list.total, selectedId, activeCategory, windowVal, query, page, loadList, syncUrl],
  );

  const handleToggleDone = useCallback(
    (msg: Pick<MessageSummary, "id" | "subject" | "dismissedAt">): void => {
      const nextDismissed = msg.dismissedAt === undefined;
      void performDismiss(msg.id, msg.subject, nextDismissed, true);
    },
    [performDismiss],
  );

  // Global Vim keyboard handler.
  useEffect(() => {
    const clearPendingG = (): void => {
      if (pendingGTimerRef.current !== undefined) {
        window.clearTimeout(pendingGTimerRef.current);
        pendingGTimerRef.current = undefined;
      }
      setPendingG(false);
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      const res = resolveVimKey({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        altGraph: typeof e.getModifierState === "function" && e.getModifierState("AltGraph"),
        isEditable: isEditableElement(e.target),
        hasOpenDialog: helpOpen,
        pendingG,
      });

      if (res.nextPendingG) {
        e.preventDefault();
        setPendingG(true);
        if (pendingGTimerRef.current !== undefined) window.clearTimeout(pendingGTimerRef.current);
        pendingGTimerRef.current = window.setTimeout(() => setPendingG(false), 800);
        return;
      }

      if (pendingG) clearPendingG();
      const cmd = res.command;
      if (cmd === undefined) return;
      e.preventDefault();
      e.stopPropagation();

      const items = list.items;
      const curIdx = selectedId !== undefined ? items.findIndex((m) => m.id === selectedId) : -1;

      switch (cmd.type) {
        case "next": {
          if (items.length === 0) break;
          const nextIdx = curIdx === -1 ? 0 : Math.min(items.length - 1, curIdx + 1);
          const nextItem = items[nextIdx];
          if (nextItem) selectMessage(nextItem.id);
          break;
        }
        case "prev": {
          if (items.length === 0) break;
          const prevIdx = curIdx <= 0 ? 0 : curIdx - 1;
          const prevItem = items[prevIdx];
          if (prevItem) selectMessage(prevItem.id);
          break;
        }
        case "half_page_down": {
          if (items.length === 0) break;
          const nextIdx = curIdx === -1
            ? Math.min(items.length - 1, HALF_PAGE_STEP)
            : Math.min(items.length - 1, curIdx + HALF_PAGE_STEP);
          const nextItem = items[nextIdx];
          if (nextItem) selectMessage(nextItem.id);
          break;
        }
        case "half_page_up": {
          if (items.length === 0) break;
          const prevIdx = curIdx <= 0 ? 0 : Math.max(0, curIdx - HALF_PAGE_STEP);
          const prevItem = items[prevIdx];
          if (prevItem) selectMessage(prevItem.id);
          break;
        }
        case "first": {
          const firstItem = items[0];
          if (firstItem) selectMessage(firstItem.id);
          break;
        }
        case "last": {
          const lastItem = items[items.length - 1];
          if (lastItem) selectMessage(lastItem.id);
          break;
        }
        case "next_page": {
          if (page < list.totalPages) {
            void loadList({ cat: activeCategory, q: query, win: windowVal, page: page + 1 });
          }
          break;
        }
        case "prev_page": {
          if (page > 1) {
            void loadList({ cat: activeCategory, q: query, win: windowVal, page: page - 1 });
          }
          break;
        }
        case "toggle_done": {
          const target = selectedDetail ?? (curIdx >= 0 ? items[curIdx] : undefined);
          if (target) handleToggleDone(target);
          break;
        }
        case "undo_last": {
          const last = lastUndoRef.current;
          if (!last) break;
          void performDismiss(last.id, last.subject, last.previousDismissed, false).then(() =>
            loadList({
              cat: activeCategory,
              q: query,
              win: windowVal,
              page,
              preserveSelectedId: last.id,
            })
          );
          break;
        }
        case "toggle_view_mode": {
          if (selectedDetail?.hasHtml) setForceText((v) => !v);
          break;
        }
        case "focus_search": {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
          break;
        }
        case "goto_tab": {
          void loadList({ cat: cmd.tab, q: query, win: windowVal, page: 1 });
          break;
        }
        case "set_window": {
          void loadList({ cat: activeCategory, q: query, win: cmd.window, page: 1 });
          break;
        }
        case "toggle_help": {
          setHelpOpen((v) => !v);
          break;
        }
        case "escape": {
          if (document.activeElement instanceof HTMLElement && isEditableElement(document.activeElement)) {
            document.activeElement.blur();
          } else if (selectedId !== undefined) {
            selectMessage(undefined);
          }
          break;
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (pendingGTimerRef.current !== undefined) {
        window.clearTimeout(pendingGTimerRef.current);
      }
    };
  }, [
    helpOpen,
    pendingG,
    list.items,
    list.totalPages,
    selectedId,
    selectedDetail,
    page,
    activeCategory,
    query,
    windowVal,
    selectMessage,
    loadList,
    handleToggleDone,
    performDismiss,
  ]);

  const onSearchSubmit = (e: FormEvent): void => {
    e.preventDefault();
    searchInputRef.current?.blur();
    void loadList({ cat: activeCategory, q: searchDraft, win: windowVal, page: 1 });
  };

  const mobileShowingDetail = selectedId !== undefined;

  return (
    <>
      <main className="max-w-7xl mx-auto p-3 sm:p-5 grid gap-4">
        <header className="flex flex-wrap justify-between items-center gap-3 pb-3 border-b border-neutral-300 dark:border-neutral-800">
          <div className="flex items-center gap-3">
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault();
                setSearchDraft("");
                void loadList({ cat: "all", q: "", win: "all", page: 1 });
              }}
              className="text-2xl font-semibold tracking-tight no-underline text-inherit"
            >
              mail
            </a>
            {pendingG
              ? (
                <span className="font-mono text-xs px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/50">
                  g…
                </span>
              )
              : listLoading
              ? <span className="font-mono text-xs opacity-60">loading…</span>
              : indexReady
              ? (
                <button
                  type="button"
                  onClick={() =>
                    void loadList({ cat: pulse.targetTab, q: "", win: windowVal, page: 1 })}
                  className={
                    pulse.tone === "urgent"
                      ? `${TW_PILL_URGENT} cursor-pointer`
                      : pulse.tone === "action"
                      ? `${TW_PILL_ON} cursor-pointer`
                      : `${TW_PILL_DONE} cursor-pointer`
                  }
                >
                  {pulse.label}
                </button>
              )
              : null}
          </div>

          <form className="flex flex-1 max-w-md gap-2" onSubmit={onSearchSubmit}>
            <Field.Root className="flex-1 flex">
              <Field.Input
                ref={searchInputRef}
                type="search"
                value={searchDraft}
                onChange={(e) => setSearchDraft(e.target.value)}
                placeholder="Find an invoice, flight, or sender… (/)"
                className="flex-1 min-h-10 lg:min-h-8 px-3 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-sm"
              />
            </Field.Root>
            <button type="submit" className={TW_BTN_PRIMARY}>Search</button>
          </form>

          <div className="font-mono text-xs opacity-75 flex items-center gap-3">
            <Dialog.Root open={helpOpen} onOpenChange={(d) => setHelpOpen(d.open)}>
              <Dialog.Trigger
                className="hidden lg:inline-flex items-center justify-center px-2 py-1 rounded border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer"
                title="Keyboard shortcuts (?)"
              >
                ?
              </Dialog.Trigger>
              <Portal>
                <Dialog.Backdrop className="fixed inset-0 bg-black/50 backdrop-blur-xs z-40" />
                <Dialog.Positioner className="fixed inset-0 flex items-center justify-center p-4 z-50">
                  <Dialog.Content className="w-full max-w-md rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 p-5 shadow-2xl grid gap-3">
                    <div className="flex items-center justify-between">
                      <Dialog.Title className="text-base font-semibold m-0">
                        Keyboard shortcuts
                      </Dialog.Title>
                      <Dialog.CloseTrigger className="text-xs opacity-60 hover:opacity-100 cursor-pointer">
                        ✕
                      </Dialog.CloseTrigger>
                    </div>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs m-0">
                      {SHORTCUT_ITEMS.map(([keys, desc]) => (
                        <div key={keys} className="contents">
                          <dt className="font-mono font-semibold text-amber-700 dark:text-amber-300">
                            {keys}
                          </dt>
                          <dd className="m-0 opacity-80">{desc}</dd>
                        </div>
                      ))}
                    </dl>
                  </Dialog.Content>
                </Dialog.Positioner>
              </Portal>
            </Dialog.Root>
            {initial.userEmail ? <span className="hidden sm:inline">{initial.userEmail}</span> : null}
            {initial.userEmail ? <a href="/logout" className="underline">sign out</a> : null}
          </div>
        </header>

        {!indexReady
          ? (
            <div className={TW_CARD}>
              <p className="text-sm m-0">
                <strong>Mail index not built yet.</strong> Run{" "}
                <code className="font-mono">mise run mail:index</code> or wait for the next hourly sync.
              </p>
            </div>
          )
          : (
            <>
              <section className="grid gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
                    <span className="text-[11px] font-mono uppercase tracking-wider opacity-55">
                      Triage
                    </span>
                    {triage.length > 0
                      ? (
                        <Tabs.Root
                          value={isTriageTab(activeCategory) ? activeCategory : ""}
                          onValueChange={(details) => {
                            if (details.value) {
                              void loadList({
                                cat: details.value,
                                q: query,
                                win: windowVal,
                                page: 1,
                              });
                            }
                          }}
                        >
                          <Tabs.List className="flex gap-1.5">
                            {triage.map((cat) => (
                              <Tabs.Trigger key={cat.name} value={cat.name} className={TW_TAB_TRIGGER}>
                                <span>{formatCategoryLabel(cat.name)}</span>
                                <span className="opacity-60 font-mono">{cat.count}</span>
                              </Tabs.Trigger>
                            ))}
                          </Tabs.List>
                        </Tabs.Root>
                      )
                      : <span className="text-xs opacity-50">No active triage items</span>}
                  </div>

                  <SegmentGroup.Root
                    value={windowVal}
                    onValueChange={(details) => {
                      if (details.value === "7d" || details.value === "30d" || details.value === "all") {
                        void loadList({
                          cat: activeCategory,
                          q: query,
                          win: details.value,
                          page: 1,
                        });
                      }
                    }}
                    className="inline-flex rounded-lg border border-neutral-300 dark:border-neutral-700 p-0.5 bg-neutral-100/70 dark:bg-neutral-900"
                  >
                    {WINDOW_OPTIONS.map((opt) => (
                      <SegmentGroup.Item
                        key={opt.value}
                        value={opt.value}
                        className="px-2.5 py-1 min-h-9 lg:min-h-7 inline-flex items-center text-xs font-mono rounded-md cursor-pointer data-[state=checked]:bg-white dark:data-[state=checked]:bg-neutral-800 data-[state=checked]:font-semibold data-[state=checked]:shadow-xs"
                      >
                        <SegmentGroup.ItemText>{opt.label}</SegmentGroup.ItemText>
                        <SegmentGroup.ItemControl />
                        <SegmentGroup.ItemHiddenInput />
                      </SegmentGroup.Item>
                    ))}
                  </SegmentGroup.Root>
                </div>

                <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
                  <span className="text-[11px] font-mono uppercase tracking-wider opacity-55">
                    Archive
                  </span>
                  <Tabs.Root
                    value={!isTriageTab(activeCategory) ? activeCategory : ""}
                    onValueChange={(details) => {
                      if (details.value) {
                        void loadList({
                          cat: details.value,
                          q: query,
                          win: windowVal,
                          page: 1,
                        });
                      }
                    }}
                  >
                    <Tabs.List className="flex gap-1.5">
                      {archive.map((cat) => (
                        <Tabs.Trigger key={cat.name} value={cat.name} className={TW_TAB_TRIGGER}>
                          <span>{formatCategoryLabel(cat.name)}</span>
                          <span className="opacity-60 font-mono">{cat.count}</span>
                        </Tabs.Trigger>
                      ))}
                    </Tabs.List>
                  </Tabs.Root>
                </div>
              </section>

              <div className="grid gap-4 lg:grid-cols-[minmax(320px,420px)_1fr] lg:items-start">
                <section className={mobileShowingDetail ? "hidden lg:grid gap-3 min-w-0" : "grid gap-3 min-w-0"}>
                  <div className="flex justify-between items-center font-mono text-xs opacity-65">
                    <span>
                      {list.total} message{list.total === 1 ? "" : "s"}
                    </span>
                    <span>
                      page {list.page} / {list.totalPages}
                    </span>
                  </div>

                  {list.items.length === 0
                    ? (
                      <div className={TW_CARD}>
                        <p className="text-sm font-medium m-0">{emptyState.headline}</p>
                        <p className="text-xs opacity-65 m-0">{emptyState.detail}</p>
                        {emptyState.actionLabel && emptyState.actionKind
                          ? (
                            <div>
                              <button
                                type="button"
                                className={TW_BTN}
                                onClick={() => {
                                  switch (emptyState.actionKind) {
                                    case "clear_search":
                                      setSearchDraft("");
                                      void loadList({
                                        cat: activeCategory,
                                        q: "",
                                        win: windowVal,
                                        page: 1,
                                      });
                                      break;
                                    case "all_time":
                                      void loadList({
                                        cat: activeCategory,
                                        q: query,
                                        win: "all",
                                        page: 1,
                                      });
                                      break;
                                    case "goto_action":
                                      void loadList({
                                        cat: "action",
                                        q: query,
                                        win: windowVal,
                                        page: 1,
                                      });
                                      break;
                                    case "goto_all":
                                      void loadList({
                                        cat: "all",
                                        q: query,
                                        win: windowVal,
                                        page: 1,
                                      });
                                      break;
                                  }
                                }}
                              >
                                {emptyState.actionLabel}
                              </button>
                            </div>
                          )
                          : null}
                      </div>
                    )
                    : (
                      <ScrollArea.Root className="relative flex flex-col w-full min-w-0 overflow-hidden rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 lg:max-h-[calc(100vh-15.5rem)]">
                        <ScrollArea.Viewport className="h-full w-full min-w-0 overflow-y-auto overflow-x-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                          <ScrollArea.Content
                            style={{ minWidth: 0, width: "100%" }}
                            className="w-full max-w-full min-w-0! overflow-x-hidden"
                          >
                            <Listbox.Root
                              className="w-full min-w-0"
                              collection={messageCollection}
                              value={selectedId !== undefined ? [String(selectedId)] : []}
                              onValueChange={(details) => {
                                const first = details.value[0];
                                if (first) selectMessage(Number(first));
                              }}
                              deselectable={false}
                            >
                              <Listbox.Content className="w-full min-w-0 divide-y divide-neutral-200/70 dark:divide-neutral-800/80 outline-none">
                                {messageCollection.items.map((msg) => {
                                  const rowTag = describeRowTag(msg, activeCategory);
                                  const dotClass = msg.dismissedAt !== undefined
                                    ? "bg-emerald-500/80"
                                    : msg.urgency === "high"
                                    ? "bg-red-500"
                                    : msg.urgency === "low" || msg.needsAction
                                    ? "bg-amber-400"
                                    : undefined;
                                  return (
                                    <Listbox.Item
                                      key={msg.id}
                                      item={msg}
                                      ref={(el) => {
                                        if (el) rowRefs.current.set(msg.id, el);
                                        else rowRefs.current.delete(msg.id);
                                      }}
                                      className="w-full min-w-0 overflow-hidden text-left block pl-3 pr-4 py-2.5 cursor-pointer border-l-2 border-l-transparent transition-colors hover:bg-neutral-200/40 dark:hover:bg-neutral-800/50 data-[selected]:border-l-amber-500 data-[selected]:bg-amber-500/10"
                                    >
                                      <div className="flex items-center justify-between gap-2 min-w-0">
                                        <span className="flex items-center gap-2 min-w-0 flex-1">
                                          {dotClass
                                            ? (
                                              <span
                                                className={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass}`}
                                                aria-hidden="true"
                                              />
                                            )
                                            : null}
                                          <span className="min-w-0 truncate font-medium text-sm">
                                            {formatShortSender(msg)}
                                          </span>
                                        </span>
                                        <span className="shrink-0 flex items-center gap-1.5 font-mono text-[11px] opacity-55 whitespace-nowrap">
                                          {msg.attachmentCount > 0
                                            ? (
                                              <span title={`${msg.attachmentCount} attachment(s)`}>
                                                📎{msg.attachmentCount > 1 ? msg.attachmentCount : ""}
                                              </span>
                                            )
                                            : null}
                                          <span title={formatDate(msg.dateMs)}>
                                            {formatListDate(msg.dateMs)}
                                          </span>
                                        </span>
                                      </div>
                                      <Listbox.ItemText className="block truncate text-[13px] text-neutral-700 dark:text-neutral-200 mt-0.5">
                                        {msg.subject}
                                      </Listbox.ItemText>
                                      {msg.snippet || rowTag
                                        ? (
                                          <div className="flex items-baseline justify-between gap-2 mt-0.5 min-w-0">
                                            <p className="min-w-0 flex-1 text-xs text-neutral-500 dark:text-neutral-400 truncate m-0">
                                              {msg.snippet}
                                            </p>
                                            {rowTag
                                              ? (
                                                <span className="shrink-0 font-mono text-[10px] uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
                                                  {rowTag}
                                                </span>
                                              )
                                              : null}
                                          </div>
                                        )
                                        : null}
                                    </Listbox.Item>
                                  );
                                })}
                              </Listbox.Content>
                            </Listbox.Root>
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
                    )}

                  {list.totalPages > 1
                    ? (
                      <Pagination.Root
                        count={list.total}
                        pageSize={list.pageSize}
                        page={list.page}
                        siblingCount={1}
                        onPageChange={(details) =>
                          void loadList({
                            cat: activeCategory,
                            q: query,
                            win: windowVal,
                            page: details.page,
                          })}
                        className="flex flex-wrap items-center justify-between gap-2 text-sm"
                      >
                        <Pagination.PrevTrigger className={TW_BTN}>
                          ← Newer
                        </Pagination.PrevTrigger>
                        <div className="hidden sm:flex items-center gap-1">
                          <Pagination.Context>
                            {(pagination) =>
                              pagination.pages.map((p, idx) =>
                                p.type === "page"
                                  ? (
                                    <Pagination.Item
                                      key={p.value}
                                      {...p}
                                      className="min-w-8 min-h-8 px-2 rounded-md border border-neutral-300 dark:border-neutral-700 font-mono text-xs cursor-pointer hover:bg-neutral-100 dark:hover:bg-neutral-800 data-[selected]:border-amber-600 dark:data-[selected]:border-amber-400 data-[selected]:bg-amber-500/20 data-[selected]:font-semibold"
                                    >
                                      {p.value}
                                    </Pagination.Item>
                                  )
                                  : (
                                    <Pagination.Ellipsis
                                      key={`e-${idx}`}
                                      index={idx}
                                      className="px-1 text-xs opacity-55"
                                    >
                                      …
                                    </Pagination.Ellipsis>
                                  )
                              )}
                          </Pagination.Context>
                        </div>
                        <Pagination.NextTrigger className={TW_BTN}>
                          Older →
                        </Pagination.NextTrigger>
                      </Pagination.Root>
                    )
                    : null}
                </section>

                <section className={mobileShowingDetail ? "block min-w-0" : "hidden lg:block min-w-0"}>
                  <MessageReaderPane
                    msg={selectedDetail}
                    loading={detailLoading}
                    listEmpty={list.items.length === 0}
                    forceText={forceText}
                    onToggleViewMode={() => setForceText((v) => !v)}
                    onToggleDone={handleToggleDone}
                    onBackMobile={() => selectMessage(undefined)}
                  />
                </section>
              </div>
            </>
          )}
      </main>

      <Portal>
        <Toaster toaster={toaster}>
          {(toast) => (
            <Toast.Root
              key={toast.id}
              className="w-80 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 p-3.5 shadow-xl grid gap-1.5 data-[type=error]:border-red-600/70 [translate:var(--x)_var(--y)] [scale:var(--scale)] [z-index:var(--z-index)] [height:var(--height)] [opacity:var(--opacity)] transition-all duration-200 will-change-transform"
            >
              <div className="flex items-start justify-between gap-2">
                <Toast.Title className="text-xs font-semibold">{toast.title}</Toast.Title>
                <Toast.CloseTrigger className="text-xs opacity-60 hover:opacity-100 cursor-pointer">
                  ✕
                </Toast.CloseTrigger>
              </div>
              {toast.description
                ? <Toast.Description className="text-xs opacity-75">{toast.description}</Toast.Description>
                : null}
              {toast.action
                ? (
                  <div className="pt-1">
                    <Toast.ActionTrigger className="px-2.5 py-1 rounded border border-amber-600/60 bg-amber-500/15 text-xs font-semibold cursor-pointer hover:bg-amber-500/25">
                      {toast.action.label}
                    </Toast.ActionTrigger>
                  </div>
                )
                : null}
            </Toast.Root>
          )}
        </Toaster>
      </Portal>
    </>
  );
};

if (typeof document !== "undefined") {
  const rootEl = document.getElementById("root");
  const initialEl = document.getElementById("initial-state");
  if (rootEl !== null && initialEl !== null) {
    const initial = JSON.parse(initialEl.textContent || "{}") as MailInitialPayload;
    createRoot(rootEl).render(<MailApp initial={initial} />);
  }
}
