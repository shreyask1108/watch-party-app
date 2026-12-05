/**
 * Party service REST client plumbing. The API is served from the same origin
 * under `/v1` (Vite proxy in dev, nginx in the image), so no CORS is involved.
 */

/** An error response, `{ code, message }` (003 §11). Clients switch on `code`. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** No response at all: offline, or the service is down. Retryable. */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super('Network error. Check your connection.', { cause });
    this.name = 'NetworkError';
  }
}

export type Fetch = typeof fetch;

export interface HttpOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  token?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
}

export async function request<T>(fetchFn: Fetch, path: string, opts: HttpOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let res: Response;
  try {
    res = await fetchFn(path, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch (e) {
    throw new NetworkError(e);
  }
  const text = await res.text();
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok) {
    throw new ApiError(
      res.status,
      typeof json.code === 'string' ? json.code : 'INTERNAL',
      typeof json.message === 'string' ? json.message : 'Something went wrong. Please try again.',
      json,
    );
  }
  return json as T;
}

/** Retryable: no response, or the service said so (503) or failed (5xx). */
export function isTransient(e: unknown): boolean {
  return e instanceof NetworkError || (e instanceof ApiError && e.status >= 500);
}
