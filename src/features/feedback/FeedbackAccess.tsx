"use client";

import { usePathname } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { OutboxStatus } from "@masra91/framebriar/browser/durable-feedback";
import type { PreparedFeedback } from "@masra91/framebriar/browser/local-export";
import {
  accountEnrollment,
  accountScope,
  deleteLegacyDatabases,
  sweepOtherAccounts,
} from "./account-scope";
import {
  feedbackE2eBuild,
  feedbackEndpointOrigin,
  feedbackProductionBuild,
  feedbackRuntimeEnabled,
} from "./availability";
import { feedbackBuildSha } from "./build-sha";
import { closureCount, registerAccountClosureFeedbackCleanup } from "./account-closure-cleanup";
import { captureBlocked, type reportContext } from "./capture-policy";
import { createProxySend, REPORTS_PATH } from "./delivery";
import {
  accountsWithOutbox,
  canGuard,
  clearClosedOutbox,
  dropOutboxDatabase,
  guardedOutbox,
  guardedSend,
  openQueue,
  type DeleteFailure,
  type DeleteOutcome,
  type Outbox,
  type SendReport,
} from "./outbox";
import {
  disconnectEnrollment,
  readEnrollment,
  redeemInvitation,
  type DisconnectFailure,
  type DisconnectOutcome,
  type EnrollmentView,
} from "./enrollment-client";
import { feedbackStatus, type FeedbackStatus } from "./status";

export const FEEDBACK_GAME_ID = "travel-packing";

/** What pressing Connect came to. Each one is something the Settings section can say truthfully; none is retried by the app. */
export type ConnectResult =
  | { kind: "connected" }
  | { kind: "invalid" }
  /** The invitation may be spent. Pasting the same one again finishes the connection without spending it twice. */
  | { kind: "uncertain" }
  | { kind: "offline" }
  | { kind: "rate-limited"; retryAfterSeconds: number | null }
  | { kind: "unavailable" };

/**
 * What Disconnect really came to (#304). The first three are successes; "partial" ended the access but could not erase the saved
 * copy yet; "unavailable", "uncertain" and "pending" changed nothing; "offline" never reached the server; "signed-out" means the session
 * ended before the call, so nothing was changed. Every failure can be repeated (after signing in again, for the last).
 */
export type DisconnectResult = DisconnectOutcome | DisconnectFailure | "offline" | "signed-out";

/** Reports waiting and blocked on this device (#132), and whether this browser can keep them at all. */
export interface OutboxView {
  waiting: number;
  blocked: number;
  state: "checking" | "available" | "storage-unavailable";
}

/** What saving a reviewed report on this device came to (design's #129 section 4.1). */
export type SaveOutcome =
  | { ok: true; id: string }
  | {
      ok: false;
      reason: "full" | "unsupported" | "closed" | "unavailable" | "uncertain" | "cancelled";
    };

export type ReportContext = ReturnType<typeof reportContext>;

export interface FeedbackAccessValue {
  /** False outside the approved stable Preview/local origins (and outside the synthetic e2e build), and once the session has ended. */
  available: boolean;
  /** Null until the first answer from the server. */
  status: FeedbackStatus | null;
  /** The opaque key this account's on-device outbox is named by. Anything holding unsent work is dropped when it changes. */
  scopeKey: string | null;
  outbox: OutboxView;
  /** Unsent reports were to be deleted and that is not confirmed. This page sends nothing until it is. */
  deleteFailure: DeleteFailure | null;
  connect: (invitation: string) => Promise<ConnectResult>;
  disconnect: () => Promise<DisconnectResult>;
  /** Asks the server again what this account holds (the newest answer wins). Account closure uses it after a refused attempt (#261). */
  refresh: () => Promise<void>;
  /** Turns the reviewed notes, screenshot and context into the report to save. Call once per Send; retry a save with the same result. */
  prepareReport: (input: {
    notes: string;
    screenshot: Blob | null;
    context: ReportContext;
  }) => Promise<PreparedFeedback>;
  /** Commits a prepared report to the on-device outbox. Resolves only after the commit; delivery happens later. */
  saveReport: (prepared: PreparedFeedback, signal?: AbortSignal) => Promise<SaveOutcome>;
  /** Called with the id of each report the service has confirmed (Received). Returns the unsubscribe. */
  subscribeReceipts: (listener: (id: string) => void) => () => void;
  /**
   * Opens the report sheet, the same one the header Feedback button opens (#273): the Settings card's "Send feedback" action calls this.
   * Does nothing when no sheet is mounted. The sheet itself decides whether anything may be captured.
   */
  openReport: () => void;
  /** The report host's sheet registers itself here for `openReport`. Returns the unregister. */
  registerReportOpener: (open: () => void) => () => void;
  /**
   * Deletes this account's unsent reports from this device and says what is true afterwards: only "deleted" means they are gone. After
   * anything else delivery stays off and `deleteFailure` is set until a repeat succeeds. Sign-out does its own; this is Settings'.
   */
  clearUnsent: () => Promise<DeleteOutcome>;
  /**
   * Sign-out: stops delivery and deletes this account's unsent notes and screenshots from this device. The server enrollment stays.
   * Resolves with `resume`, for a sign-out that then fails: it opens the outbox again only if the server names the same account.
   */
  clearLocal: () => Promise<void | (() => void)>;
  /**
   * "Send now" for the sign-out warning (#325): wakes the SDK's own delivery (it still honours each report's saved retry time, so
   * nothing is re-implemented here) and resolves with how many reports are still on this device (`unsentCount`) and whether any send was attempted. Capped at 15 s;
   * a failure, a missing outbox or the cap all resolve with the count still left, never reject.
   */
  flushNow: () => Promise<FlushResult>;
}

/**
 * What "Send now" came to: how many reports are still on this device, and whether any delivery was actually ATTEMPTED. A report still
 * inside its saved retry delay is skipped by the SDK, so `attempted: false` with an unchanged count means "nothing was tried".
 */
export interface FlushResult {
  remaining: number;
  attempted: boolean;
}

/** The unsent total every warning and count uses. `waiting` is every row on the device and `blocked` is a SUBSET of it, so never add them. */
export const unsentCount = (outbox: OutboxView) => outbox.waiting;
/** How long "Send now" waits for delivery before it counts as a partial failure. */
export const FLUSH_LIMIT_MS = 15_000;

const NO_OUTBOX: OutboxView = { waiting: 0, blocked: 0, state: "checking" };

const NOT_READY: FeedbackAccessValue = {
  available: false,
  status: null,
  scopeKey: null,
  outbox: NO_OUTBOX,
  deleteFailure: null,
  connect: async () => ({ kind: "unavailable" }),
  disconnect: async () => "unavailable",
  refresh: async () => undefined,
  prepareReport: async () => {
    throw new Error("Feedback is not ready");
  },
  saveReport: async () => ({ ok: false, reason: "unavailable" }),
  subscribeReceipts: () => () => undefined,
  openReport: () => undefined,
  registerReportOpener: () => () => undefined,
  clearUnsent: async () => "unknown",
  clearLocal: async () => undefined,
  flushNow: async () => ({ remaining: 0, attempted: false }),
};

const FeedbackAccessContext = createContext<FeedbackAccessValue>(NOT_READY);
const subscribeToFixedOrigin = () => () => undefined;
const serverFeedbackEnabled = () => feedbackE2eBuild;

export function useFeedbackAccess(): FeedbackAccessValue {
  return useContext(FeedbackAccessContext);
}

/** For the Sign out button: clear this account's unsent feedback from the device first. A no-op where feedback is not built in. */
export function useFeedbackSignOut(): FeedbackAccessValue["clearLocal"] {
  return useContext(FeedbackAccessContext).clearLocal;
}

/**
 * The phone tab bar's Feedback item (#293). `enabled` is the one "feedback is on for this person" boolean (the production invite gate,
 * later, changes how `available` is worked out and nothing in the nav); `disabled` keeps the item in place but inert while nothing can
 * be sent or the screen may not be captured. Hosted builds alias this file to feedback.disabled.tsx, whose version is always off.
 */
export function useFeedbackTab(): { enabled: boolean; disabled: boolean; open: () => void } {
  const { available, status, openReport } = useContext(FeedbackAccessContext);
  const pathname = usePathname();
  return {
    enabled: available,
    disabled: !status?.canCapture || captureBlocked(pathname),
    open: openReport,
  };
}

const loadLocalExport = () => import("@masra91/framebriar/browser/local-export");

/** The SDK's own storage errors, as the four things the sheet can say. Unknown errors count as unavailable (nothing is claimed saved). */
export function saveFailure(error: unknown): Extract<SaveOutcome, { ok: false }> {
  const named = error as { code?: string; name?: string } | null;
  if (named?.name === "AbortError") return { ok: false, reason: "cancelled" };
  if (named?.code === "storage-full") return { ok: false, reason: "full" };
  if (named?.code === "storage-uncertain" || named?.code === "storage-timeout")
    return { ok: false, reason: "uncertain" };
  return { ok: false, reason: "unavailable" };
}

export function outboxView(status: OutboxStatus): OutboxView {
  return {
    waiting: status.items,
    blocked: status.blocked ?? 0,
    state: status.state === "storage-unavailable" ? "storage-unavailable" : "available",
  };
}

/**
 * What the outbox needs from the provider: the account's key, the app's own transport, where to report a confirmed receipt, and where
 * to hear that sending may go on. That last one is the provider's own signal and not the window's `online`: when a connection comes
 * back, who is signed in has to be known before anything is sent.
 */
export interface OutboxArguments {
  outboxKey: string;
  send: SendReport;
  onReceipt: (receipt: { id: string }) => void;
  events?: EventTarget;
}

/**
 * The durable on-device report outbox (#132), one database per account (#260). The SDK's queue is built here with a database named
 * from the account's opaque key, and the SDK's HTTPS + Bearer transport is replaced by the app's own authenticated route, so no
 * credential exists in the browser. Null where this browser has no IndexedDB or cannot keep its tabs apart (outbox.ts), so a report
 * can never be claimed saved when it was not, or sent after it was deleted.
 * The SDK is loaded here and nowhere on the server.
 */
export type CreateOutbox = (options: OutboxArguments) => Promise<Outbox | null>;

export const loadOutbox: CreateOutbox = async ({ outboxKey, send, onReceipt, events }) => {
  if (typeof indexedDB === "undefined" || !canGuard()) return null;
  const [{ createDurableFeedback }, queue] = await Promise.all([
    import("@masra91/framebriar/browser/durable-feedback"),
    openQueue(outboxKey),
  ]);
  const box = createDurableFeedback({
    gameId: FEEDBACK_GAME_ID,
    buildSha: feedbackBuildSha(process.env.NEXT_PUBLIC_BUILD_SHA),
    // Only validated by the SDK (HTTPS, no credentials); `send` below never uses it and no token exists to give.
    endpoint: `${feedbackEndpointOrigin(feedbackProductionBuild)}${REPORTS_PATH}`,
    // The SDK reads the account's enrollment through this narrow pair; the app has no browser credential, so there is never a token.
    // The reference is the account's own database scope: reports saved before the SDK bound them (no reference stored) belong to
    // that same account database, so they bind to it and nothing is moved, rebound across accounts or removed.
    enrollment: accountEnrollment(outboxKey),
    queue,
    send: guardedSend(queue, outboxKey, send),
    onReceipt,
    ...(events ? { events } : {}),
  });
  return guardedOutbox(box, queue, outboxKey);
};

/** Tabs of one browser tell each other when an account ends, so none keeps showing or sending its work. */
export interface AccountChannel {
  postMessage(message: string): void;
  close(): void;
  onmessage: ((event: MessageEvent) => unknown) | null;
}
const CHANNEL_NAME = "travel-packing-feedback-account";
const createBroadcastChannel = (): AccountChannel | null =>
  typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL_NAME);

/** How long sign-out waits for the clear before it carries on (sign-out must never hang on a stuck database). */
export const SIGN_OUT_CLEAR_LIMIT_MS = 2500;
/**
 * How long a tab that was told "the account is ending" stays quiet about that account. The message comes before the session really
 * ends, so an answer that still names the same account proves nothing yet.
 */
export const ACCOUNT_ENDING_MS = 10_000;
/** How soon to ask again who is signed in, when the last answer did not say. Nothing is sent until one does. */
export const LOOK_AGAIN_MS = 30_000;
/** Each try that says nothing doubles the wait, up to this. */
export const LOOK_AGAIN_MAX_MS = 600_000;
/** How long "too many for now" shows when the server did not say. */
const RATE_LIMIT_NOTE_MS = 60_000;

/** The outbox on this page, with everything that decides whether it may send. */
interface MountedOutbox {
  key: string;
  box: Outbox | null;
  events: EventTarget;
  /** The page was hidden away (`pagehide`), so nothing may restart delivery until `pageshow`. */
  hidden: boolean;
  /** Stopped because it was not certain who is signed in. */
  parked: boolean;
  /** Reports in it are to be deleted, by this tab or another, and are not known to be gone. */
  blocked: boolean;
  deleting?: Promise<DeleteOutcome>;
}

interface FeedbackAccessProviderProps {
  children: ReactNode;
  /** The browser's `fetch` unless a test injects one. */
  fetchImpl?: typeof fetch;
  createOutbox?: CreateOutbox;
  /** Fetches the code that prepares a report, ahead of Send. Injectable so a test can see that it happens. */
  preload?: () => Promise<unknown>;
  /** The browser's IndexedDB unless a test injects one. */
  indexedDBImpl?: IDBFactory;
  createChannel?: () => AccountChannel | null;
  /** Explicit only for unit tests. The app always uses the compile-time build gate plus the exact runtime origin. */
  enabled?: boolean;
}

export function FeedbackAccessProvider({ enabled, ...props }: FeedbackAccessProviderProps) {
  // useSyncExternalStore gives local development a disabled server snapshot for hydration, then reads the browser's exact
  // origin. The origin cannot change during a document's lifetime, so there is nothing to subscribe to.
  const runtimeEnabled = useSyncExternalStore(
    subscribeToFixedOrigin,
    feedbackRuntimeEnabled,
    serverFeedbackEnabled,
  );
  if (!(enabled ?? runtimeEnabled)) return props.children;
  return <EnabledFeedbackAccessProvider {...props} />;
}

function EnabledFeedbackAccessProvider({
  children,
  fetchImpl,
  createOutbox = loadOutbox,
  preload = loadLocalExport,
  indexedDBImpl,
  createChannel = createBroadcastChannel,
}: Omit<FeedbackAccessProviderProps, "enabled">) {
  const [view, setView] = useState<EnrollmentView | null>(null);
  const [online, setOnline] = useState(true);
  const [signedOut, setSignedOut] = useState(false);
  const [rateLimited, setRateLimited] = useState(false);
  const [outboxState, setOutboxState] = useState<{ key: string; view: OutboxView } | null>(null);
  const [failedDelete, setFailedDelete] = useState<{ key: string; is: DeleteFailure } | null>(null);

  const fetchRef = useRef<typeof fetch | null>(null);
  const idbRef = useRef<IDBFactory | undefined>(undefined);
  /**
   * The server's newest answer about who is signed in, or null from the moment that became uncertain. Delivery needs it to name the
   * outbox's own account. What the page SHOWS (`view`) is kept meanwhile; only this decides about sending.
   */
  const confirmed = useRef<EnrollmentView | null>(null);
  /** The account the server last named here. Its outbox may still be opening, or be waiting for an answer that names it again. */
  const knownKey = useRef<string | null>(null);
  /** The account another tab said is ending (null: not known yet here), and until when an answer that still names it is not believed. */
  const ending = useRef<{ key: string | null; until: number } | null>(null);
  /** This page has signed out or closed the account: it opens no outbox any more. */
  const left = useRef(false);
  /** Sign-outs started here, so only the latest one may be undone. */
  const departures = useRef(0);
  /** The account the last sign-out here was for, should it be tried again while nothing is open. */
  const departed = useRef<string | null>(null);
  /** The account whose delete could not even be stored at a sign-out that failed: its reopened outbox sends nothing. */
  const held = useRef<string | null>(null);
  /** Counts the outbox reopenings after a failed sign-out. */
  const [reopened, setReopened] = useState(0);
  const boxRef = useRef<MountedOutbox | null>(null);
  const receipts = useRef(new Set<(id: string) => void>());
  const channelRef = useRef<AccountChannel | null>(null);
  const sequence = useRef(0);
  /** Looks in a row that did not say who is signed in. */
  const misses = useRef(0);
  const sendCalls = useRef(0);
  const sendsRunning = useRef(0);
  /** The latest unsent total, for `flushNow` when no outbox is mounted. */
  const unsentRef = useRef(0);
  const failedDeleteRef = useRef<DeleteFailure | null>(null);
  const limitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lookTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    fetchRef.current = fetchImpl ?? ((...args) => fetch(...args));
    idbRef.current = indexedDBImpl ?? (typeof indexedDB === "undefined" ? undefined : indexedDB);
  });

  /** The one rule for sending: the page is showing, the server named this account last, and no delete of it is unfinished. */
  const maySend = useCallback(
    (entry: MountedOutbox) =>
      boxRef.current === entry &&
      !entry.hidden &&
      !entry.blocked &&
      confirmed.current?.outboxKey === entry.key,
    [],
  );

  /** Starts (or wakes) delivery if the rule allows it. Every start of an outbox goes through here or asks `maySend` itself. */
  const deliver = useCallback(() => {
    const entry = boxRef.current;
    if (!entry?.box || !maySend(entry)) return;
    const wasParked = entry.parked;
    entry.parked = false;
    void entry.box.start().catch(() => undefined);
    // Reports refused only for want of access may be tried now; the SDK limits how often this counts.
    if (wasParked && confirmed.current?.status === "connected")
      entry.events.dispatchEvent(new Event("online"));
  }, [maySend]);

  /** Who is signed in is no longer certain: stop at once, including a report being sent right now. The reports stay. */
  const park = useCallback(() => {
    confirmed.current = null;
    const entry = boxRef.current;
    if (!entry || entry.parked) return;
    entry.parked = true;
    try {
      entry.box?.stop();
    } catch {
      /* `confirmed` alone already refuses every send */
    }
  }, []);

  /** There is no signed-in account here any more: stop, and drop any answer still on its way. */
  const forget = useCallback(() => {
    park();
    sequence.current++;
    clearTimeout(lookTimer.current);
    knownKey.current = null;
  }, [park]);

  /** Asks the server what this account's enrollment is. The newest answer wins; an older one that arrives late is dropped. */
  const refresh = useCallback(
    async function look(): Promise<void> {
      const mine = ++sequence.current;
      clearTimeout(lookTimer.current);
      const lookAgain = (ms: number) => {
        clearTimeout(lookTimer.current);
        lookTimer.current = setTimeout(() => void look(), ms);
      };
      /** The answer did not say who is signed in. */
      const unresolved = (atLeast = 0) =>
        lookAgain(
          Math.min(Math.max(atLeast, LOOK_AGAIN_MS * 2 ** misses.current++), LOOK_AGAIN_MAX_MS),
        );
      const result = await readEnrollment(fetchRef.current ?? undefined);
      if (mine !== sequence.current) return;
      if (result.kind === "ok" && result.view.outboxKey !== null) {
        misses.current = 0;
        knownKey.current = result.view.outboxKey;
        const wait =
          ending.current && [null, result.view.outboxKey].includes(ending.current.key)
            ? ending.current.until - Date.now()
            : 0;
        if (wait > 0) lookAgain(wait);
        else {
          ending.current = null;
          confirmed.current = result.view;
          deliver();
        }
        setSignedOut(false);
        setOnline(true);
        setView(result.view);
      } else if (result.kind === "signed-out") {
        forget();
        setSignedOut(true);
      } else if (result.kind === "offline") {
        if (!confirmed.current) unresolved();
        setOnline(false);
      } else {
        // The server answered with something unusable, or could not name the account (its database is down): say so, keep the account's
        // outbox open but stopped, and ask again.
        park();
        unresolved(result.kind === "error" ? (result.retryAfterSeconds ?? 0) * 1000 : 0);
        setOnline(true);
        setView((previous) => ({
          status: "unavailable",
          expiresAt: null,
          redemption: "none",
          hasRecord: previous?.hasRecord ?? false,
          outboxKey: previous?.outboxKey ?? null,
        }));
      }
    },
    [deliver, forget, park],
  );

  /** Something may have changed who is signed in: stop first, then ask. */
  const recheck = useCallback(() => {
    park();
    void refresh();
  }, [park, refresh]);

  const noteRateLimit = useCallback((seconds: number | null) => {
    setRateLimited(true);
    clearTimeout(limitTimer.current);
    const wait = seconds === null ? RATE_LIMIT_NOTE_MS : Math.min(seconds * 1000, 600_000);
    limitTimer.current = setTimeout(() => setRateLimited(false), wait);
  }, []);

  // Look at the account when the page loads and each time it could have changed: it came back from the cache or the background
  // (another tab may have signed someone else in), or the connection returned. The status route never calls Framebriar.
  // Nothing is sent between the event and the answer.
  useEffect(() => {
    const goOffline = () => setOnline(false);
    const shown = () => {
      if (document.visibilityState !== "hidden") recheck();
    };
    void refresh();
    window.addEventListener("online", recheck);
    window.addEventListener("offline", goOffline);
    window.addEventListener("pageshow", recheck);
    document.addEventListener("visibilitychange", shown);
    const limit = limitTimer;
    const look = lookTimer;
    const newest = sequence;
    return () => {
      window.removeEventListener("online", recheck);
      window.removeEventListener("offline", goOffline);
      window.removeEventListener("pageshow", recheck);
      document.removeEventListener("visibilitychange", shown);
      newest.current++;
      clearTimeout(limit.current);
      clearTimeout(look.current);
    };
  }, [refresh, recheck]);

  // The #137 version kept a refresh credential and an owner-less outbox in this browser. Neither exists any more; delete them once.
  useEffect(() => {
    const factory = idbRef.current;
    if (factory) void deleteLegacyDatabases(factory).catch(() => undefined);
  }, []);

  /** Tells this browser's other tabs. They are quicker for it, not safer: the lock, the mark and the server do not depend on it. */
  const tell = useCallback((message: string) => {
    try {
      channelRef.current?.postMessage(message);
    } catch {
      /* they learn on their next look */
    }
  }, []);

  // What another tab says. "deleting", "failed" and "deleted" name an account's outbox: stop (which lets go of a report being sent, so
  // the delete need not wait for it), or go on. Anything else means the account is ending: stop, then look who is signed in.
  useEffect(() => {
    const channel = createChannel();
    channelRef.current = channel;
    if (channel)
      channel.onmessage = (event) => {
        const [what, key] = String(event.data).split(" ");
        if (what !== "deleting" && what !== "failed" && what !== "deleted") {
          departures.current++;
          ending.current = { key: knownKey.current, until: Date.now() + ACCOUNT_ENDING_MS };
          recheck();
          return;
        }
        const entry = boxRef.current;
        if (!entry || entry.key !== key) return;
        entry.blocked = what !== "deleted";
        setFailedDelete(
          entry.blocked ? { key, is: what === "failed" ? "failed" : "unknown" } : null,
        );
        if (entry.blocked) entry.box?.stop();
        else deliver();
      };
    return () => {
      if (channel) channel.onmessage = null;
      channel?.close();
      channelRef.current = null;
    };
  }, [createChannel, recheck, deliver]);

  /** Runs a delete on the mounted outbox and shows what it came to. A second call joins the first. */
  const deleteUnsent = useCallback(
    (entry: MountedOutbox, how: "clear" | "finishDelete"): Promise<DeleteOutcome> => {
      const { key, box } = entry;
      if (!box) return Promise.resolve("unknown");
      entry.deleting ??= (async () => {
        entry.blocked = true;
        // Told only once the wish is stored, so a tab that hears it can rely on finding it.
        const outcome = await box[how](() => tell(`deleting ${key}`));
        entry.deleting = undefined;
        entry.blocked = outcome !== "deleted";
        if (outcome === "deleted") held.current = null;
        setFailedDelete(outcome === "deleted" ? null : { key, is: outcome });
        if (outcome === "deleted" || outcome === "failed") tell(`${outcome} ${key}`);
        return outcome;
      })();
      return entry.deleting;
    },
    [tell],
  );

  /** The account is ending here: its unsent reports go, then the database they were in. Never rejects. */
  const erase = useCallback(async (key: string, box: Outbox | null) => {
    const factory = idbRef.current;
    let outcome: DeleteOutcome = "failed";
    // Whatever cannot be done now leaves its mark, so it is finished before anything is sent when this account is back.
    if (box) outcome = await box.clear().catch(() => "failed" as const);
    else if (factory) outcome = await clearClosedOutbox(factory, key);
    const gone = factory ? await dropOutboxDatabase(factory, key, outcome) : false;
    // True when the reports are still here and nothing stored says they were to be deleted.
    return outcome === "failed" && !gone;
  }, []);

  // One send per account's outbox, which names that account in every request: it will not even ask the server while the enrollment
  // is not connected or it is uncertain who is signed in, and it hears when the server says that (or the rate limit) is the problem.
  // Every call the SDK makes to it is counted: that is the one honest signal that a delivery was ATTEMPTED (the SDK skips a report
  // that is still inside its saved retry delay, and never calls the transport for it), which `flushNow` reports (#325).
  const sendFor = useCallback(
    (outboxKey: string) => {
      const proxy = createProxySend({
        outboxKey,
        fetchImpl: (...args) => (fetchRef.current ?? fetch)(...args),
        isConnected: () =>
          confirmed.current?.outboxKey === outboxKey && confirmed.current.status === "connected",
        onEnrollmentProblem: () => void refresh(),
        // Refuse everything until the answer, but let the outbox finish noting this refusal: stopping it here would lose the retry
        // time, and the same report would go straight out again.
        onAccountUncertain: () => {
          confirmed.current = null;
          void refresh();
        },
        onRateLimited: noteRateLimit,
      });
      return ((...args: Parameters<typeof proxy>) => {
        sendCalls.current++;
        sendsRunning.current++;
        return proxy(...args).finally(() => sendsRunning.current--);
      }) as typeof proxy;
    },
    [refresh, noteRateLimit],
  );

  const outboxKey = signedOut ? null : (view?.outboxKey ?? null);

  // This account's outbox. Opening it first sweeps away every other account's (an account switch clears the previous account's
  // unsent notes). With no key (signed out, or the server cannot name one) there is no outbox at all, so nothing can be saved or sent.
  useEffect(() => {
    if (!outboxKey) return;
    let cancelled = false;
    const closed = closureCount();
    const gone = () => cancelled || left.current || closureCount() !== closed;
    let unregisterAccountClosureCleanup: () => void = () => undefined;
    let box: Outbox | null = null;
    let unsubscribe: (() => void) | undefined;
    const entry: MountedOutbox = {
      key: outboxKey,
      box: null,
      events: new EventTarget(),
      hidden: false,
      parked: false,
      blocked: held.current === outboxKey,
    };
    const hide = () => {
      entry.hidden = true;
      if (boxRef.current === entry) park();
    };
    // Showing the page also asks who is signed in (above); that answer starts delivery again.
    const show = () => {
      entry.hidden = false;
    };
    void (async () => {
      const factory = idbRef.current;
      if (factory) await sweepOtherAccounts(factory, outboxKey).catch(() => undefined);
      if (gone()) return;
      const created = await createOutbox({
        outboxKey,
        send: sendFor(outboxKey),
        onReceipt: ({ id }) => {
          for (const listener of receipts.current) listener(id);
        },
        events: entry.events,
      }).catch(() => null);
      if (gone()) {
        created?.stop();
        return;
      }
      box = created;
      entry.box = created;
      boxRef.current = entry;
      unregisterAccountClosureCleanup = registerAccountClosureFeedbackCleanup(async () => {
        left.current = true;
        forget();
        boxRef.current = null;
        tell("account-ended");
        created?.stop();
        await erase(outboxKey, created);
        tell("account-ended");
      });
      // Saving must work with no connection at all, so the code that prepares a report is fetched now, not at Send.
      void preload().catch(() => undefined);
      if (created) {
        unsubscribe = created.subscribe((next) =>
          setOutboxState({ key: outboxKey, view: outboxView(next) }),
        );
      } else {
        setOutboxState({ key: outboxKey, view: { ...NO_OUTBOX, state: "storage-unavailable" } });
      }
      window.addEventListener("pagehide", hide);
      window.addEventListener("pageshow", show);
      // A delete that was asked for and never confirmed (on this page before a reload, or at sign-out) is finished first.
      if (await created?.deletePending().catch(() => false))
        await deleteUnsent(entry, "finishDelete");
      deliver();
    })();
    return () => {
      cancelled = true;
      unregisterAccountClosureCleanup();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      unsubscribe?.();
      box?.stop();
      if (boxRef.current === entry) boxRef.current = null;
    };
  }, [
    outboxKey,
    reopened,
    createOutbox,
    preload,
    sendFor,
    deliver,
    park,
    forget,
    tell,
    erase,
    deleteUnsent,
  ]);

  // Whatever is waiting is tried again once the account is connected (the SDK still honours each report's saved retry time).
  const connected = view?.status === "connected";
  useEffect(() => {
    const entry = boxRef.current;
    if (connected && entry?.box && maySend(entry)) void entry.box.resume().catch(() => undefined);
  }, [connected, outboxKey, maySend]);

  const connect = useCallback(
    async (invitation: string): Promise<ConnectResult> => {
      const result = await redeemInvitation(invitation, fetchRef.current ?? undefined);
      switch (result.kind) {
        case "connected":
        case "already-connected":
          await refresh();
          return { kind: "connected" };
        case "rejected":
          return { kind: "invalid" };
        case "uncertain":
          // The answer was lost: the status now says a redemption is pending, so Settings can ask for the same invitation again.
          await refresh();
          return { kind: "uncertain" };
        case "rate-limited":
          return { kind: "rate-limited", retryAfterSeconds: result.retryAfterSeconds };
        case "signed-out":
          forget();
          setSignedOut(true);
          return { kind: "unavailable" };
        case "offline":
          setOnline(false);
          return { kind: "offline" };
        default:
          return { kind: "unavailable" };
      }
    },
    [refresh, forget],
  );

  const disconnect = useCallback(async (): Promise<DisconnectResult> => {
    const result = await disconnectEnrollment(fetchRef.current ?? undefined);
    if (result.kind === "done") {
      await refresh();
      return result.outcome;
    }
    if (result.kind === "offline") {
      setOnline(false);
      return "offline";
    }
    if (result.kind === "signed-out") {
      forget();
      setSignedOut(true);
      return "signed-out";
    }
    return result.reason;
  }, [refresh, forget]);

  const prepareReport = useCallback<FeedbackAccessValue["prepareReport"]>(
    async ({ notes, screenshot, context }) => {
      const { prepareLocalFeedback } = await loadLocalExport();
      return prepareLocalFeedback({ blob: screenshot, captureContext: context, notes });
    },
    [],
  );

  const saveReport = useCallback<FeedbackAccessValue["saveReport"]>(
    async (prepared, signal) => {
      // No Web Locks, no outbox, ever: that is not a matter of freeing up space.
      if (!canGuard()) return { ok: false, reason: "unsupported" };
      // Closed by a sign-out: storage is not the problem, and only a reload opens it again.
      if (left.current) return { ok: false, reason: "closed" };
      const entry = boxRef.current;
      if (!entry?.box) return { ok: false, reason: "unavailable" };
      const { key, box } = entry;
      try {
        // A delete whose wish could not be stored cannot be finished, only asked for again, and that is the person's to do.
        if (failedDeleteRef.current === "failed") return { ok: false, reason: "unavailable" };
        // A new report must not join ones that are still to be deleted: it would wait with them and go with them. Finish that first.
        if (entry.blocked || (await box.deletePending())) {
          const outcome = await deleteUnsent(entry, "finishDelete");
          // The account may have ended or changed while that ran: then this outbox saves nothing more.
          if (outcome !== "deleted" || boxRef.current !== entry)
            return { ok: false, reason: "unavailable" };
          deliver();
        }
        const saved = await box.enqueue({
          report: prepared.report,
          media: prepared.media,
          signal,
          // This app adds no diagnostics to a report, so there is nothing for the SDK to include or leave out.
          includeDiagnostics: false,
          enrollmentRef: accountScope(key),
        });
        return { ok: true, id: saved.id };
      } catch (error) {
        return saveFailure(error);
      }
    },
    [deleteUnsent, deliver],
  );

  const subscribeReceipts = useCallback<FeedbackAccessValue["subscribeReceipts"]>((listener) => {
    receipts.current.add(listener);
    return () => receipts.current.delete(listener);
  }, []);

  const clearUnsent = useCallback(async () => {
    const entry = boxRef.current;
    if (!entry) return "unknown" as const;
    // Trying again finishes the delete that was asked for, and leaves alone anything saved since it was finished elsewhere. Only when
    // the wish itself could not be stored is there nothing to finish, so it is asked again.
    const again = entry.blocked && failedDeleteRef.current !== "failed";
    const outcome = await deleteUnsent(entry, again ? "finishDelete" : "clear");
    // The SDK's clear() also stops delivery. `deliver` restarts it, but only for the mounted account's outbox (sign-out, account
    // closure, an account switch and unmount all drop it) and only when nothing is left to delete.
    deliver();
    return outcome;
  }, [deleteUnsent, deliver]);

  const clearLocal = useCallback(async () => {
    const entry = boxRef.current;
    // The outbox may still be opening, or the page may never have heard who is signed in. Then it is every account's kept here: this
    // browser's one session is ending, and what is left would otherwise go out when that account next signs in.
    const known = entry?.key ?? knownKey.current ?? departed.current;
    departed.current = known;
    left.current = true;
    const departure = ++departures.current;
    const closed = closureCount();
    const overtaken = () => departures.current !== departure || closureCount() !== closed;
    // Nothing in the clear may stop sign-out (#325 S1): none of this throws, and the work below never rejects.
    forget();
    boxRef.current = null;
    tell("account-ended");
    const work = (async () => {
      const factory = idbRef.current;
      const keys = known ? [known] : factory ? await accountsWithOutbox(factory) : [];
      let unstored: string | null = null;
      for (const key of keys) if (await erase(key, entry?.box ?? null)) unstored = key;
      return unstored;
    })();
    await Promise.race([work, new Promise((done) => setTimeout(done, SIGN_OUT_CLEAR_LIMIT_MS))]);
    tell("account-ended");
    const resume = async () => {
      const unstored = await work;
      // Only an answer naming the account that was signing out reopens anything. No answer, or any other, leaves it closed.
      const session = await readEnrollment(fetchRef.current ?? undefined);
      if (session.kind !== "ok" || !known || session.view.outboxKey !== known) return;
      // A later look, sign-out or closure may have overtaken that answer.
      if (overtaken() || (knownKey.current ?? known) !== known) return;
      held.current = unstored;
      setFailedDelete(unstored ? { key: unstored, is: "failed" } : null);
      left.current = false;
      setReopened((count) => count + 1);
      await refresh();
    };
    return () => void resume().catch(() => undefined);
  }, [forget, tell, erase, refresh]);

  const flushNow = useCallback(async (): Promise<FlushResult> => {
    const entry = boxRef.current;
    const box = entry?.box;
    if (!box) return { remaining: unsentRef.current, attempted: false };
    // A send already under way (a background retry that this tap joins) is an attempt too.
    const before = sendCalls.current;
    const joined = sendsRunning.current > 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          if (!confirmed.current) await refresh();
          if (maySend(entry)) await box.start();
        })(),
        new Promise((done) => {
          timer = setTimeout(done, FLUSH_LIMIT_MS);
        }),
      ]);
    } catch {
      /* a failed send is a partial failure: the count below says what is left */
    } finally {
      clearTimeout(timer);
    }
    return {
      remaining: unsentCount(outboxView(box.status())),
      attempted: joined || sendCalls.current > before,
    };
  }, [refresh, maySend]);

  const reportOpener = useRef<(() => void) | null>(null);
  const openReport = useCallback(() => reportOpener.current?.(), []);
  const registerReportOpener = useCallback((open: () => void) => {
    reportOpener.current = open;
    return () => {
      if (reportOpener.current === open) reportOpener.current = null;
    };
  }, []);

  const status = useMemo(
    () => (view && !signedOut ? feedbackStatus(view, { online, rateLimited }) : null),
    [view, signedOut, online, rateLimited],
  );
  const outbox = outboxState && outboxState.key === outboxKey ? outboxState.view : NO_OUTBOX;
  const deleteFailure = failedDelete && failedDelete.key === outboxKey ? failedDelete.is : null;
  useEffect(() => {
    failedDeleteRef.current = deleteFailure;
    unsentRef.current = unsentCount(outbox);
  });

  const value = useMemo<FeedbackAccessValue>(
    () => ({
      available: !signedOut,
      status,
      scopeKey: outboxKey,
      outbox,
      deleteFailure,
      connect,
      disconnect,
      refresh,
      prepareReport,
      saveReport,
      subscribeReceipts,
      openReport,
      registerReportOpener,
      clearUnsent,
      clearLocal,
      flushNow,
    }),
    [
      refresh,
      signedOut,
      status,
      outboxKey,
      outbox,
      deleteFailure,
      connect,
      disconnect,
      prepareReport,
      saveReport,
      subscribeReceipts,
      openReport,
      registerReportOpener,
      clearUnsent,
      clearLocal,
      flushNow,
    ],
  );
  return <FeedbackAccessContext.Provider value={value}>{children}</FeedbackAccessContext.Provider>;
}
