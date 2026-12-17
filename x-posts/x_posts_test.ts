import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261217.93";
import {
  compareIds,
  errorDetail,
  getJson,
  mergePosts,
  parseTimeline,
  rateLimitUntil,
  XRequestError,
} from "./_client.ts";
import { model } from "./x_posts.ts";

const body = {
  data: [
    {
      id: "1844033324483764556",
      created_at: "2024-10-09T18:01:00.000Z",
      text: "Our #whindex status maps as of 2pm",
      entities: { hashtags: [{ start: 4, end: 12, tag: "whindex" }] },
      attachments: { media_keys: ["3_1", "3_2"] },
    },
    {
      id: "1843736072401940976",
      created_at: "2024-10-08T22:00:00.000Z",
      text: "no media",
    },
  ],
  includes: {
    media: [
      {
        media_key: "3_1",
        type: "photo",
        url: "https://pbs.twimg.com/media/a.jpg",
        width: 1200,
        height: 900,
      },
      {
        media_key: "3_2",
        type: "photo",
        url: "https://pbs.twimg.com/media/b.jpg",
        width: 1200,
        height: 900,
        alt_text: "map",
      },
    ],
  },
  meta: { result_count: 2 },
};

Deno.test("parseTimeline joins media and hashtags", () => {
  const [a, b] = parseTimeline(body);
  assertEquals(a.hashtags, ["whindex"]);
  assertEquals(a.media.map((m) => m.url), [
    "https://pbs.twimg.com/media/a.jpg",
    "https://pbs.twimg.com/media/b.jpg",
  ]);
  assertEquals(a.media[1].altText, "map");
  assertEquals(a.url, "https://x.com/i/status/1844033324483764556");
  assertEquals(b.media, []);
  assertEquals(parseTimeline({ meta: { result_count: 0 } }), []);
});

Deno.test("long posts use note_tweet text and hashtags", () => {
  const [p] = parseTimeline({
    data: [{
      id: "1",
      text: "cut short…",
      entities: { hashtags: [] },
      note_tweet: {
        text: "the whole long post #whindex",
        entities: { hashtags: [{ tag: "whindex" }] },
      },
    }],
  });
  assertEquals(p.text, "the whole long post #whindex");
  assertEquals(p.hashtags, ["whindex"]);
});

Deno.test("ids compare numerically beyond Number precision", () => {
  assertEquals(
    compareIds("1844033324483764556", "1843736072401940976") > 0,
    true,
  );
  assertEquals(compareIds("99", "100") < 0, true);
});

Deno.test("mergePosts de-duplicates, sorts newest first and caps", () => {
  const posts = parseTimeline(body);
  const merged = mergePosts([posts[1]], [posts[0], posts[1]], 10);
  assertEquals(merged.map((p) => p.id), [
    "1844033324483764556",
    "1843736072401940976",
  ]);
  assertEquals(mergePosts(merged, [], 1).length, 1);
});

Deno.test("rateLimitUntil prefers the reset header, then retry-after", () => {
  assertEquals(rateLimitUntil("15", null, 0), 15_000);
  assertEquals(rateLimitUntil(null, "3", 1000), 4000);
  assertEquals(Number.isNaN(rateLimitUntil(null, null, 0)), true);
});

Deno.test("errorDetail reads X error shapes", () => {
  assertEquals(
    errorDetail('{"errors":[{"detail":"Could not find user"}]}'),
    "Could not find user",
  );
  assertEquals(
    errorDetail('{"title":"Unauthorized","detail":"Unauthorized"}'),
    "Unauthorized",
  );
  assertEquals(errorDetail("nope"), null);
});

/** A fake X API on a local port; `handler` sees each request. */
async function withServer(
  handler: (url: URL) => Response,
  fn: (baseUrl: string, calls: URL[]) => Promise<void>,
) {
  const calls: URL[] = [];
  const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
    const url = new URL(req.url);
    calls.push(url);
    return handler(url);
  });
  try {
    await fn(`http://localhost:${server.addr.port}/2`, calls);
  } finally {
    await server.shutdown();
  }
}

const settings = (baseUrl: string) => ({
  baseUrl,
  bearerToken: "t",
  timeoutMs: 5000,
  maxRetries: 3,
});

Deno.test("a 200 with errors and no data is an error; 401 is not retried", async () => {
  await withServer(
    (url) =>
      url.pathname.endsWith("/missing")
        ? Response.json({ errors: [{ detail: "Could not find user" }] })
        : Response.json({ title: "Unauthorized" }, { status: 401 }),
    async (base, calls) => {
      await assertRejects(
        () => getJson(settings(base), "users/by/username/missing"),
        XRequestError,
        "Could not find user",
      );
      calls.length = 0;
      const e = await assertRejects(
        () => getJson(settings(base), "users/1/tweets"),
        XRequestError,
      );
      assertEquals(e.status, 401);
      assertEquals(calls.length, 1);
    },
  );
});

Deno.test("a 429 far from reset fails at once and names the time", async () => {
  const reset = Math.floor(Date.now() / 1000) + 900;
  await withServer(() =>
    new Response("{}", {
      status: 429,
      headers: { "x-rate-limit-reset": String(reset) },
    }), async (base, calls) => {
    const e = await assertRejects(
      () => getJson(settings(base), "users/1/tweets"),
      XRequestError,
    );
    assertStringIncludes(e.message, "rate limited until");
    assertEquals(calls.length, 1);
  });
});

Deno.test("a non-JSON 200 is a clear error", async () => {
  await withServer(
    () => new Response("<html>", { status: 200 }),
    async (base) => {
      await assertRejects(
        () => getJson(settings(base), "users/1/tweets"),
        XRequestError,
        "not JSON",
      );
    },
  );
});

const page = (ids: string[], next?: string) => ({
  data: ids.map((id) => ({ id, text: `post ${id}` })),
  meta: { result_count: ids.length, ...(next ? { next_token: next } : {}) },
});

Deno.test("timeline: first run looks the user up and reads one page", async () => {
  await withServer((url) => {
    if (url.pathname.endsWith("/users/by/username/NWS")) {
      return Response.json({ data: { id: "42", username: "NWS" } });
    }
    return Response.json(page(["30", "20"], "more"));
  }, async (base, calls) => {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: settings(base),
    });
    await model.methods.timeline.execute(
      {
        username: "NWS",
        maxResults: 10,
        maxPages: 5,
        includeReplies: false,
        includeReposts: true,
        keep: 200,
      },
      context as never,
    );
    const w = getWrittenResources()[0];
    assertEquals(w.name, "nws");
    assertEquals(w.data.userId, "42");
    assertEquals(w.data.newestId, "30");
    assertEquals(w.data.newThisRun, ["30", "20"]);
    assertEquals(w.data.truncated, false);
    // No since_id yet, so next_token is not followed on a first run.
    const reads = calls.filter((u) => u.pathname.endsWith("/tweets"));
    assertEquals(reads.length, 1);
    assertEquals(reads[0].searchParams.get("since_id"), null);
    assertEquals(reads[0].searchParams.get("exclude"), "replies");
    assertStringIncludes(
      reads[0].searchParams.get("tweet.fields")!,
      "note_tweet",
    );
  });
});

Deno.test("timeline: later runs reuse the id, follow pages, and flag truncation", async () => {
  await withServer((url) => {
    const tok = url.searchParams.get("pagination_token");
    if (!tok) return Response.json(page(["60", "55"], "p2"));
    if (tok === "p2") return Response.json(page(["50", "45"], "p3"));
    return Response.json(page(["44", "41"], "p4"));
  }, async (base, calls) => {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: settings(base),
      storedResources: {
        nws: {
          userId: "42",
          newestId: "40",
          posts: [{
            id: "40",
            createdAt: null,
            text: "old",
            hashtags: [],
            url: "https://x.com/i/status/40",
            media: [],
          }],
        },
      },
    });
    await model.methods.timeline.execute(
      {
        username: "NWS",
        maxResults: 5,
        maxPages: 3,
        includeReplies: true,
        includeReposts: true,
        keep: 200,
      },
      context as never,
    );
    assertEquals(
      calls.some((u) => u.pathname.includes("/by/username/")),
      false,
    );
    assertEquals(calls.length, 3);
    assertEquals(
      calls.every((u) => u.searchParams.get("since_id") === "40"),
      true,
    );
    assertEquals(calls[0].searchParams.get("exclude"), null);
    const w = getWrittenResources()[0].data;
    assertEquals(w.newestId, "60");
    assertEquals(w.newThisRun, ["60", "55", "50", "45", "44", "41"]);
    assertEquals(w.truncated, true);
    assertEquals((w.posts as Array<{ id: string }>).map((p) => p.id), [
      "60",
      "55",
      "50",
      "45",
      "44",
      "41",
      "40",
    ]);
  });
});

Deno.test("timeline: a lookup with no id fails before writing", async () => {
  await withServer(() => Response.json({ data: {} }), async (base) => {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: settings(base),
    });
    await assertRejects(
      () =>
        model.methods.timeline.execute(
          {
            username: "nobody",
            maxResults: 5,
            maxPages: 1,
            includeReplies: false,
            includeReposts: false,
            keep: 10,
          },
          context as never,
        ),
      Error,
      "returned no id",
    );
    assertEquals(getWrittenResources(), []);
  });
});
