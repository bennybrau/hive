# Hive HTTP API (as built)

All `/v1/*` endpoints and `/mcp` need `Authorization: Bearer <HIVE_TOKEN>`. JSON in, JSON out.
Who you are (instance, user, role) always comes from the token, never from the body.

Roles (`mint-token --role`): `member` (default), `curator`, and `worker`, the fact-agent container. A worker token
may only use `/v1/worker/*` and `/v1/status`; every other `/v1` call is a 403
`{error: "worker tokens can only use /v1/worker/*"}`.

## Health and status

- `GET /health` — public. `{ok, db, version}`; 503 when Postgres is down.
- `GET /v1/status` — `{instance, counts:{facts,episodes,instances,repos}, embeddings:{model, state: ok|error|off, error, backlog}}`.

## Home

- `GET /v1/home` — everything the dashboard's Home shows, in one call. Fact counts cover what the caller can read
  (the same scopes as `GET /v1/facts`): another user's personal facts are in none of them. Months are UTC.

  ```
  {
    facts: {
      live,                                  // active facts, the sum of by_level
      by_level: [{scope, count}]             // active facts per scope, most first; your own personal:<user> is "personal"
    },
    recent: [fact],                          // the three newest active facts, as in GET /v1/facts?status=active&limit=3
    repos: {count, last_read_at, problems},  // last_read_at: when a repo was last read (null if none); problems: repos with an ingest_error
    teams: {count},                          // a curator: every team; a member: the teams you are in
    // curator only; a member's response has none of these keys:
    waiting,                                 // candidates, as on GET /v1/review/queue (flagged facts not counted)
    waiting_latest_at,                       // the newest candidate's recorded_at, or null
    out_of_date,                             // facts on GET /v1/facts/stale
    stale_days,
    month: {
      cost_usd,                              // every llm_call this month, a number
      conversations,                         // episodes distilled this month
      proposed                               // distilled facts recorded this month, any status
    }
  }
  ```

## Facts

- `POST /v1/facts` — remember. Body `{text, kind, scope, repo_key?, team?, locus?, anchors?, supersedes?}`.
  - `kind`: `decision | invariant | gotcha | preference | convention | system`
  - `scope`: `global`, `personal` (→ `personal:<your user>`), `repo` (needs `repo_key`), `repo:<key>`, `team` or
    `team:<key>`. Writing to someone else's `personal:*` is a 400.
  - `team` (a team key, with `scope: "team"`) says which team; without it, `team` means the one team you are a member
    or reviewer of (a team that only lists your repo doesn't count), and none or several is a 400. A `team` that
    differs from `team:<key>`, or `team` with a scope that isn't a team scope, is a 400. An unknown team is a 404.
    Only the team's members and reviewers, and any curator, may write into it (403 otherwise).
  - `anchors[]`: `{path, line_start, line_end, quote, commit_sha, repo_key, episode_id}` — provenance; checked by `verify` in M3.
  - Status on create: personal → `active`; shared by a curator → `active` (logged as a self-approve review);
    shared by a member → `candidate`. A team scope is shared: a team member's or team reviewer's fact is a `candidate`.
  - Same text (case/whitespace-insensitive) in the same scope → `200 {deduped: true}` with the existing fact. New → `201`.
  - `supersedes`: id of the fact this one replaces. It must exist, be readable, `active`, and in the same scope
    (400 otherwise). When the new fact is (or later becomes, on review) `active`, the old one becomes
    `superseded` with `valid_to = now()`, if it is still active then. Ignored when the text dedupes.
- `GET /v1/facts?scope=&status=&kind=&origin=&repo_key=&limit=&offset=` — `{facts, has_more, total}`, newest first.
  `origin` is `authored|distilled|ingested`. `has_more` is true when another page exists past `offset + limit`.
  `total` is the count of facts matching the same filters, ignoring `limit` and `offset`.
- `GET /v1/facts/:id` — `{fact, anchors, reviews, supersedes, superseded_by}`. Each anchor also carries `verify_note`,
  `found_line` and `remote_url` (from the registered repo; `null` if its `repo_key` isn't registered), and `source`:
  `{kind, author, where, at}`, or `null` without an episode, same as on `/v1/review/queue`.
  `reviews[]` is the review history, oldest first, as `{action, note, new_text, reviewer_user_id, created_at}`.
  `supersedes`/`superseded_by` are the supersede chain, nearest first, as `{id, text, status, recorded_at}`:
  what this fact replaced (older) and what replaced it (newer).
- The list and the detail's `fact` also carry `use_count` (times a brief or recall returned it), `cite_count` (turns
  whose answer cited it; see Episodes) and `last_used_at` (the latest of either; null if never), plus `pinned` and
  `stale` (below). Other responses that return a fact don't.
- Levels: the list, the detail's `fact`, and the facts of `/v1/recall`, `/v1/search` and `/v1/brief` (`facts` and
  `gotchas`) carry `level`: `personal`, `repository` (`repo:*`), `team` (`team:*`) or `organisation` (`global`). A
  team fact also carries `team` (its key), `team_name`, and `own_team`: true when the team is one of yours, i.e. you
  are in it, or it lists the call's `repo_key` (`repo_key` of the list; the detail has none). Labels don't change
  what is returned or its order.
- `POST /v1/facts/:id/retract` `{reason}` — author or curator only (403 otherwise). Kept as history.

### Stale facts (curator only; members get 403)

A fact is **stale** when it is `active`, not `pinned`, and its idle time — since the later of its last use
(`last_used_at`) and its last keep (`kept_at`), each falling back to `recorded_at` — is more than `HIVE_STALE_DAYS`
(default 60; a positive integer).

- `GET /v1/facts/stale?repo_key=&limit=50&offset=0` — `{facts, has_more, stale_days}`, longest idle first (readable
  scopes as below; `limit` ≤ 200). Each fact also carries `use_count`, `cite_count`, `last_used_at`, `pinned` and
  `idle_days` (whole days).
- `POST /v1/facts/:id/curate` `{action: keep|fix|retire|pin|unpin|move, note?, new_text?, scope?}` → `{fact, new_fact}`
  (`move` also returns `merged_into`); `fact` also carries `pinned` and `kept_at`. 404 no such fact, 409 when it isn't `active`. Every decision writes a `reviews`
  row on the fact (`new_text` on fix).
  - `keep` → still true: `kept_at = now()` (its idle time restarts) and `metadata.correction` is removed.
  - `pin` / `unpin` → `pinned = true / false`. A pinned fact is never stale.
  - `fix` (needs `new_text`, 400 otherwise) → a new `active` fact with that text and the old fact's kind, scope and
    locus (not its anchors) that supersedes it; `new_fact` is that fact. 409 if the text is already a fact (the old
    fact is left alone).
  - `retire` → `retracted` with `status_note: "retired: <note>"` (or `"retired: stale"`).
  - `fix` and `retire` also remove `metadata.correction` from the old fact.
  - `move` (needs `scope`) → the fact moves to that level: `global`, `team:<key>` (404 if no such team), any
    `repo:<key>` (registered or not) or `personal` / `personal:<you>`. 400 with no `scope`, its own scope or any other
    scope. If its text is already a fact there, it is merged into that fact as on review `fix` (anchors move, it is
    `retracted` with `status_note: "merged into <id>"`, `merged_into` is that fact, activated if it was a candidate;
    409 if that fact is `retracted` or `superseded`); otherwise `merged_into` is `null`. The review `note` is the
    caller's note plus `moved <old> → <new>`.

Every fact carries `metadata` (`{}` by default). `metadata.asked: true` = a person asked for it to be remembered
(a flagged turn; see Worker). `metadata.correction: {text, episode_id, candidate_id, at}` = a person corrected an
answer that cited this fact (see Episodes and Worker): `text` is what they said (first 500 chars), `episode_id` where,
`candidate_id` the distilled candidate that replaces it (or `null`). Only an `active` fact is flagged, and the latest
flag wins. It is listed in the review queue's `flagged` until curated with `keep`, `fix` or `retire`.

Readable scopes for every call: `global`, all `repo:*` (or only `repo:<repo_key>` when given, plus the registered `also_repos`
where a call takes them), every `team:*` (whatever your teams, `repo_key` or not), and
your own `personal:<user>`. Other users' personal facts are never returned.

## Review (curators; members for their own personal candidates; workers get 403)

Shared-scope facts from members, and every distilled fact, start as `candidate` and are not recalled until a curator decides.
The queue only lists scopes the curator can read (never another user's personal facts).

A member reviews only their own distilled personal candidates (`personal:<own user>`): their queue lists just those
(`scope` and `origin` narrow it further) and `flagged` is always `[]`. On review a member may not send `scope` (400
"members cannot move a fact to another level"); another user's personal fact is 404 "no such fact", as if it weren't
there, and a shared fact (any other scope) is 403. Approve, fix and reject then work as below, within that personal scope.

- `GET /v1/review/queue?scope=&origin=&limit=20` — candidates, asked candidates first, then oldest (`scope` as stored, e.g. `repo:<key>`;
  `origin`: `authored | distilled | ingested`; `limit` ≤ 100). `{candidates, flagged, last_distill_at}`; each candidate is `{...fact, supersedes, anchors, similar, replaces}`:
  - `anchors[]` include `verify_status`; an anchor on an episode carries `episode_snippet`, ~300 chars of the episode
    around the quote (case-insensitive; the episode's start when the quote isn't found).
    It also carries `exchange: {assistant, user}`: the first `user:` turn containing the quote (whitespace-normalized,
    `user: ` removed) and the `assistant:` text turns between the previous user turn and it (tool calls and output
    skipped, prefixes removed, last 600 chars; `null` when there are none). `exchange` is `null` when the quote is in no
    user turn, and on anchors without an episode.
    And `source: {kind, author, where, at}` (`null` without an episode): the episode's `kind` and `created_at` (`at`),
    `author` its `metadata.author`, else its `user_id`, `null` when that is `asf-factory` or `operator` (the factory's name for a message sent through its API without one) or missing, and `where`:
    `factory_plan_note` (an `asf_dialog` whose `ref` has `:gate:`), `factory_chat` (`asf_dialog` with `:msg:`),
    `factory_run` (`asf_run`), `conversation` (`turn`, `session`), `commit`, else `other`.
  - `similar[]`: up to 3 `active` facts in the candidate's scope or `global` with cosine similarity ≥ 0.85, with
    `similarity`. Empty until the candidate is embedded.
  - `replaces`: the fact a distilled candidate says it corrects (its `metadata.replaces`, see Worker) as
    `{id, text, kind, scope, status}` with its status now, or `null`.
  - `flagged[]`: `active` facts with a `metadata.correction`, in readable scopes (`scope` applies, `origin` doesn't),
    newest flag first, up to `limit`. Each is `{...fact, correction, replacing}`: `correction` is the
    `metadata.correction`, `replacing` is `{id, text}` of its `candidate_id` while that is still a `candidate`, else
    `null`. Approving that candidate supersedes the fact, so it leaves `flagged`; rejecting it leaves the flag. Curate
    the fact (`keep`, `fix`, `retire`) to clear it.
  - `last_distill_at`: when the last `done` distill job finished (ISO timestamp), or `null` if none has.
- `POST /v1/facts/:id/review` `{action: approve|fix|reject, note?, new_text?, scope?}` → `{fact, merged_into}`. 404 no such fact,
  409 when it isn't a `candidate`. Every decision writes a `reviews` row (`new_text` on fix).
  - `approve` → `active` (and supersedes its target, see above). A candidate with no `supersedes` whose
    `metadata.replaces` is still `active` in its scope gets it as `supersedes`, and that fact is superseded. The same
    goes for a `fix` that isn't a merge; a merge ignores `replaces`.
  - `fix` (needs `new_text`) → text replaced and normalized, re-embedded by the worker, `active`. If the new text is
    already another fact in that scope, the candidate is merged instead: its anchors move to that fact, it is
    `retracted` with `status_note: "merged into <id>"`, and `merged_into` is that fact (activated if it was a
    candidate). 409 if that fact is `retracted` or `superseded`.
  - `scope` (approve or fix; 400 on reject) shares the candidate on approve: `global`, `team:<key>` or any `repo:<key>`
    (registered or not) moves it there, its own scope is no move. 404 for a team that doesn't exist, 400 for any other
    scope (a `personal:` one included). If its text is already a fact in that scope, it is merged into that fact as on `fix` (409 if that
    fact is `retracted` or `superseded`). The `replaces` and `supersedes` targets are still looked up in its old
    scope. The review `note` is the caller's note plus `moved <old> → <new>`.
  - `reject` → `retracted`, `status_note: "rejected: <note>"` (or `"rejected"`), `valid_to = now()`.

## Playbooks

A playbook is a short procedure for a class of task: when it applies, its steps and its pitfalls. Shared scopes only
(`global` or `repo:<key>`); everyone can read them, only a curator writes (members get 403).
`{id, scope, title, applies_paths, applies_words, steps, pitfalls, status: active|superseded|retracted, supersedes, author_user_id, created_at}`;
`steps` and `pitfalls` are `[{text, fact_ids}]` (the facts the item came from).

- `GET /v1/playbooks?scope=` → `{playbooks}`: active ones, newest first (`scope` as stored, e.g. `repo:<key>`).
- `GET /v1/playbooks/:id` → `{playbook}`, whatever its status. 404 no such playbook.
- `POST /v1/playbooks` `{scope, repo_key?, title, applies_paths?, applies_words?, steps?, pitfalls?}` → 201 `{playbook}`.
  `scope` is `global`, `repo` (with `repo_key`) or `repo:<key>`; `personal`, `team` or `team:<key>` → 400. `title` ≤ 200 chars; ≤ 20 globs,
  words, steps and pitfalls; each text ≤ 1000 chars. Globs: `**` = any folders, `*` = any characters except `/`,
  `?` = one character except `/`. Every `fact_ids` entry must be an existing fact, else 400 listing the unknown ids.
- `PUT /v1/playbooks/:id` (same fields, all optional) → `{playbook}`: a new active version with `supersedes` = the old
  one, which becomes `superseded`. Fields left out (scope too) keep the old values. 404 no such playbook; 409 when it
  isn't `active`.
- `DELETE /v1/playbooks/:id` → `{playbook}` now `retracted`. 404 no such playbook; 409 when it isn't `active`.

## Teams

A team is a group of people (each a `member` or a `reviewer`) and the repos it works on. Facts and playbooks may be
stored in `team:<key>` scope (facts written with `POST /v1/facts`; playbooks can't be yet, 400). Teams are an order of preference, not a wall: any token can
read any team's facts. Everyone can list teams; only a curator changes them (members get 403).
A team is `{key, name, created_at, members: [{user_id, role}], repos: [repo_key]}`, members and repos sorted.

- `GET /v1/teams` → `{teams}`, by key.
- `GET /v1/teams/mine` → `{teams: [{key, name, role}]}`: the teams the caller's user is in, by key.
- `POST /v1/teams` `{key, name}` → 201 `{team}`. `key` is 1–64 of `a-z 0-9 -` (400 otherwise); 409 if it exists.
- `DELETE /v1/teams/:key` → `{deleted: key}`. 409 while any fact or playbook (any status) has `scope = 'team:<key>'`,
  with the counts in `error`.
- `PUT /v1/teams/:key/members/:user_id` `{role: member|reviewer}` → `{team}`. Adds the member or changes their role.
  `user_id` need not have a token yet.
- `DELETE /v1/teams/:key/members/:user_id` → `{team}`. 404 if they aren't in the team.
- `PUT /v1/teams/:key/repos/:repo_key` → `{team}` (URL-encode the `/` in the key). 404 `{error: "unknown repo"}` if
  the repo isn't known (registered or seen). Idempotent.
- `DELETE /v1/teams/:key/repos/:repo_key` → `{team}`. 404 if the team doesn't list it.
- An unknown team is a 404 on every team route.

Order of preference: at equal relevance, recall, search and the brief rank a fact by its level: personal and
repository first, then the caller's own teams (those they're in, plus those that list the `repo_key` repo), then
organisation (`global`), then other teams. Each step down costs half an RRF rank-1 boost off the fused `score` (so a
`score` can be below 0), and the deeper list is re-sorted (ties: the `repo_key` repo's fact first). An other team's
fact that matches both the words and the meaning still beats an organisation fact that matches only the meaning.
The brief's `gotchas` stay newest first, with the level breaking only a tie; other teams' gotchas and facts are packed
last, into what the rest of the brief leaves of the budget, so they are dropped first. With no team at all, every read
ranks as it did before teams.

## Instances and tokens (curator only; members get 403)

An instance is one bearer token: `{id, name, user_id, role, created_at, last_seen_at, revoked_at, rotated_at}`. Only
the token's sha256 is stored and no route returns it; the token itself is in the response that creates or rotates it,
and nowhere else. `last_seen_at` is updated at most once a minute. Worker tokens get 403 here, like everywhere outside
`/v1/worker/*`.

- `GET /v1/instances` → `{instances}`, unrevoked, oldest first. `?revoked=true` includes revoked ones.
- `POST /v1/instances` `{name, user_id, role: member|curator|worker}` → 201 `{instance, token}`. All three are
  required (400 otherwise). 409 if the name is taken, by a revoked instance too.
- `POST /v1/instances/:id/revoke` → `{instance}`; the token stops working at once (401). 404 unknown id (or not a
  uuid); 409 if already revoked; 409 for the token you are calling with (rotate it instead).
- `POST /v1/instances/:id/rotate` → `{instance, token}`: a new token for the same instance (its episodes, facts and
  reviews stay attributed to it); the old token gets 401 at once. Rotating your own token is allowed. 404 unknown id;
  409 if revoked.

## Stats (curator only)

- `GET /v1/stats?days=30` — `days` 1–365 (400 otherwise); members get 403 `{error: "only a curator can see stats"}`.
  The window starts at midnight UTC `days - 1` days ago (`days=1` is today, UTC); days are UTC `YYYY-MM-DD`.

  ```
  {
    days, since,                                   // since: ISO timestamp of the window start
    facts: {
      by_status: {active: 12, candidate: 3, ...},  // all facts, not just the window
      by_origin: {authored: 9, distilled: 6, ...},
      by_scope:  {global: 4, "repo:<key>": 8, personal: 3},  // every personal:<user> folds into "personal"
      by_team:   {billing: 5, platform: 0},        // facts in team:<key>, every team (none yet: 0)
      per_day:   [{day, count}]                    // facts recorded in the window
    },
    cost:        [{day, job, calls, input_tokens, output_tokens, cost_usd}],  // llm_calls per day and job
    cost_totals: [{job, calls, input_tokens, output_tokens, cost_usd}],       // per job over the window
    workers:     [{id, name, last_seen_at}],        // unrevoked worker tokens
    backlog:     {candidates, oldest_candidate_at, distill_queued, oldest_queued_at}
  }
  ```

  `cost_usd` is a number (`est_cost_usd` summed; embed calls are 0). Days with no rows are absent.

  `episode_id=<uuid>` (400 if not a uuid) adds `calls: [{id, job, model, input_tokens, output_tokens, cached_tokens,
  cost_usd, duration_ms, created_at}]`, that episode's `llm_calls` rows oldest first, regardless of `days` (e.g. the
  cost of distilling one session). Without it the response has no `calls`.

## Settings

Values are stored AES-256-GCM encrypted under `HIVE_SECRET_KEY` (or `HIVE_SECRET_KEY_FILE`; 64 hex chars, a
malformed key stops the service at startup) and are never returned or logged.

- `PUT /v1/settings/agent-credential` `{credential}` (1–4096 chars) — curator (403 otherwise). The fact agent's
  credential, e.g. a `claude setup-token` OAuth token. Replaces any earlier one. `204`; `503 {error: "HIVE_SECRET_KEY is not set"}`
  without a key. A lost or changed key only means setting the credential again.
- `PUT /v1/settings/review-digest` — curator (403 otherwise); `503` without a key. The daily review digest:
  `{enabled, time?, timezone?, dashboard_url, email?: {smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass?, from, to},
  telegram?: {bot_token?, chat_id}}`. `time` is `HH:MM` 00:00–23:59 (default `18:00`), `timezone` an IANA name
  (default `America/Chicago`), `dashboard_url` an http(s) URL, `smtp_port` 1–65535, `from` and each of `to` (1–10)
  an email address. Leaving out `email` or `telegram` turns that channel off. Leaving out `smtp_pass` or `bot_token`
  keeps the stored one (400 if none is stored). Replaces the whole config; the digest is built for the curator who
  saved it. `204`; `400 {error}` on bad input, including any property not listed here.
- `GET /v1/settings` — curator or member. `{agent_credential: {present, set_at}, review_digest}` (`set_at` null when
  not set). `review_digest` is `{enabled, time, timezone, dashboard_url, channels: {email: {smtp_host, smtp_port,
  smtp_secure, smtp_user, from, to} | null, telegram: {chat_id} | null}, last_sent_at, last_item_count, last_error}` for a curator, and null for members, without
  a key, or when not set (or saved under another key). `last_*` describe the latest digest (null before the first);
  `last_error` is e.g. `"email: …; telegram: …"`. The SMTP password and bot token are never returned.
- `POST /v1/review-digest/test` — curator (403 otherwise); `503` without a key. Sends the review digest now, as it
  would read today (new = asked since local midnight), on every configured channel. `409 {error}` when the digest isn't
  configured (or was saved under another key) or has neither channel. `200 {email?, telegram?}`, a key per configured
  channel: `{status: "sent", error: null}` or `{status: "failed", error}`. Each channel is tried up to 3 times (1 s, then
  2 s apart, 10 s timeout each) on its own, so one failing doesn't stop the other. Errors never include the SMTP password
  or bot token. Nothing is recorded: `last_*` and the daily digest are unaffected. Telegram goes to
  `HIVE_TELEGRAM_API_URL` (default `https://api.telegram.org`).
- The daily digest: while enabled with a channel (and with a key), the service checks every minute and sends the
  first time the local clock in `timezone` reads `time` or later, once per local date: one `review_digests` row per
  date, so restarts, several replicas and DST changes don't send twice, and a restart later that day still sends. A
  missed day is not caught up the next morning. The digest lists the whole review queue; new = asked since the
  latest digest sent on an earlier day (or since local midnight when there is none). An empty queue sends nothing (`last_item_count` 0). A channel that fails is tried once
  per send and resent alone 1, 5 and 15 minutes later (4 sends at most, same day only); `last_error` shows the failure
  until a resend succeeds.

## Webhooks (curator only; members get 403)

Every fact change (remember, review, retract, distill, verify) queues a delivery to each active webhook subscribed
to its event, in the same transaction as the change:

- `fact.recorded` — a fact was inserted (any status, including candidates);
- `fact.activated` — a fact became active (inserted active, e.g. by a curator, or approved/fixed);
- `fact.retracted` / `fact.superseded` — a fact's status changed to that.

Personal-scope facts never fire. Each delivery is `POST <url>` with `Content-Type: application/json`, body
`{id, event, occurred_at, fact:{id, text, kind, scope, origin, status, status_note, supersedes}}` (the fact as the
transaction left it) and headers `X-Hive-Event`, `X-Hive-Delivery` (= body `id`) and `X-Hive-Signature: sha256=<hex>`,
the HMAC-SHA256 of the raw body under the webhook's secret. Any 2xx within 10 s is delivered; otherwise it is retried
after `HIVE_WEBHOOK_BACKOFF_SECONDS`·2^(n−1) (default 30 s, capped at 1 h), and after `HIVE_WEBHOOK_MAX_ATTEMPTS`
(default 6) it is `failed` and the webhook gets `failing_since` + `last_error`, cleared by its next 2xx. A failing
webhook keeps receiving new events. An inactive one queues nothing: events while it is off are dropped, and
deliveries queued before it was switched off wait and are sent once it is re-activated.

Secrets are stored encrypted under `HIVE_SECRET_KEY`; every endpoint answers `503 {error: "HIVE_SECRET_KEY is not set"}`
without one. A webhook is `{id, url, events, active, created_at, created_by_user_id, failing_since, last_error}`.

- `POST /v1/webhooks` `{url, events?, active?, secret?}` → `201 {webhook, secret}`. `url` must be http(s); `events`
  defaults to all four; `secret` (16–256 chars) is generated (64 hex) when omitted. The secret is only ever returned here.
- `GET /v1/webhooks` → `{webhooks: [...]}`, oldest first.
- `GET /v1/webhooks/:id` → `{webhook, deliveries: [{id, event, status: queued|delivered|failed, attempts,
  next_attempt_at, last_error, created_at, delivered_at}]}` (last 20, newest first). 404 no such webhook.
- `PATCH /v1/webhooks/:id` `{url?, events?, active?, secret?}` (at least one) → `{webhook}`. 404 as above.
- `DELETE /v1/webhooks/:id` → `204`, with its deliveries. 404 as above.

## Worker (worker tokens only; members and curators get 403)

The fact-agent container distills `session` and `asf_dialog` episodes into candidate facts. Every such episode enqueues
one distill job on insert, at priority 0 (`asf_run` episodes don't; `asf_run` jobs queued before migration 0009 may still
be handed out). A `turn` episode enqueues one only when it is flagged (`metadata.remember_request: true`), at priority 1:
a remember job. A claim leases the job for `HIVE_DISTILL_LEASE_SECONDS` (default 600);
an expired lease puts it back in the queue, and after 3 attempts (expired or failed) it is `failed` for good.

- `POST /v1/worker/distill/claim` → `200 {job:{id, attempts, lease_until}, episode:{id, kind, repo_key, content,
  remember_request, personal_scope, mentioned_repos}, related:[{id, text, kind, scope}], prompt_version, credential}`, highest priority first, then oldest.
  `mentioned_repos` is up to 3 other repo keys a `session` or plain (not remember) `turn` names in its distill view
  (`[]` on any other job), most mentions first, ties by the earliest, the episode's own `repo_key` left out; its facts
  may also take `repo:<key>` for each. No model call: a git remote (`git@host:path`, `ssh://`, `git://`, or a URL
  ending `.git`); a GitHub web URL, keyed by its first two path segments (issue, pull request and file links count);
  another web URL only when its host and path start with a known repo key (as `GET /v1/repo-keys`); a known key
  written out in full; `owner/name#123` when exactly one known key ends in `/owner/name`; a known repo's last path
  segment as a whole word (any case), when no other known repo shares it, it is at least 5 characters and it appears
  at least twice. A repo the Hive has never seen counts from its URL alone.
  `related` is up to 8 `active` facts in the episode's scopes (`global`, `repo:<repo_key>`, `personal:<episode user>`,
  `repo:<key>` for each of `mentioned_repos`)
  that a distilled fact may replace: with an episode embedding, the embedded facts closest by cosine; without one, the
  facts sharing a word with the episode (OR-ed keyword query of the fact's text), best `ts_rank` first. Their ids are
  kept on the job. Always `[]` on a remember job and an `asf_run` job.
  `remember_request` is true on a remember job; `personal_scope` is then `personal:<episode user>` (else `null`), a
  scope its facts may also take. `content` is the distill view, not the whole episode: every `user: ` turn and
  `tool(clarify): ` line in full, each after the last `assistant: ` text since the previous kept piece (clipped to
  its last 2,000 chars, marked `[…]`), with tool calls, other tool output and other assistant text replaced by a `…` line.
  A remember job and an `asf_run` job get the whole content. Quotes are still checked against the whole episode.
  A `session` job whose user turns are all plain questions (or that has none) is skipped, not handed out: it is `done`
  with `result: {created: [], anchored: [], skipped: "questions only"}` and no `llm_calls` row, and the next job is
  claimed instead. A plain question is a `user: ` turn ending in `?` that contains none of (any case) `instead`,
  `actually`, `rather`, `don't`, `do not`, `never`, `always`, `from now on`, `let's`, `should be`, `must`, `i want`,
  `i'd like`, `please`, `remember`, `no,`, `not `; a clarify answer never is. `asf_dialog` and remember jobs are never
  skipped. Long-polls up to 25 s (re-checks every second, woken at once by a new episode), then `204`.
  `503 {error: "agent credential not set"}` (nothing claimed) when no credential is stored or `HIVE_SECRET_KEY` is unset.
- `POST /v1/worker/distill/:id/complete` `{facts:[{text, kind, scope, quote, locus?, replaces?}] (≤ 20), usage:{model, input_tokens,
  output_tokens, cache_read_tokens, cost_usd, duration_ms}}` → `{result:{prompt_version, created:[ids], anchored:[ids], dropped:[{text, reason}],
  dropped_non_user_quote}}`. Dropped, checked in this order: `quote_not_in_episode` (the quote, whitespace collapsed,
  isn't in the episode), `non_user_quote` (it is, but not inside a user turn: a turn starts at a line beginning
  `user: ` and ends before the next line starting with `user: `, `assistant` or `tool(`, and each `"user_response"`
  value (still JSON-escaped, as it appears in the episode) on a line starting `tool(clarify): ` is a user turn of its own; checked on `session` and
  `asf_dialog` jobs, not on a remember job or an `asf_run` job), and `scope_not_allowed` (only `global`, `repo:<episode repo_key>`, `personal:<episode user>`, and `repo:<key>` for
  each repo the episode names, worked out again here as for the claim's `mentioned_repos`; the body carries no list).
  `dropped_non_user_quote` counts the `non_user_quote` drops (always present, 0 when none). A fact with the same text as an existing one, or
  cosine > 0.92 to a candidate/active fact in its scope (when embeddings are on), or anchored on the same quote (whitespace
  collapsed) as a candidate, active or retracted (not superseded) fact in its scope with cosine ≥ 0.80 to it (with no embedding on either side: when the
  exchange matches, the same user turn after the same assistant text or clarify question, or none on both sides), gets an
  `{episode_id, quote, repo_key}` anchor instead of a new row (on `session`, `asf_dialog` and remember jobs alike); the rest become `origin: distilled`, `status: candidate` facts authored by the episode's
  user, with that anchor. Such a new candidate keeps `replaces` (≤ 100 chars) as `metadata.replaces` only when it is an id
  the claim sent in `related` and that fact is in the candidate's scope; otherwise (and on an anchored fact or a remember
  job) it is dropped without a word. A new candidate at a repo the episode names gets `metadata.scope_reason: "mentioned"`,
  which the review queue returns with it. A retracted fact matched by its quote gains the anchor and stays retracted, so a rejected
  fact isn't sent back for review. When the fact a new candidate `replaces` was cited before the person said it, that
  fact is flagged as corrected (`metadata.correction` with `candidate_id` = the candidate, `text` = the user turn
  holding the quote, `user: ` removed), in the same transaction: on a `session` or `asf_dialog`, `[hive:<its first 8
  id chars>` (any case) appears in the content before that user turn; on a `turn`, the previous `turn` of the same
  session by the same instance has it in `metadata.cited`. Writes one `llm_calls` row (`job: distill`); the job is `done` with `result` stored.
  A remember job records what the user asked for. Its window runs from the previous `turn` episode of the same session
  by the same instance (or 15 minutes back, without one) to the flagged turn; that instance's candidate/active facts
  from the window are embedded first if they aren't yet. A fact matching an existing one (same text, cosine > 0.92, or the same quote as above;
  with no vector for it, that instance's window fact in the same scope, one not yet anchored by this job first) gets the
  anchor and `metadata.asked: true`. The rest become `origin: authored` facts by the episode's instance, with
  `metadata.asked: true` and the status a `POST /v1/facts` from it would get (a curator's shared fact is `active` with a
  self-approve review).
  404 no such job, 409 when the caller doesn't hold the claim.
- `POST /v1/worker/distill/:id/fail` `{error}` → `{job:{id, status, attempts, error}}`: back to `queued`, or `failed`
  after the 3rd attempt. 404 / 409 as above.

## Episodes (raw evidence)

- `POST /v1/episodes` `{kind: turn|session|asf_run|asf_dialog, session_id?, content, repo_key?, ref?, metadata?}` →
  `201 {episode:{id, created_at}, deduped:false}`. Up to 5 MB (whole-session transcripts). `session_id` is required
  for `turn` and `session` (400 without it). `metadata.remember_request: true` on a `turn` flags it: the user asked
  for something in it to be remembered, and it is distilled before any other queued job (see Worker).
  `metadata.cited` on a `turn` lists the fact ids its answer cited as `[hive:<id>]` (the plugin sends it): an array of
  at most 20 strings of 8–36 hex digits or `-` (400 otherwise, nothing stored). After the turn is stored, each prefix
  (case-insensitive) that names exactly one `active` fact you can read, in any repo, adds 1 to that fact's
  `cite_count` and sets `last_used_at`, once per fact per turn; an ambiguous or unknown prefix is ignored. A failure
  here is logged and the turn still gets its 201.
  `metadata.correction: true` on a `turn` (a boolean, 400 otherwise; the plugin sends it) says the person corrected the
  answer before it. After the turn is stored, each `metadata.cited` prefix of the previous `turn` of the same session
  by the same instance that names exactly one `active` fact you can read (as above) is flagged as corrected
  (`metadata.correction` with `candidate_id: null` and `text` = this turn's first `user: ` turn, prefix removed). A
  failure here is logged and the turn still gets its 201.
  A `repo_key` makes that repo **known** (see Repos: a `seen` row, `seen_via: asf` for `asf_run` / `asf_dialog`,
  `agent` for `turn` / `session`) the first time it is written; no registration needed. When a repo already exists
  under the same key in another letter case (`gh/Acme/Api` vs `gh/acme/api`), the episode is stored under the existing
  key. A `turn` or `session` whose `repo_key` isn't repo-key shaped is stored as sent and makes no repo.
  `asf_run` is a software-factory run record: the approved plan plus the review of the finished work, sent once its PR
  is merged. It is not distilled; it is found by `history` search and listed in briefs. It needs `repo_key` (repo-key
  shaped, like `gh/owner/name`: `400 invalid repo_key` otherwise), a non-empty `ref` (the run id), at most 200 KiB of content in
  UTF-8 bytes (`413` over that), and `metadata: {merged_at, pr_url?, title?, paths?}`: `merged_at` an ISO time
  (`400 asf_run needs metadata.merged_at` without it, 400 if unparseable), `pr_url` and `title` strings, `paths` the
  repo-relative files the run changed (strings, at most 500). It is keyed by `(repo_key, ref)`: posting the same run
  again returns `200 {episode, deduped:true}` with the stored episode; its metadata is replaced by the new one (last
  write wins), its content stays as first posted.
  `asf_dialog` is what a person said to the software factory: their note on a plan at a gate, or their answer to a
  question it asked, after the factory's text (`assistant: ...` then `user: ...`). It is distilled like a session (a
  priority-0 job on insert; a fact must quote a `user:` line), found by `history` search, and not listed in briefs.
  It needs `repo_key` (repo-key shaped: `400 invalid repo_key` otherwise), a non-blank `ref` (which run and gate or
  question; any string), content with a line starting `user: `, and `metadata.author` (a non-empty string: who wrote
  the note); 400 otherwise, `413` over 200 KiB of UTF-8 content. `session_id` is optional. It is keyed by
  `(repo_key, ref)`: posting it again returns `200 {episode, deduped:true}` with the stored episode and changes
  nothing (content and metadata stay as first posted, no second job).

## Recall and search (hot path: SQL + one local query embedding, no LLM)

- `GET /v1/recall?q=&repo_key=&k=10&min_sim=&changed=` — active facts only. `{mode: hybrid|keyword, facts:[{...fact, anchors, verify, score, matched:[keyword|meaning], similarity, near_changes?}]}`.
  `verify` is the worst status among the fact's anchors (`missing` > `drifted` > `unverifiable_here` > `verified`; null = never checked).
  `changed` = comma-separated repo-relative paths you're working on (the plugin sends `git status`): facts whose
  `locus` or anchor paths are those files (or a directory containing them) get one extra RRF rank-1 boost and `near_changes: true`.
  `min_sim` is a strict gate (the plugin's prefetch uses 0.62): every hit, keyword matches included, must have
  cosine similarity ≥ `min_sim` to the question. Rows not embedded yet can't be judged and are kept.
  Keyword hits on embedded rows now report their `similarity` too.
  Each returned fact gets `use_count + 1` and `last_used_at = now()` (best effort: a failure is logged, the answer is
  unchanged). `/v1/search` does not count.
  `also_repos` = comma list of up to 3 other repo keys to read too, for a task that spans repos (more → 400). Trimmed;
  duplicates and `repo_key` itself are dropped. Registered ones add their `repo:` scope; the rest come back in
  `unknown_repos` and aren't read (an unregistered repo's facts included). On a score tie the `repo_key` repo's fact
  goes first. Only with `repo_key` (without it every repo is readable and `also_repos` is ignored). The answer has
  `unknown_repos: [...]` only when `also_repos` is sent.
  With teams, facts are ranked in the order of preference (see Teams).
- `GET /v1/search?q=&source=all|fact,conversation,history,commit,doc&repo_key=&also_repos=&k=20&include_candidates=false` —
  `{mode, facts:[...], results:[{source, id, snippet, score, matched, similarity, session_id | path+line_start+line_end+sha+remote_url | ref+subject | ref+title+pr_url+merged_at | ref+author, ...}]}`.
  Doc hits' `sha` is the commit the repo was last ingested at (usable in a blob link); commit hits' `subject` is the message's first line.
  `conversation` = turn episodes, only YOUR user's. `history` = YOUR user's session episodes plus every `asf_run` and
  `asf_dialog` episode: factory runs and what people said to the factory are repo history like a commit, not a private
  conversation, and every token can already read every `repo:` scope. `asf_run` hits also carry the run's `title`,
  `pr_url` and `merged_at` (null when not sent); `asf_dialog` hits carry `ref` and `author` (`metadata.author`).
  `commit` and `doc` are shared: commit messages and document chunks of registered repos (`repo_key` narrows to one).
  `also_repos` works as for `/v1/recall` and widens `fact`, `commit` and `doc` to those repos too (not `history`,
  which isn't narrowed by repo anyway); `unknown_repos` likewise. `facts` are ranked as for `/v1/recall`, teams included.

## Brief (hot path: SQL + one local query embedding, no LLM)

- `POST /v1/brief` `{task, repo_key, changed_paths?: string[] (≤200), budget_tokens?: 100–4000 (600), also_repos?: string[] (≤3)}` — what to know before
  starting a task in a repo. `{repo_key, repo_indexed, mode, terms, budget_tokens, tokens:{playbook, gotchas, facts, locations, runs, tests, total},
  dropped:{playbook, gotchas, facts, locations, runs, tests}, playbook:[...], gotchas:[...], facts:[...], locations:[...], runs:[...], tests:[...]}`.
  - `playbook` `[{id, title, scope, steps, pitfalls}]`, 0 or 1: the active playbook in `global` or `repo:<repo_key>` that
    fits best: most `changed_paths` matching its `applies_paths`, then most of its `applies_words` in the task (whole
    words, any case), then the repo's own over a global one, then the newest. None when nothing matches. Cut to 300
    tokens by dropping steps from the end, then pitfalls.
  - `terms`: the task's words as Postgres' `english` config sees them (stopwords dropped, stemmed), 3+ chars.
  - `facts` `[{id, text, kind, scope, locus, verify, near_changes?, standing?}]`: first the repo's standing rules, each
    with `standing: true`: up to 5 `active` facts of kind `convention` in `repo:<repo_key>`, the caller's own teams or
    `global` (never another repo's, `also_repos` included, another team's or a personal one), whatever the task says (no
    similarity floor, no word match). Pinned first, then newest `recorded_at`; on a tie the repo's, then a team's, then
    `global`. Then the rest, like `/v1/recall` with `k=5`, `min_sim=0.62` (the prefetch gate) and
    `changed=changed_paths` (locus boost); a standing rule it also finds is listed once, as a standing rule, and doesn't
    take one of the 5. With no standing rules the answer is what it was before them.
  - `locations` `[{ref, path, source: doc|path}]`, up to 8, one per file: document passages (`ref` = `path:start-end`)
    alternating with tracked files whose path contains the most `terms` (a term in the file name counts double).
  - `runs` `[{ref, title, pr_url, merged_at, snippet}]`, up to 3: the repo's `asf_run` records with a `merged_at` whose
    `metadata.paths` overlap the locations or `changed_paths` (a file, or a directory containing it), or whose text
    matches the task's words. Ranked: most of those paths touched, then a word match, then the newest `merged_at` (so a
    newer run on the same files wins). `snippet` is the run's text around the task's words (its start if none match).
  - `tests` `[{path, near, why: name|folder|sibling}]`, up to 5: tracked files matching `test|spec`, ranked: the file name
    contains a location's name (minus extension), then in the location's folder or below it, then in a folder next to it.
  - `gotchas`: active `gotcha` facts you can read whose `locus` or anchor paths overlap the locations or `changed_paths`
    (a file, or a directory containing it). A fact listed here is not repeated under `facts`.
  - Budget: each item costs `ceil(JSON length / 4)` tokens. Standing rules are packed first, in order, until one doesn't
    fit (with `also_repos`, into the main repo's share); it and the ones after it are counted in `dropped.facts`. Their
    tokens are in `tokens.facts`. The other items get what's left, taken round-robin in the order playbook → gotchas →
    facts → locations → runs → tests, and one that doesn't fit is skipped and counted in `dropped`.
  - A repo that isn't indexed still answers 200, with `repo_indexed: false` and no `locations` or `tests`: a repo the
    Hive doesn't know at all gets only `facts`; a seen repo (known, not indexed) gets its `facts`, `gotchas` and `runs`.
    `repo_indexed` is `true` only for a repo registered by path or URL. Code paths come from
    `repo_files` (every tracked file of the default branch except `node_modules`, `vendor`, `dist`, ...), filled by ingest;
    repos ingested before this existed get it on their next ingest.
  - `also_repos`: other repos to read too, cleaned and checked as for `/v1/recall`. `facts` and `gotchas` read their
    scopes too (a main-repo fact wins a score tie); `playbook` considers theirs, ranked after the repo's own and before a
    global one; their `locations` and `runs` (same caps, each repo's own) follow the main repo's. `tests` stay the main
    repo's. `facts` are the main repo's own top 5 (`global` and personal included) plus the merged top 5's others. Budget:
    the main repo's items (its playbook if the pick is in `repo:<repo_key>` or `global`; gotchas not in an extra repo's
    scope; its facts, locations, runs and tests) are packed first into `BRIEF_MAIN_SHARE` (60%) of `budget_tokens`; then
    the main repo's leftovers followed by the extra repos' items share what's left. Each section lists the main repo's
    items first. Only when `also_repos` is sent, each location and run gets its
    `repo_key` and the answer gets `unknown_repos: [...]` (keys the Hive doesn't know, not even as seen, so weren't read).
  - With teams, `facts`, `gotchas` and the budget follow the order of preference (see Teams).
  - Each fact in the answer's `gotchas` and `facts` (after the budget) gets `use_count + 1` and `last_used_at = now()`,
    like `/v1/recall`, except a standing rule the similarity search didn't find too (else every convention would look
    used on every brief, and never show as out of date).

## MCP (`/mcp`, for Claude Code and other MCP clients)

- `POST /mcp` — [MCP](https://modelcontextprotocol.io) over streamable HTTP, stateless: every request stands alone
  (no `Mcp-Session-Id`, no SSE stream; answers are JSON). Same `Authorization: Bearer <HIVE_TOKEN>` and roles as `/v1`:
  401 without a valid token, 403 for a worker token. `GET` and `DELETE /mcp` are 405. Set up: [CLAUDE_CODE.md](CLAUDE_CODE.md).
- The server's instructions tell the model to call `hive_brief` once at the start of a task in a repository and
  `hive_recall` before re-deriving something the team may already know.
- The tools call the same code as the `/v1` routes, so scopes, the status rule and use counts are the same. Answers are
  compact text in the plugin's format: one line per fact, `- [hive:<id8>] text (scope, kind)` (`personal` for your own
  personal facts), and the descriptions tell the model to cite the tag.
- Repository: the server can't see the caller's checkout, so tools take `remote_url` (`git remote get-url origin`),
  turned into a repo key with the plugin's rule (`git@github.com:o/r.git` → `gh/o/r`, other hosts → `<host>/<path>`), or
  `repo_key`, which wins when both are sent. An unparseable `remote_url`, a repo that isn't registered, or an
  `also_repos` entry that isn't registered is a `Note:` line in the answer, not an error.

| Tool | Arguments | Same as |
|---|---|---|
| `hive_brief` | `task`, `remote_url` \| `repo_key`, `also_repos?` (≤3) | `POST /v1/brief` with `budget_tokens` 600, no `changed_paths`. No repo → `isError`. |
| `hive_recall` | `q`, `remote_url?` \| `repo_key?`, `also_repos?`, `k?` (10, ≤50) | `GET /v1/recall`. No repo → every repo. |
| `hive_search` | `q`, `remote_url?` \| `repo_key?`, `also_repos?`, `source?` (all), `k?` (10, ≤100) | `GET /v1/search`: with a repo, facts, docs and commits of that repo plus `also_repos`; no repo → every repo. |
| `hive_remember` | `text`, `kind`, `scope` (repo\|global\|personal), `remote_url?` \| `repo_key?` | `POST /v1/facts`: a member's repo/global fact is a candidate until a curator approves it; personal is active at once. Answers the id8, status and a note. `scope=repo` without a repo → `isError`. |
| `hive_status` | none | `GET /v1/status`. |

## Repos (ingest + verify)

A repo is **known** the first time something writes about it: a factory record (`asf_run`, `asf_dialog`), an agent's
`turn` or `session` with a `repo_key`, a fact written to `repo:<key>` (`POST /v1/facts`, MCP `hive_remember`, a
distilled candidate), or a curator approving or moving a fact there. That makes a `seen` row (`source: "seen"`,
`seen_via: asf | agent | fact | curator`, `registered_at` = first seen) with no checkout: its facts and records are
stored, searched and handed out as for any repo, `also_repos` reads it, a team can list it, but ingest and the sync
skip it, verify reports its code anchors as `unverifiable_here` (never `missing`, so nothing is retracted for them),
and briefs say `repo_indexed: false`. Reads (brief, recall, search, the MCP read tools) never make a repo known. A key
that isn't repo-key shaped makes no row (the fact or turn is still stored); a key that differs from a known one only in
letter case is written under the known key (a fact only once it is stored: a refused one makes no row), and a read
under it reads the known key (a brief answers with that `repo_key`; `also_repos` drops a twin of the main repo or of
another entry). With twins in the table, a repo registered by path or URL wins over a seen one, then the oldest. GitLab: the factory keys a repo `gl/<group>/<repo>` while the plugin and
`remote_url` key it `<host>/<path>`, so one GitLab repo can have two rows; each is indexed on its own (no alias).

A repo is **indexed** once registered, one of two ways (`source`): by **path**, read through a read-only mount
(`HIVE_REPOS_HOST_ROOT`, default `~/dev`, at `/repos`), or by **URL**, which the hive clones into its own
`hive-clones` volume (`HIVE_CLONES_ROOT`, `/data/repos`) and fetches before every ingest. Use a URL on a host with no
checkout (a cloud box).

- `POST /v1/repos` — curator. One of:
  - `{path, key?}`: a git repo by its host path (or a path relative to the root). `key` defaults from `origin`
    (`github.com/o/r` → `gh/o/r`, same rule as the plugin). Re-registering a path repo updates it, and a seen repo becomes a path repo in place (`200`; new is `201`).
  - `{url, key?, token?}`: `url` must be `https://github.com/<owner>/<repo>` (optionally `.git`); ssh, scp-style,
    `http:`, `file:` and other hosts are `400`. `key` defaults to `gh/<owner>/<repo>`. `token` (a fine-grained,
    read-only PAT, for private repos) is stored encrypted under `HIVE_SECRET_KEY` and is write-only: no answer, log or
    file in the clone ever contains it. Clones the default branch (a failed clone leaves nothing behind and answers
    `400` with `repository not found`, `authentication failed: ...` or `network: ...`), then `201`. A seen repo
    becomes a URL repo in place.
  - Registering a key that is already known in another letter case keeps the known key (and its row).
  - `409` if the key is already registered in the other form, or (for a URL) by path or URL at all. `503` if a `token` is sent and
    `HIVE_SECRET_KEY` is not set. Request bodies are never logged.
- `PUT /v1/repos/:key/token` `{token}` — curator. Replace a URL repo's token (URL-encode the `/` in the key). `400` for a
  path repo, `404` for an unknown key, `503` without `HIVE_SECRET_KEY`. Answers `{repo: {key, has_token: true}}`.
- `DELETE /v1/repos/:key` — curator. Unregister: the repo row, its indexed docs and chunks, and its team links go, in one
  transaction; facts and episodes stay. A URL repo's clone directory is removed too (only if it is inside
  `HIVE_CLONES_ROOT`); a path repo's directory is never touched. A seen repo has only its row (and team links) to go;
  the next write about it makes it known again. `404` for an unknown key.
- `GET /v1/repos` — every repo with `source` (`path | url | seen`), `seen_via` (seen repos; `null` otherwise),
  `registered_at` (for a seen repo, when it was first seen), `url`
  (URL repos), `has_token`, `last_fetched_at`, `host_path` (path repos; `null` for URL and seen repos), last ingested
  sha/time, `ingest_summary`, `ingest_error`, counts of indexed docs, chunks and commits, `facts_active` and
  `facts_candidate` (facts in `repo:<key>`), `records` (its `asf_run` and `asf_dialog` episodes), and `anchors: {verified, drifted, missing, unverifiable_here, unverified}`:
  the anchors of active + candidate facts in that repo (by the anchor's `repo_key`, else the fact's `repo:` scope), by verify status.
- `GET /v1/repo-keys` — members and curators. `{repo_keys}`: the keys of repos registered by path or URL, every `repo:<key>`
  scope of an `active` or `candidate` fact (retracted and superseded facts don't count), and seen repos that hold a
  factory record (`asf_run` or `asf_dialog`), once each, in byte order. A seen repo with only retracted facts and no
  factory record is left out, so throwaway test repos don't fill the pickers.
- `GET /v1/repos/files?key=` — every document considered, with `status` (`indexed | empty | skipped | error`)
  and why (`no text layer (scanned PDF?)`, `too large`, ...).
- `POST /v1/repos/ingest` `{key}` — curator. Ingest now, then verify that repo; returns both summaries. `409` if
  one is already running. Also runs for every repo every `HIVE_REPO_SYNC_MINUTES` (15; 0 = on demand only).
  For a URL repo it first fetches `origin` and resets the clone to the default branch, then sets `last_fetched_at`.
  If the fetch fails, `ingest_error` says why (`authentication failed: the token was refused or expired, or the repository doesn't exist` with a token, `repository not found, or it is private: add a read-only access token` without one; GitHub answers a missing repo like a private one,
  `repository not found`, `network: <reason>`), ingest and verify are skipped and the last good index stays; this
  route answers `400`, and a timer pass logs it and goes on to the next repo.
- `POST /v1/jobs/verify` `{repo_key?}` — curator. Re-check anchors now.

**Ingest** reads the committed state of the repo's **default branch**, never the working tree or the branch the
checkout is on: `origin/HEAD`, else `origin/main` / `origin/master` (as last fetched; the hive never fetches a path
repo, and fetches a URL repo's clone before every ingest),
else local `main` / `master`, else the checkout's `HEAD`. That branch is stored as `default_branch`, its tip as
`last_ingested_sha`, so doc links point at a commit the remote has. Incremental: files whose blob is
unchanged are skipped; deleted files' chunks are removed; only commits after the last ingested tip are read
(first run: the last `HIVE_MAX_COMMITS`, 2000). Documents: Markdown anywhere, `.txt/.rst` at the root or in a
`docs/` folder, and PDF / Word / PowerPoint (with speaker notes) / Excel at the root or in a `docs/` folder;
never `node_modules`, `vendor`, `dist`, etc. PDF via `pdftotext`; Office files are unzipped and their XML text
read directly (no Office needed). Chunks are ~1500 chars, split at headings and paragraphs, with line ranges.

**Verify** re-reads each anchor's file in the working tree (for a path repo, what you see now; for a URL repo, the
clone, reset to the committed default branch, never anyone's unsaved edits) and looks for its quote:
`verified` (found; if it moved, `verify_note` says from where to where and `found_line` is updated),
`drifted` (not verbatim, but a ≥60% similar passage is there: the source was edited), `missing` (file deleted
or nothing similar), `unverifiable_here` (repo not registered or only seen, or nothing to check). Quotes from conversations
are checked against their episode. A file that looks deleted is re-checked after 1 s (git checkout deletes
then rewrites). An `ingested` fact is retracted only when all its file anchors are missing on two passes in a
row; authored facts are never retracted by verify, they're flagged for a person.

How ranking works:
- **Keyword:** Postgres English stemming, words OR-ed (a question matches facts containing some of its words), ranked by `ts_rank_cd`.
- **Meaning:** cosine similarity on 768-d `nomic-embed-text` vectors (HNSW index); hits below `HIVE_VECTOR_MIN_SIM` (0.55) are dropped.
- **Fusion:** reciprocal rank fusion (k=60) of the two lists.
- If Ollama is unreachable, `mode` is `keyword` and results still come back. Rows not yet embedded are keyword-findable.
