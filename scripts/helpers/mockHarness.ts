// scripts/helpers/mockHarness.ts

export interface RecordedHttpCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText?: string;
}

export type MockHttpHandler = (
  url: string,
  init: RequestInit | undefined,
  call: RecordedHttpCall
) => Promise<Response> | Response;

function normalizeHeadersRecord(headers?: HeadersInit): Record<string, string> {
  const record: Record<string, string> = {};
  if (!headers) return record;
  if (headers instanceof Headers) {
    headers.forEach((v, k) => {
      record[k.toLowerCase()] = v;
    });
    return record;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      record[String(k).toLowerCase()] = String(v);
    }
    return record;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) {
      record[k.toLowerCase()] = String(v);
    }
  }
  return record;
}

/**
 * 拦截非 Tauri 环境下的 `window.fetch` 与 `globalThis.fetch`，记录完整请求轨迹并在结束后无损恢复。
 */
export async function withMockHttp<T>(
  handler: MockHttpHandler,
  fn: (calls: RecordedHttpCall[]) => Promise<T>
): Promise<T> {
  const calls: RecordedHttpCall[] = [];
  const g = globalThis as unknown as {
    fetch?: typeof fetch;
    window?: Record<string, unknown> & { fetch?: typeof fetch };
  };

  const hadWindow = 'window' in g && g.window !== undefined;
  const prevWindow = g.window;
  const prevWindowFetch = g.window?.fetch;
  const prevGlobalFetch = g.fetch;

  const mockFetch: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal?.aborted) {
      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    const method = (
      init?.method ||
      (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const headers = normalizeHeadersRecord(
      init?.headers ??
        (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
    );
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof Uint8Array
        ? new TextDecoder().decode(init.body)
        : undefined;

    const recorded: RecordedHttpCall = { url, method, headers, bodyText };
    calls.push(recorded);

    if (init?.signal) {
      return await new Promise<Response>((resolve, reject) => {
        const onAbort = () => {
          const abortErr = new Error('The operation was aborted.');
          abortErr.name = 'AbortError';
          reject(abortErr);
        };
        if (init.signal!.aborted) {
          onAbort();
          return;
        }
        init.signal!.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(handler(url, init, recorded)).then(
          (res) => {
            init.signal!.removeEventListener('abort', onAbort);
            resolve(res);
          },
          (err) => {
            init.signal!.removeEventListener('abort', onAbort);
            reject(err);
          }
        );
      });
    }

    return await handler(url, init, recorded);
  };

  if (!hadWindow || !g.window) {
    g.window = { fetch: mockFetch };
  } else {
    g.window.fetch = mockFetch;
  }
  g.fetch = mockFetch;

  try {
    return await fn(calls);
  } finally {
    if (!hadWindow) {
      delete g.window;
    } else if (prevWindow) {
      if (prevWindowFetch === undefined) {
        delete prevWindow.fetch;
      } else {
        prevWindow.fetch = prevWindowFetch;
      }
      g.window = prevWindow;
    }
    if (prevGlobalFetch === undefined) {
      delete g.fetch;
    } else {
      g.fetch = prevGlobalFetch;
    }
  }
}

export function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...(headers || {}),
    },
  });
}

export class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  constructor(initial?: Record<string, string>) {
    if (initial) {
      for (const [k, v] of Object.entries(initial)) {
        this.map.set(k, v);
      }
    }
  }

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }

  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

/**
 * 为用例挂载隔离的内存 `localStorage` 环境并在结束后恢复。
 */
export async function withIsolatedStorage<T>(
  initial: Record<string, string> | undefined,
  fn: (storage: MemoryStorage) => Promise<T> | T
): Promise<T> {
  const g = globalThis as { localStorage?: Storage };
  const hadLocalStorage = 'localStorage' in g;
  const prevStorage = g.localStorage;
  const mem = new MemoryStorage(initial);
  Object.defineProperty(globalThis, 'localStorage', {
    value: mem,
    configurable: true,
    writable: true,
  });

  try {
    return await fn(mem);
  } finally {
    if (!hadLocalStorage) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', {
        value: prevStorage,
        configurable: true,
        writable: true,
      });
    }
  }
}
