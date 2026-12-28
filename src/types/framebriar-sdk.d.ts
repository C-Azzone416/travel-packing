// Types for the parts of the MIT-licensed @masra91/framebriar browser SDK source (vendored verbatim in vendor/framebriar, see its
// PROVENANCE.json) that this repo uses. The source is plain .mjs without declarations; keep these to its real signatures.

declare module "@masra91/framebriar/protocol" {
  export const LIMITS: Readonly<{
    media: number;
    json: number;
    notes: number;
    queueItems: number;
    queueBytes: number;
  }>;
  export interface NormalizedReport {
    v: 1;
    id: string;
    gameId: string;
    buildSha: string | null;
    scene: string;
    sessionId: string;
    seed: string | null;
    platform: string;
    input: string;
    capturedAt: string;
    notes: string;
    breadcrumbs: { kind: string; atMs: number; code: string; value?: number }[];
    media: { type: string; bytes: number; sha256: string } | null;
    [key: string]: unknown;
  }
  export function normalizeReport(report: unknown): NormalizedReport;
  export function redact(value: unknown, max?: number): string;
  export class Fault extends Error {
    status: number;
  }
}

declare module "@masra91/framebriar/browser/submit-feedback" {
  export class FeedbackSubmitError extends Error {
    constructor(code: string, message: string);
    code: string;
    retryAfterMs?: number;
  }
  export function sendPreparedFeedback(options: {
    report: unknown;
    media: Blob | null;
    endpoint: string;
    getToken: () => Promise<string | undefined>;
    onProgress?: (progress: { phase: string; reportId: string }) => void;
    signal?: AbortSignal;
  }): Promise<{ id: string; status: string; gameId: string }>;
}

declare module "@masra91/framebriar/browser/local-export" {
  import type { NormalizedReport } from "@masra91/framebriar/protocol";
  export interface PreparedFeedback {
    report: NormalizedReport;
    media: Blob | null;
    metadata: Blob;
    filenames: { media: string | null; metadata: string };
  }
  export function prepareLocalFeedback(options: {
    blob: Blob | null;
    captureContext: Record<string, unknown>;
    notes?: string;
  }): Promise<PreparedFeedback>;
}

declare module "@masra91/framebriar/browser/queue" {
  import type { NormalizedReport } from "@masra91/framebriar/protocol";
  /** The SDK's IndexedDB-backed report queue. The database is named `framebriar-v1-<scope>`. */
  export class OfflineQueue {
    constructor(
      scope: string,
      options?: { now?: () => number; indexedDB?: IDBFactory; timeoutMs?: number },
    );
    readonly name: string;
    /** Opens the queue's database, upgrading an older one first. The caller closes it. */
    db(): Promise<IDBDatabase>;
    all(): Promise<{ report: NormalizedReport; blob: Blob | null }[]>;
    clear(): Promise<unknown>;
  }
}

declare module "@masra91/framebriar/browser/storage" {
  /**
   * One IndexedDB transaction. Resolves only once it has committed, with what `body` passed to `done`; rejects when it was aborted (so
   * nothing in it happened) or when that cannot be told (code `storage-uncertain`).
   */
  export function transact<T>(
    db: IDBDatabase,
    stores: string | string[],
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction, done: (value: T) => void, fail: (error: Error) => void) => void,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T>;
}

declare module "@masra91/framebriar/browser/durable-feedback" {
  import type { NormalizedReport } from "@masra91/framebriar/protocol";
  export interface OutboxStatus {
    state: string;
    items: number;
    bytes: number;
    maxItems: number;
    maxBytes: number;
    blocked?: number;
    retention: "until-delivered-or-cleared";
    migration?: unknown;
  }
  export interface DurableFeedback {
    status(): OutboxStatus;
    subscribe(listener: (status: OutboxStatus) => void): () => void;
    enqueue(options: {
      report: NormalizedReport;
      media: Blob | null;
      signal?: AbortSignal;
      includeDiagnostics?: boolean;
      /** The enrollment's reference when the report was prepared; a different one saves nothing (code `enrollment-changed`). */
      enrollmentRef: string;
    }): Promise<{ id: string; gameId: string; status: "saved-local"; sent: false }>;
    start(): Promise<void>;
    resume(): Promise<void>;
    stop(): void;
    clear(): Promise<OutboxStatus>;
  }
  export function createDurableFeedback(options: {
    gameId: string;
    buildSha?: string | null;
    endpoint: string;
    /** What the outbox needs to know about the current enrollment. Reports are bound to `enrollmentRef`; others are held, never sent. */
    enrollment: {
      enrollmentState(): Promise<{ active: boolean; enrollmentRef: string | null }>;
      getTokenFor(enrollmentRef: string): Promise<string | undefined>;
    };
    onReceipt?: (receipt: { id: string; gameId: string; status: string }) => void;
    onChange?: (status: OutboxStatus) => void;
    /** Where the outbox hears `online` (the window unless given). It then also retries reports parked as `access-required`. */
    events?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
    /** Injected so the outbox lives in one database per account (#260). Without it the SDK names the database from the endpoint. */
    queue?: import("@masra91/framebriar/browser/queue").OfflineQueue;
    /** Injected so reports go through the app's own authenticated route instead of the SDK's HTTPS + Bearer transport (#260). */
    send?: (options: {
      report: NormalizedReport;
      media: Blob | null;
      endpoint: string;
      getToken: () => Promise<string | undefined>;
      signal?: AbortSignal;
    }) => Promise<{ id: string; status: string; gameId: string }>;
  }): DurableFeedback;
}

declare module "html-to-image" {
  export function toBlob(
    node: HTMLElement,
    options?: Record<string, unknown>,
  ): Promise<Blob | null>;
  /** The serialised clone as an SVG data URL. The capture uses toBlob; the tests read this to see what was cloned. */
  export function toSvg(node: HTMLElement, options?: Record<string, unknown>): Promise<string>;
}
