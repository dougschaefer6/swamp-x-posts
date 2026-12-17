/**
 * Transport and pure parsing for the X API v2 (api.x.com/2). Parsing does no
 * I/O, so it is tested against captured shapes.
 */

/** Settings the transport needs from the model's global arguments. */
export interface ClientSettings {
  baseUrl: string;
  bearerToken: string;
  timeoutMs: number;
  maxRetries: number;
}

/** A request that failed after its retries. */
export class XRequestError extends Error {
  /** HTTP status of the last attempt, or null for a network error. */
  status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.name = "XRequestError";
    this.status = status;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff for retry `attempt` (0-based), capped at 15 s. */
export function backoffMs(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 15_000);
}

/**
 * When a 429's rate-limit window reopens, from `x-rate-limit-reset` (epoch
 * seconds) or else `retry-after` (seconds), as epoch milliseconds; NaN if
 * neither header is usable.
 */
export function rateLimitUntil(
  reset: string | null,
  retryAfter: string | null,
  now: number,
): number {
  const r = reset ? Number(reset) * 1000 : NaN;
  if (Number.isFinite(r) && r > 0) return r;
  const a = retryAfter ? Number(retryAfter) * 1000 : NaN;
  return Number.isFinite(a) && a >= 0 ? now + a : NaN;
}

/** The first error message in an X API error body, if any. */
export function errorDetail(body: string): string | null {
  try {
    const b = JSON.parse(body) as {
      detail?: unknown;
      title?: unknown;
      errors?: Array<{ message?: unknown; detail?: unknown }>;
    };
    for (
      const v of [
        b.detail,
        b.errors?.[0]?.detail,
        b.errors?.[0]?.message,
        b.title,
      ]
    ) {
      if (typeof v === "string" && v) return v;
    }
  } catch {
    // not JSON
  }
  return null;
}

/**
 * GET a JSON document. Retries 5xx and network errors with backoff. A 429 is
 * retried only when its window reopens within `maxWaitMs`; otherwise it fails
 * at once and names the reset time, rather than spend its retries inside a
 * 15-minute window. A 200 whose body has `errors` and no `data` is raised too:
 * X reports a missing user that way.
 */
export async function getJson(
  s: ClientSettings,
  path: string,
  params: Record<string, string | undefined> = {},
  maxWaitMs = 60_000,
): Promise<Record<string, unknown>> {
  const url = new URL(
    path.replace(/^\//, ""),
    s.baseUrl.endsWith("/") ? s.baseUrl : `${s.baseUrl}/`,
  );
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") url.searchParams.set(k, v);
  }
  let lastStatus: number | null = null;
  let lastDetail = "";
  for (let attempt = 0; attempt <= s.maxRetries; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: {
          authorization: `Bearer ${s.bearerToken}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(s.timeoutMs),
      });
    } catch (e) {
      lastStatus = null;
      lastDetail = e instanceof Error ? e.message : String(e);
      if (attempt < s.maxRetries) await sleep(backoffMs(attempt));
      continue;
    }
    const text = await res.text();
    if (res.ok) {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new XRequestError(
          `GET ${url.pathname} -> ${res.status} with a body that is not JSON: ${
            text.slice(0, 120)
          }`,
          res.status,
        );
      }
      if (
        !("data" in body) && Array.isArray(body.errors) && body.errors.length
      ) {
        throw new XRequestError(
          `GET ${url.pathname} -> ${errorDetail(text) ?? "error with no data"}`,
          res.status,
        );
      }
      return body;
    }
    lastStatus = res.status;
    lastDetail = errorDetail(text) ?? text.slice(0, 200);
    if (res.status === 429) {
      const until = rateLimitUntil(
        res.headers.get("x-rate-limit-reset"),
        res.headers.get("retry-after"),
        Date.now(),
      );
      if (Number.isFinite(until) && until - Date.now() > maxWaitMs) {
        throw new XRequestError(
          `GET ${url.pathname} -> 429: rate limited until ${
            new Date(until).toISOString()
          }`,
          429,
        );
      }
      if (Number.isFinite(until)) {
        lastDetail = `${lastDetail} (window reopens ${
          new Date(until).toISOString()
        })`;
      }
      if (attempt < s.maxRetries) {
        await sleep(
          Number.isFinite(until)
            ? Math.max(0, until - Date.now()) + 500
            : backoffMs(attempt),
        );
      }
      continue;
    }
    if (res.status < 500) break;
    if (attempt < s.maxRetries) await sleep(backoffMs(attempt));
  }
  throw new XRequestError(
    `GET ${url.pathname} -> ${lastStatus ?? "network error"}: ${lastDetail}`,
    lastStatus,
  );
}

/** One attached photo, video or GIF. */
export interface Media {
  mediaKey: string;
  type: string;
  url: string | null;
  previewImageUrl: string | null;
  width: number | null;
  height: number | null;
  altText: string | null;
}

/** One post, with its media resolved from the response's includes. */
export interface Post {
  id: string;
  createdAt: string | null;
  text: string;
  hashtags: string[];
  url: string;
  media: Media[];
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function hashtagsOf(entities: unknown): string[] {
  return ((entities as { hashtags?: Array<{ tag?: unknown }> })?.hashtags ??
    [])
    .map((h) => str(h.tag))
    .filter((x): x is string => x !== null);
}

/**
 * Turn a user-timeline answer into posts with their media joined in. Posts
 * over 280 characters arrive cut short in `text`; when `note_tweet` was
 * requested, its full text and hashtags are used instead.
 */
export function parseTimeline(body: Record<string, unknown>): Post[] {
  const data = Array.isArray(body.data)
    ? body.data as Record<string, unknown>[]
    : [];
  const includes = (body.includes ?? {}) as {
    media?: Record<string, unknown>[];
  };
  const media = new Map<string, Media>();
  for (const m of includes.media ?? []) {
    const key = str(m.media_key);
    if (!key) continue;
    media.set(key, {
      mediaKey: key,
      type: str(m.type) ?? "unknown",
      url: str(m.url),
      previewImageUrl: str(m.preview_image_url),
      width: num(m.width),
      height: num(m.height),
      altText: str(m.alt_text),
    });
  }
  return data.map((t) => {
    const id = String(t.id);
    const keys = ((t.attachments as { media_keys?: unknown })?.media_keys ??
      []) as unknown[];
    const note = (t.note_tweet ?? t.note_post) as
      | { text?: unknown; entities?: unknown }
      | undefined;
    const longTags = hashtagsOf(note?.entities);
    return {
      id,
      createdAt: str(t.created_at),
      text: str(note?.text) ?? (typeof t.text === "string" ? t.text : ""),
      hashtags: longTags.length ? longTags : hashtagsOf(t.entities),
      url: `https://x.com/i/status/${id}`,
      media: keys.map((k) => media.get(String(k))).filter((m): m is Media =>
        !!m
      ),
    };
  });
}

/** Merge new posts into a kept list, newest first, without duplicates, capped. */
export function mergePosts(kept: Post[], fresh: Post[], cap: number): Post[] {
  const byId = new Map<string, Post>();
  for (const p of [...fresh, ...kept]) if (!byId.has(p.id)) byId.set(p.id, p);
  return [...byId.values()]
    .sort((a, b) => compareIds(b.id, a.id))
    .slice(0, cap);
}

/** Compare numeric post ids, which exceed Number's safe range. */
export function compareIds(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}
