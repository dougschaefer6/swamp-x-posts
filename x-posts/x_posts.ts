import { z } from "npm:zod@4.3.6";
import {
  compareIds,
  getJson,
  mergePosts,
  parseTimeline,
  type Post,
} from "./_client.ts";

/** Global arguments: the app-only bearer token and transport settings. */
const GlobalArgsSchema = z.object({
  bearerToken: z.string().min(1).meta({ sensitive: true }).describe(
    "App-only bearer token from the X developer console; wire with vault.get",
  ),
  baseUrl: z.string().url().default("https://api.x.com/2").describe(
    "API base URL",
  ),
  timeoutMs: z.number().int().positive().default(30_000).describe(
    "Per-request timeout",
  ),
  maxRetries: z.number().int().min(0).max(6).default(3).describe(
    "Retries on 5xx, and on 429 when the rate-limit window reopens within a minute",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const MediaSchema = z.object({
  mediaKey: z.string(),
  type: z.string().describe("photo, video or animated_gif"),
  url: z.string().nullable().describe("Full-size image URL for photos"),
  previewImageUrl: z.string().nullable(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  altText: z.string().nullable(),
});

const PostSchema = z.object({
  id: z.string(),
  createdAt: z.string().nullable(),
  text: z.string(),
  hashtags: z.array(z.string()),
  url: z.string(),
  media: z.array(MediaSchema),
});

const TimelineSchema = z.object({
  username: z.string(),
  userId: z.string(),
  fetchedAt: z.iso.datetime(),
  newestId: z.string().nullable().describe(
    "Newest post seen; the next run asks only for posts after it",
  ),
  newThisRun: z.array(z.string()).describe(
    "Ids of posts first seen on this run",
  ),
  truncated: z.boolean().describe(
    "True when more new posts were waiting than maxPages pages could hold: posts between the previous newestId and the oldest one read this run were not fetched and will not be",
  ),
  posts: z.array(PostSchema).describe("Kept posts, newest first"),
});

interface Ctx {
  globalArgs: GlobalArgs;
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  writeResource: (
    spec: string,
    instance: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource?: (instance: string) => Promise<Record<string, unknown> | null>;
}

/**
 * `@dougschaefer/x-posts` model — follows public accounts on X through the
 * official X API v2 and keeps their recent posts, with attached photos
 * resolved to downloadable URLs.
 *
 * X API reads are billed per post returned, so `timeline` is built to ask for
 * as little as possible: the first run reads the latest few posts, and every
 * later run asks only for posts newer than the newest one already kept
 * (`since_id`), so polling a quiet account has no per-post charge when nothing is new. Replies and
 * reposts are left out unless asked for. Each account's posts are kept in one
 * data record, newest first, up to a cap, with the ids that are new on each
 * run listed separately so a workflow can act on just those. It reads with an
 * app-only bearer token, never posts, and does not scrape x.com.
 */
export const model = {
  type: "@dougschaefer/x-posts",
  version: "2026.12.17.2",
  globalArguments: GlobalArgsSchema,
  resources: {
    timeline: {
      description: "Recent posts from one account, newest first, with media",
      schema: TimelineSchema,
      lifetime: "infinite",
      garbageCollection: 100,
    },
  },
  methods: {
    timeline: {
      description:
        "Read an account's new posts since the last run (or its latest few on the first run), following pages when many arrived at once, with photos resolved, and keep them newest first",
      arguments: z.object({
        username: z.string().regex(/^[A-Za-z0-9_]{1,15}$/).describe(
          "Account handle, without @",
        ),
        maxResults: z.number().int().min(5).max(100).default(10).describe(
          "Posts per request (the API's minimum is 5); each one returned is billed",
        ),
        maxPages: z.number().int().min(1).max(20).default(5).describe(
          "On later runs, pages to follow when more new posts arrived than one page holds",
        ),
        includeReplies: z.boolean().default(false).describe(
          "Include replies. Turning this on later does not backfill earlier ones",
        ),
        includeReposts: z.boolean().default(false).describe(
          "Include reposts. Turning this on later does not backfill earlier ones",
        ),
        keep: z.number().int().min(1).max(1000).default(200).describe(
          "Posts kept in the record",
        ),
      }),
      execute: async (
        args: {
          username: string;
          maxResults: number;
          maxPages: number;
          includeReplies: boolean;
          includeReposts: boolean;
          keep: number;
        },
        context: Ctx,
      ) => {
        const g = context.globalArgs;
        const instance = args.username.toLowerCase();
        const previous = context.readResource
          ? await context.readResource(instance) as
            | { userId: string; newestId: string | null; posts: Post[] }
            | null
          : null;
        context.logger.info(
          "X timeline @{username}: reading posts after {sinceId}",
          {
            username: args.username,
            sinceId: previous?.newestId ?? "none (first run)",
          },
        );
        let userId = previous?.userId;
        if (!userId) {
          const u = await getJson(g, `users/by/username/${args.username}`);
          const id = (u.data as { id?: unknown } | undefined)?.id;
          if (typeof id !== "string" || !id) {
            throw new Error(`User lookup for @${args.username} returned no id`);
          }
          userId = id;
        }
        const exclude = [
          ...(args.includeReplies ? [] : ["replies"]),
          ...(args.includeReposts ? [] : ["retweets"]),
        ].join(",");

        // The first run reads one page, the latest few posts. Later runs
        // follow next_token: with since_id X returns the newest page first,
        // and moving newestId past it would skip the rest for good.
        const sinceId = previous?.newestId ?? undefined;
        const fresh: Post[] = [];
        let token: string | undefined;
        let pages = 0;
        let truncated = false;
        do {
          const body = await getJson(g, `users/${userId}/tweets`, {
            max_results: String(args.maxResults),
            since_id: sinceId,
            pagination_token: token,
            exclude: exclude || undefined,
            "tweet.fields": "created_at,entities,attachments,note_tweet",
            expansions: "attachments.media_keys",
            "media.fields": "url,type,width,height,alt_text,preview_image_url",
          });
          fresh.push(...parseTimeline(body));
          pages++;
          const next = (body.meta as { next_token?: unknown } | undefined)
            ?.next_token;
          token = sinceId && typeof next === "string" && next
            ? next
            : undefined;
          if (token && pages >= args.maxPages) {
            truncated = true;
            token = undefined;
          }
        } while (token);

        const kept = previous?.posts ?? [];
        const knownIds = new Set(kept.map((p) => p.id));
        const posts = mergePosts(kept, fresh, args.keep);
        const newestId = posts.reduce<string | null>(
          (
            best,
            p,
          ) => (best === null || compareIds(p.id, best) > 0 ? p.id : best),
          previous?.newestId ?? null,
        );
        const newThisRun = [
          ...new Set(fresh.filter((p) => !knownIds.has(p.id)).map((p) => p.id)),
        ];
        const handle = await context.writeResource("timeline", instance, {
          username: args.username,
          userId,
          fetchedAt: new Date().toISOString(),
          newestId,
          newThisRun,
          truncated,
          posts,
        });
        context.logger.info(
          "X timeline @{username}: {fresh} new posts over {pages} pages, {kept} kept{note}",
          {
            username: args.username,
            fresh: newThisRun.length,
            pages,
            kept: posts.length,
            note: truncated
              ? "; more were waiting than maxPages allows, so some were skipped"
              : "",
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
