# gh//stat

GitHub profile analyzer and benchmark. Search any GitHub user or organization, read the stats, and get a grade from A+ to F.

- Site: <https://ghstat.freebuff.site>
- API docs: <https://ghstat.freebuff.site/api/docs>
- Public API: `GET https://ghstat.freebuff.site/api/score/{login}`

The site needs no API key and no sign-in. It uses the official GitHub REST API from the browser. A small worker serves the static site, a public JSON API, and developer docs.

This project is not affiliated with GitHub.

## Features

- Profile basics, followers, public repos, stars, forks, and languages.
- One year of contributions and active days for users, from a public contributions API.
- Benchmark score and grade, from the same pure function on the site and in the API.
- Live GitHub quota counter, built from the `x-ratelimit-*` response headers.
- Public read-only API with caching, CORS, and clear error messages.
- Per-IP limits on the API and on site pages, with optional Discord alerts for critical events.
- Terminal-inspired dark UI. Plain HTML, CSS, and JavaScript. No build step and no dependencies.

## Benchmark

Each factor gives 0 to 100 points. The score is the weighted sum of the factors.

| Factor | Weight | Scale | Cap for 100 points |
| --- | ---: | --- | ---: |
| Followers | 20 | log | 50,000 |
| Total stars | 25 | log | 250,000 |
| Contributions (1 year) | 20 | log | 2,500 |
| Active days (1 year) | 15 | linear | 200 |
| Public repos | 10 | log | 300 |
| Languages | 10 | linear | 6 |

Organizations have no contribution chart. For them the site and the API skip contributions and active days, and re-balance the other four factors to 100 points.

Grades: A+ 90+, A 82+, A- 74+, B+ 66+, B 58+, B- 50+, C+ 42+, C 34+, C- 25+, D 15+, F below 15.

The site includes contributions in the score. The API uses only the official GitHub REST API, so it skips contributions. User scores can differ between the site and the API. Organization scores match.

## Public API

```text
GET /api/score/{login}      score and grade for a GitHub user or organization
GET /api/score?login={login}
GET /api                    index of endpoints
GET /api/docs               developer docs
```

Example:

```bash
curl https://ghstat.freebuff.site/api/score/torvalds
```

```json
{
  "login": "torvalds",
  "type": "User",
  "score": 81.5,
  "grade": "A-",
  "title": "SENIOR CONTRIBUTOR",
  "factors": [
    { "key": "followers", "points": 100, "weight": 30.8 },
    { "key": "stars", "points": 100, "weight": 38.5 },
    { "key": "repos", "points": 46.2, "weight": 15.4 },
    { "key": "languages", "points": 33.3, "weight": 15.4 }
  ],
  "repos": { "analyzed": 13, "truncated": false, "stars": 271937, "languages": 2 },
  "source": "GitHub REST API",
  "note": "Score uses followers, stars, public repos, and languages from the official GitHub REST API. Contributions are not included, so the score can differ from the score on the ghstat website."
}
```

This example was captured on 2026-12-27. Values change as GitHub data changes. The `weight` values in the response are rounded to one decimal place and add up to 100 for the factors that are present.

- Each result is cached for 5 minutes.
- Each IP gets up to 10 API requests per minute and up to 120 site page requests per minute. Over a limit the worker returns `429` with `Retry-After`.
- The worker stops calling GitHub when the GitHub quota reaches zero and returns `429` with the reset time.
- Errors use the shape `{ "error": { "code": "...", "message": "..." } }`. Codes: `invalid_login`, `not_found`, `method_not_allowed`, `rate_limited`, `server_error`, `github_auth`, `github_error`, `github_unreachable`.
- Full reference: <https://ghstat.freebuff.site/api/docs>.

## Project files

| Path | Purpose |
| --- | --- |
| `index.html`, `styles.css`, `app.js` | Static site: search, profile view, contributions chart, quota counter. |
| `score.js` | Benchmark function `window.GhBench.compute`. Shared by the site and the worker. |
| `api-worker.js` | Worker: serves the site assets, `/api/*` routes, caching, limits, and Discord alerts. |
| `api-docs.html` | Static developer docs page, served at `/api/docs`. |
| `og-image.png` | Social preview image (1200×630). |
| `sitemap.xml`, `robots.txt`, `indexnow-key.txt`, `b65f5cd815afdb5d9ca599a7ca2bc14e.txt` | Search engine files, including the IndexNow key. |

`freebuff-sites-build/` is a local copy of the files in the shape the hosting deployer needs. It is ignored by git.

## Worker secrets

Set secrets in the hosting site dashboard, not in files. The worker reads them from its environment.

| Secret | Required | Purpose |
| --- | --- | --- |
| `GITHUB_TOKEN` | No | Optional classic GitHub token with no scopes. Raises the GitHub limit from 60 to 5,000 requests per hour. Never sent to visitors. |
| `DISCORD_WEBHOOK` | No | Discord webhook URL. When set, the worker posts alerts for critical events. |

When `DISCORD_WEBHOOK` is set, the worker sends a message to Discord for these events, with a cooldown per alert type:

- Possible DDoS or traffic flood: 25 or more blocked requests from 5 or more IPs within 60 seconds.
- A single IP blocked by a rate limit.
- A suspicious request: very long path, path traversal pattern, unusual method, or POST to a static page.
- GitHub refused the server token (`401`).
- GitHub rate limit reached.
- GitHub quota low: 2% or less left.
- GitHub request failed, or an unexpected worker error.

IP addresses in alerts are masked. The webhook URL is never logged or returned.

## Run locally

The site files are plain static files. Serve the folder with any static file server to try the front end. The page calls GitHub directly from the browser.

To run the worker locally, use Wrangler with a config that sets `main` to `api-worker.js`, the assets directory, and the `ASSETS` binding. Example `wrangler.jsonc`:

```jsonc
{
  "name": "ghstat",
  "main": "api-worker.js",
  "compatibility_date": "2026-10-01",
  "assets": { "directory": "./freebuff-sites-build/assets", "binding": "ASSETS", "run_worker_first": true },
  "vars": { "GITHUB_TOKEN": "", "DISCORD_WEBHOOK": "" }
}
```

```bash
npx wrangler dev --config wrangler.jsonc
```

For the real deployment, copy the changed root files into `freebuff-sites-build/` (the worker copy is `worker.js`, the docs page goes in `assets/api-docs.html`), then deploy through the hosting dashboard. Use empty values, not real secrets, in any local config file.

## License

MIT. See [LICENSE](LICENSE).
