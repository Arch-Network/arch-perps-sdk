export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  /** Present on a platform `AbortSignal`; a plain `{ aborted }` object is honoured at the send and after a failure only. */
  addEventListener?(type: "abort", listener: () => void): void;
  removeEventListener?(type: "abort", listener: () => void): void;
}

export interface HttpRequest {
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignalLike | undefined;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** The platform's `fetch`, narrowed to what the SDK sends and reads (ARCHITECTURE.md 5.2: a constructor input, never a global). */
export type Fetch = (url: string, request: HttpRequest) => Promise<HttpResponse>;

export interface UpstreamOptions {
  /** Origin or same-origin prefix the SDK appends paths to, e.g. a proxy prefix on web or the service host on mobile. */
  readonly baseUrl: string;
  /** Per-request headers the platform needs on this upstream (network hint, API key); evaluated per request. */
  readonly headers?: () => Readonly<Record<string, string>>;
}

export interface ReadOptions {
  readonly signal?: AbortSignalLike | undefined;
}
