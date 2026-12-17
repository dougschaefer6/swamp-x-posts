# @dougschaefer/x-posts

A [swamp](https://github.com/swamp-club/swamp) model that follows public
accounts on X through the official [X API v2](https://docs.x.com/x-api) and
keeps their recent posts, with attached photos resolved to URLs you can
download. I use it to pick up storm status maps an account posts as images, but
it works for any public account.

It is read-only: it never posts, and it never scrapes x.com.

## Installation

```bash
swamp extension pull @dougschaefer/x-posts
```

## Setup

Create an app in the X developer console, buy a little pay-per-use credit, and
put its bearer token in a vault:

```bash
swamp vault create local_encryption x
swamp vault put x bearer-token
swamp model create @dougschaefer/x-posts x-posts \
  --global-arg 'bearerToken=${{ vault.get(x, bearer-token) }}'
```

| Global argument | Default               | Purpose                                     |
| --------------- | --------------------- | ------------------------------------------- |
| `bearerToken`   | _(required)_          | App-only bearer token; wire it from a vault |
| `baseUrl`       | `https://api.x.com/2` | API base URL                                |
| `timeoutMs`     | `30000`               | Per-request timeout                         |
| `maxRetries`    | `3`                   | Retries on 429 and 5xx                      |

## timeline

```bash
swamp model method run x-posts timeline --input username=NWS
```

The first run reads the account's latest `maxResults` posts (5 to 100, default
10). Every later run passes the newest id it already has as `since_id`, so it
only asks for what's new, and if more new posts arrived than one request returns
it follows the next pages (up to `maxPages`, default 5; `truncated` is set if it
had to stop). X bills reads per post returned, so polling a quiet account has no
per-post charge when nothing is new. The account's numeric id is looked up once
and remembered, so if the handle is later renamed or reused, delete the record
to look it up again; that also drops the kept posts and `newestId`, so the next
run starts over as a first run. Posts over 280 characters are stored in full.

Posts are kept in one record per account, named after the lowercased handle,
newest first, up to `keep` (default 200). Each post has its id, time, text,
hashtags, a link, and its media: type, full-size URL for photos, size and alt
text. `newThisRun` lists the ids first seen on this run.

Replies and reposts are skipped unless you set `includeReplies` or
`includeReposts`. Turning either on later doesn't backfill, because the run only
asks for posts newer than the newest it has.

## Errors

A 429 is retried only if the rate-limit window reopens within a minute;
otherwise the run fails at once with the reset time, since X's windows are 15
minutes long. 5xx and network errors back off and retry; other 4xx fail at once,
as does a 200 whose body isn't JSON. X answers some failures, such as an unknown
username, with HTTP 200 and an `errors` list, and those are raised as errors too
rather than read as an empty timeline.

## Testing

Unit tests cover the response parsing (including long posts), id ordering past
JavaScript's safe-integer range, merging and capping, and the error and
rate-limit paths, and run `timeline` itself against a local fake of the API: the
first run, a later run that follows pages until `maxPages`, and a failed user
lookup. I haven't run it against the live API yet.

## License

MIT
