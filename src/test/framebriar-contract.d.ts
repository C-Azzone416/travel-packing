// TEST-ONLY types for the real-controller contract fixtures (vendor/framebriar-contract-fixtures, see its PROVENANCE.json). Never
// imported by app code; the runtime SDK alias does not expose these modules.

declare module "*/framebriar-contract-fixtures/adapters/browser/feedback-runtime.mjs" {
  export const FEEDBACK_ENDPOINT: string;
}

declare module "*/framebriar-contract-fixtures/adapters/browser/playtest-access.mjs" {
  export interface AccessStatus {
    state: string;
    connected: boolean;
    enrolled: boolean;
    canCapture: boolean;
    notice: "expired" | "access-required" | "connection-uncertain" | "migration-required" | null;
    expiresAt: string | null;
  }
  export interface EnrollmentStore {
    read(): Promise<{
      revision: number;
      session: { refreshToken: string; expiresAt: string } | null;
      notice?: { state: string; expiresAt: string | null; enrolled: boolean };
    }>;
    write(session: { refreshToken: string; expiresAt: string }, revision: number): Promise<boolean>;
    reset(options?: {
      expectedRevision?: number;
      notice?: { state: string; expiresAt?: string | null; enrolled?: boolean };
    }): Promise<number | null>;
    subscribe(listener: (revision: number) => void): () => void;
    close(): void;
  }
  export interface PlaytestAccess {
    readonly endpoint: string;
    status(): AccessStatus;
    subscribe(listener: (status: AccessStatus) => void): () => void;
    start(): Promise<AccessStatus>;
    stop(): void;
    connect(invitation: string): Promise<boolean>;
    getToken(): Promise<string | undefined>;
    disconnect(): Promise<{ forgotten: boolean; revoked: boolean | null }>;
    dispose(): void;
  }
  export function createPlaytestAccess(options: {
    gameId: string;
    buildSha?: string | null;
    endpoint?: string;
    origin?: string;
    store?: EnrollmentStore;
    fetchImpl?: typeof fetch;
    now?: () => number;
    setTimer?: typeof setTimeout;
    clearTimer?: typeof clearTimeout;
    events?: Pick<Window, "addEventListener" | "removeEventListener"> | null;
    retryDelay?: (ms: number) => Promise<void>;
    accessTimeoutMs?: number;
    onChange?: (status: AccessStatus) => void;
  }): PlaytestAccess;
}
