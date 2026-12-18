# @dougschaefer/x-posts

A [swamp](https://github.com/swamp-club/swamp) model that follows public
accounts on X through the official [X API v2](https://docs.x.com/x-api) and
keeps their recent posts, with attached photos resolved to URLs you can
download. I use it to pick up storm status maps that an account posts as images,
but it works for any public account. It is read-only, so it never posts, and it
reads through the API rather than scraping x.com.

## Installation

The extension installs from the swamp registry like any other package.

```bash
swamp extension pull @dougschaefer/x-posts
```

## Setup

The model authenticates with an app-only bearer token, which means creating an
app in the X developer console and buying a small amount of pay-per-use credit
before the first run. Keep the token in a vault and wire it into the model with
a vault expression, so it never lands in a definition file.

```bash
swamp vault create local_encryption x
swamp vault put x bearer-token
swamp model create @dougschaefer/x-posts x-posts \
  --global-arg 'bearerToken=${{ vault.get(x, bearer-token) }}'
```

The full set of global arguments, with their defaults, is below.

| Global argument | Default               | Purpose                                     |
| --------------- | --------------------- | ------------------------------------------- |
| `bearerToken`   | _(required)_          | App-only bearer token; wire it from a vault |
| `baseUrl`       | `https://api.x.com/2` | API base URL                                |
| `timeoutMs`     | `30000`               | Per-request timeout                         |
| `maxRetries`    | `3`                   | Retries on 429 and 5xx                      |

## timeline

`timeline` is the model's one method, and it is built around how X bills: reads
are charged per post returned, so the method asks only for posts it hasn't seen
and polling a quiet account costs nothing per post when nothing is new.

```bash
swamp model method run x-posts timeline --input username=NWS
```

The first run reads the account's latest `maxResults` posts (5 to 100, default
10). Every later run passes the newest id it already has as `since_id`, and if
more new posts arrived than one request returns, it follows the next pages up to
`maxPages` (default 5) and sets `truncated` if it had to stop short. Posts over
280 characters are stored in full. The account's numeric id is looked up once
and remembered, so if the handle is later renamed or reused you should delete
the record to look it up again, and because that also drops the kept posts and
`newestId`, the next run starts over as a first run.

Posts are kept in one record per account, named after the lowercased handle,
newest first and up to `keep` (default 200). Each post carries its id, time,
text, hashtags, a link, and its media with the type, full-size URL for photos,
size and alt text, and `newThisRun` lists the ids first seen on that run.
Replies and reposts are skipped unless you set `includeReplies` or
`includeReposts`, and turning either on later doesn't backfill, because the run
only asks for posts newer than the newest it already has.

## Errors

Rate limits and failures are handled so that a run either produces a correct
timeline or fails loudly. A 429 is retried only if the rate-limit window reopens
within a minute, and otherwise the run fails at once with the reset time, since
X's windows are 15 minutes long and waiting them out inside a workflow step
helps no one. 5xx and network errors back off and retry, while other 4xx
responses fail at once, as does a 200 whose body isn't JSON. X answers some
failures, such as an unknown username, with HTTP 200 and an `errors` list, and
those are raised as errors too rather than read as an empty timeline.

## Testing

The unit tests cover response parsing (including long posts), id ordering past
JavaScript's safe-integer range, merging and capping, and the error and
rate-limit paths, and they run `timeline` itself against a local fake of the API
for a first run, a later run that follows pages until `maxPages`, and a failed
user lookup. I haven't run it against the live API yet, so treat the first live
run as the real test.

## License

Released under the MIT License.
