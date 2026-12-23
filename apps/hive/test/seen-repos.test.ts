import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createInstance, type Instance } from "../src/auth.js";
import { createRepoSync, type RepoSync } from "../src/jobs/repo-sync.js";
import { verifyAnchors } from "../src/jobs/verify.js";
import { cloneRepo } from "../src/git.js";
import { ensureRepoKnown } from "../src/repo-known.js";
import { resolveAlsoRepos } from "../src/scope.js";
import { FakeEmbedder } from "./fake-embedder.js";
import { freshDb } from "./helpers.js";
import { makeRepo, sh } from "./repo-fixtures.js";

/** bennybrau/hive#29: a repo becomes known (a `seen` row) the first time something writes about it. */
const SECRET = randomBytes(32);
const SEEN = "gh/acme/api";
const RUN = "# Plan\nAdd a nightly export of invoices.\n\n# Review\nExports run from the replica, never the primary.";
const META = { merged_at: "2026-11-01T12:00:00Z", title: "Nightly invoice export", paths: ["src/export.ts"] };
const DIALOG = "assistant: Here is the plan.\nuser: Exports must run from the replica, never the primary.";

type Who = { instance: Instance; token: string };
let pool: pg.Pool;
let app: FastifyInstance;
let sync: RepoSync;
let curator: Who;
let alice: Who;
let worker: Who;
let src: ReturnType<typeof makeRepo>;
let clonesRoot: string;

const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const inject = (token: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, headers: auth(token), ...(payload ? { payload } : {}) });
const episode = (token: string, payload: Record<string, unknown>) => inject(token, "POST", "/v1/episodes", payload);
const asfRun = (extra: Record<string, unknown> = {}) =>
  episode(curator.token, { kind: "asf_run", repo_key: SEEN, ref: "run_1", content: RUN, metadata: META, ...extra });
const asfDialog = (extra: Record<string, unknown> = {}) =>
  episode(curator.token, { kind: "asf_dialog", repo_key: SEEN, ref: "run_1/gate", content: DIALOG, metadata: { author: "jon" }, ...extra });
const remember = (token: string, payload: Record<string, unknown>) =>
  inject(token, "POST", "/v1/facts", { kind: "convention", scope: `repo:${SEEN}`, ...payload });
const repoRows = async () =>
  (await pool.query("select key, source, seen_via, local_path, clone_url, token_enc, remote_url, registered_at from repos order by key")).rows;
const repoCount = async () => Number((await pool.query("select count(*) from repos")).rows[0].count);
const TWIN = "gh/Acme/Api";
const repoKeys = async () => (await inject(alice.token, "GET", "/v1/repo-keys")).json().repo_keys as string[];

/** One JSON-RPC tools/call to /mcp. */
async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { ...auth(token), accept: "application/json, text/event-stream", "content-type": "application/json" },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { result: { content: { text: string }[] } }).result.content.map((c) => c.text).join("\n");
}

/** The one seen row there is, after a first write and after a second one that must change nothing. */
async function expectSeenOnce(via: string, write: () => Promise<unknown>, again: () => Promise<unknown>) {
  await write();
  const first = await repoRows();
  expect(first).toEqual([
    { key: SEEN, source: "seen", seen_via: via, local_path: null, clone_url: null, token_enc: null, remote_url: null, registered_at: expect.any(Date) },
  ]);
  await again();
  expect(await repoRows()).toEqual(first);
}

beforeAll(async () => {
  pool = await freshDb();
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await pool.query(
    "truncate settings, llm_calls, reviews, anchors, facts, episodes, distill_jobs, team_repos, team_members, teams, doc_chunks, repos, instances cascade",
  );
  src = makeRepo({ "README.md": "# Api\n\nExports run from the replica.\n" }, { remote: "git@github.com:acme/api.git" });
  clonesRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-clones-")));
  sync = createRepoSync(pool, { maxCommits: 100, intervalMin: 0, log: () => {}, clonesRoot, allowFileUrls: true, secretKey: SECRET });
  app = buildApp(pool, {
    version: "test",
    secretKey: SECRET,
    embedder: new FakeEmbedder(),
    distillClaimWaitMs: 50,
    repos: { roots: { root: src.root, hostRoot: src.root }, sync, clonesRoot, allowFileUrls: true, secretKey: SECRET },
  });
  curator = await createInstance(pool, { name: "factory", userId: "jon", role: "curator" });
  alice = await createInstance(pool, { name: "alice-laptop", userId: "alice" });
  worker = await createInstance(pool, { name: "hive-worker", userId: "hive", role: "worker" });
});
afterEach(async () => {
  await app.close();
  await sync.stop();
  src.cleanup();
  rmSync(clonesRoot, { recursive: true, force: true });
});

describe("a write makes the repo known, once", () => {
  it("asf_run (via asf); a repost is still 200 deduped on (repo_key, ref)", async () => {
    await expectSeenOnce(
      "asf",
      async () => expect((await asfRun()).statusCode).toBe(201),
      async () => {
        const again = await asfRun();
        expect(again.statusCode).toBe(200);
        expect(again.json().deduped).toBe(true);
        expect((await asfRun({ ref: "run_2" })).statusCode).toBe(201);
      },
    );
  });

  it("asf_dialog (via asf); a repost is still 200 deduped", async () => {
    await expectSeenOnce(
      "asf",
      async () => expect((await asfDialog()).statusCode).toBe(201),
      async () => expect((await asfDialog()).json().deduped).toBe(true),
    );
  });

  it("turn and session with a repo_key (via agent)", async () => {
    await expectSeenOnce(
      "agent",
      async () => expect((await episode(alice.token, { kind: "turn", session_id: "s1", content: "hi", repo_key: SEEN })).statusCode).toBe(201),
      async () => expect((await episode(alice.token, { kind: "session", session_id: "s1", content: "user: hi", repo_key: SEEN })).statusCode).toBe(201),
    );
  });

  it("POST /v1/facts into repo:<key> or scope repo + repo_key (via fact)", async () => {
    await expectSeenOnce(
      "fact",
      async () => expect((await remember(curator.token, { text: "Exports run from the replica." })).statusCode).toBe(201),
      async () => expect((await remember(curator.token, { text: "Exports never touch the primary.", scope: "repo", repo_key: SEEN })).statusCode).toBe(201),
    );
  });

  it("MCP hive_remember (via fact)", async () => {
    await expectSeenOnce(
      "fact",
      () => mcp(curator.token, "hive_remember", { text: "Exports run from the replica.", kind: "convention", scope: "repo", repo_key: SEEN }),
      () => mcp(curator.token, "hive_remember", { text: "Exports never touch the primary.", kind: "convention", scope: "repo", repo_key: SEEN }),
    );
  });

  it("a curator approving a candidate into repo:<key>, or moving a fact there (via curator)", async () => {
    const cand = (await remember(alice.token, { text: "Exports run from the replica.", scope: "global" })).json().fact;
    const active = (await remember(curator.token, { text: "Exports never touch the primary.", scope: "global" })).json().fact;
    expect(await repoCount()).toBe(0);
    await expectSeenOnce(
      "curator",
      async () => {
        const res = await inject(curator.token, "POST", `/v1/facts/${cand.id}/review`, { action: "approve", scope: `repo:${SEEN}` });
        expect(res.statusCode, res.body).toBe(200);
      },
      async () => {
        const res = await inject(curator.token, "POST", `/v1/facts/${active.id}/curate`, { action: "move", scope: `repo:${SEEN}` });
        expect(res.statusCode, res.body).toBe(200);
      },
    );
  });

  it("a distilled candidate in repo:<key> (via fact)", async () => {
    const credential = await inject(curator.token, "PUT", "/v1/settings/agent-credential", { credential: "sk-ant-oat01-test" });
    expect(credential.statusCode, credential.body).toBe(204);
    // The episode was written without its repo row (as before this migration), so the candidate is what makes it known.
    await pool.query("insert into episodes (kind, session_id, repo_key, content) values ('session', 's1', $1, $2)", [SEEN, DIALOG]);
    const claimed = await inject(worker.token, "POST", "/v1/worker/distill/claim");
    expect(claimed.statusCode, claimed.body).toBe(200);
    const job = claimed.json().job;
    expect(await repoCount()).toBe(0);
    const usage = { model: "m", input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cost_usd: 0, duration_ms: 1 };
    const facts = [{ text: "Exports run from the replica.", kind: "convention", scope: `repo:${SEEN}`, quote: "Exports must run from the replica" }];
    const done = await inject(worker.token, "POST", `/v1/worker/distill/${job.id}/complete`, { facts, usage });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().result.created).toHaveLength(1);
    expect((await repoRows()).map((r) => [r.key, r.source, r.seen_via])).toEqual([[SEEN, "seen", "fact"]]);
  });

  it("a malformed repo_key: 400 on asf_run and asf_dialog; stored as sent on a turn; a fact is still written; no row", async () => {
    for (const repo_key of ["nope", "gh/acme/a b", "gh//api"]) {
      for (const res of [await asfRun({ repo_key }), await asfDialog({ repo_key })]) {
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe("invalid repo_key");
      }
    }
    expect((await episode(alice.token, { kind: "turn", session_id: "s1", content: "hi", repo_key: "nope" })).statusCode).toBe(201);
    expect((await pool.query("select repo_key from episodes")).rows).toEqual([{ repo_key: "nope" }]);
    const fact = await remember(curator.token, { text: "Odd repos still keep facts.", scope: "repo:nope" });
    expect(fact.statusCode).toBe(201);
    expect(fact.json().fact.scope).toBe("repo:nope");
    expect(await repoCount()).toBe(0);
  });

  it("an existing row is never changed, except to fill an empty remote_url", async () => {
    await pool.query("insert into repos (key, local_path, remote_url) values ($1, '/x', null)", [SEEN]);
    expect(await ensureRepoKnown(pool, SEEN, { via: "fact", remoteUrl: "git@github.com:acme/api.git" })).toBe(SEEN);
    expect(await ensureRepoKnown(pool, SEEN, { via: "fact", remoteUrl: "git@github.com:other/api.git" })).toBe(SEEN);
    expect((await repoRows()).map((r) => [r.source, r.seen_via, r.local_path, r.remote_url])).toEqual([
      ["path", null, "/x", "git@github.com:acme/api.git"],
    ]);
  });
});

describe("same repo, same key", () => {
  it("a write under a letter-case twin lands under the existing key", async () => {
    await pool.query("insert into repos (key) values ($1)", [SEEN]);
    const twin = "gh/Acme/Api";
    expect((await asfRun({ repo_key: twin })).statusCode).toBe(201);
    expect((await asfRun({ repo_key: SEEN })).json().deduped).toBe(true);
    expect((await asfDialog({ repo_key: twin })).statusCode).toBe(201);
    expect((await episode(alice.token, { kind: "turn", session_id: "s1", content: "hi", repo_key: twin })).statusCode).toBe(201);
    expect((await pool.query("select distinct repo_key from episodes")).rows).toEqual([{ repo_key: SEEN }]);
    expect((await remember(curator.token, { text: "Exports run from the replica.", scope: `repo:${twin}` })).json().fact.scope).toBe(`repo:${SEEN}`);
    const g = (await remember(curator.token, { text: "Exports never touch the primary.", scope: "global" })).json().fact;
    const moved = await inject(curator.token, "POST", `/v1/facts/${g.id}/curate`, { action: "move", scope: `repo:${twin}` });
    expect(moved.json().fact.scope).toBe(`repo:${SEEN}`);
    expect((await repoRows()).map((r) => r.key)).toEqual([SEEN]);
  });
});

describe("reads never create a repo", () => {
  it("brief, recall, search and the MCP read tools with an unknown repo_key or also_repos", async () => {
    const q = encodeURIComponent("exports replica");
    const unknown = "gh/acme/never";
    for (const res of [
      await inject(alice.token, "POST", "/v1/brief", { task: "exports", repo_key: unknown, also_repos: ["gh/acme/also"] }),
      await inject(alice.token, "GET", `/v1/recall?q=${q}&repo_key=${unknown}&also_repos=gh/acme/also`),
      await inject(alice.token, "GET", `/v1/search?q=${q}&repo_key=${unknown}&also_repos=gh/acme/also`),
    ]) {
      expect(res.statusCode, res.body).toBe(200);
    }
    await mcp(alice.token, "hive_brief", { task: "exports", repo_key: unknown });
    await mcp(alice.token, "hive_brief", { task: "exports", remote_url: "git@github.com:acme/remote.git" });
    await mcp(alice.token, "hive_recall", { q: "exports", repo_key: unknown });
    await mcp(alice.token, "hive_search", { q: "exports", repo_key: unknown });
    await mcp(alice.token, "hive_status", {});
    expect(await repoCount()).toBe(0);
  });
});

describe("a seen repo is a repo for facts and records, and not for code", () => {
  it("brief: its facts and run records, repo_indexed false, no locations; also_repos reads it", async () => {
    await asfRun();
    await remember(curator.token, { text: "Exports run from the replica, never the primary." });
    const brief = await inject(alice.token, "POST", "/v1/brief", { task: "nightly invoice exports from the replica", repo_key: SEEN });
    expect(brief.statusCode, brief.body).toBe(200);
    const b = brief.json();
    expect(b.repo_indexed).toBe(false);
    expect(b.locations).toEqual([]);
    expect(b.facts.map((f: { text: string }) => f.text)).toEqual(["Exports run from the replica, never the primary."]);
    expect(b.runs.map((r: { ref: string }) => r.ref)).toEqual(["run_1"]);

    const also = await inject(alice.token, "POST", "/v1/brief", { task: "exports from the replica", repo_key: "gh/acme/web", also_repos: [SEEN] });
    expect(also.json().unknown_repos).toEqual([]);
    expect(also.json().facts.map((f: { scope: string }) => f.scope)).toEqual([`repo:${SEEN}`]);
    expect(await mcp(alice.token, "hive_brief", { task: "exports", repo_key: SEEN })).toContain(`${SEEN} is not a registered repo`);
  });

  it("ingest and the scheduled sync skip it; verify never marks its anchors missing or retracts its facts", async () => {
    await remember(curator.token, { text: "Exports run from the replica.", anchors: [{ path: "src/export.ts", line_start: 1, quote: "replica" }] });
    const fact = (await pool.query("select id from facts")).rows[0];
    // Even an anchor already missing once (e.g. from when the repo had a checkout) is not missing twice.
    await pool.query("update anchors set verify_status = 'missing'");
    expect(await sync.syncAll()).toEqual([]);
    const v = await verifyAnchors(pool, { repoKey: SEEN });
    expect(v).toMatchObject({ checked: 1, missing: 0, unverifiable_here: 1, retracted: 0 });
    await verifyAnchors(pool);
    expect((await pool.query("select verify_status from anchors")).rows).toEqual([{ verify_status: "unverifiable_here" }]);
    expect((await pool.query("select status from facts where id = $1", [fact.id])).rows[0].status).toBe("active");
    expect((await pool.query("select last_ingested_at, ingest_error from repos")).rows).toEqual([{ last_ingested_at: null, ingest_error: null }]);
    // Asked for outright, an ingest says why not.
    const ingest = await inject(curator.token, "POST", "/v1/repos/ingest", { key: SEEN });
    expect(ingest.statusCode).toBe(400);
    expect(ingest.json().error).toBe(`repo ${SEEN} has no local path`);
  });

  it("a team can list it", async () => {
    await asfRun();
    expect((await inject(curator.token, "POST", "/v1/teams", { key: "payments", name: "Payments" })).statusCode).toBe(201);
    const res = await inject(curator.token, "PUT", `/v1/teams/payments/repos/${encodeURIComponent(SEEN)}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().team.repos).toEqual([SEEN]);
  });
});

describe("GET /v1/repos, DELETE, home and status", () => {
  it("lists a seen repo with seen_via and counts of facts and factory records", async () => {
    await asfRun();
    await asfDialog();
    await remember(curator.token, { text: "Exports run from the replica." });
    await remember(alice.token, { text: "Exports never touch the primary." });
    const repos = (await inject(alice.token, "GET", "/v1/repos")).json().repos;
    expect(repos).toEqual([
      expect.objectContaining({
        key: SEEN, source: "seen", seen_via: "asf", host_path: null, url: null, has_token: false,
        facts_active: 1, facts_candidate: 1, records: 2, docs: 0, commits: 0,
      }),
    ]);
    const [row] = await repoRows();
    expect(repos[0].registered_at).toBe(row.registered_at.toISOString());
  });

  it("DELETE on a seen repo removes only the row; facts and episodes stay", async () => {
    await asfRun();
    await remember(curator.token, { text: "Exports run from the replica." });
    const res = await inject(curator.token, "DELETE", `/v1/repos/${encodeURIComponent(SEEN)}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(await repoCount()).toBe(0);
    expect((await pool.query("select count(*)::int as n from facts where status = 'active'")).rows[0].n).toBe(1);
    expect((await pool.query("select count(*)::int as n from episodes")).rows[0].n).toBe(1);
  });

  it("home and status count indexed repos only", async () => {
    await asfRun();
    expect((await inject(alice.token, "GET", "/v1/home")).json().repos.count).toBe(0);
    expect((await inject(alice.token, "GET", "/v1/status")).json().counts.repos).toBe(0);
  });
});

describe("indexing a seen repo upgrades the row in place", () => {
  it("by path: same row (registered_at kept), now a path repo; 200", async () => {
    await asfRun();
    const [before] = await repoRows();
    const res = await inject(curator.token, "POST", "/v1/repos", { path: src.dir });
    expect(res.statusCode, res.body).toBe(200);
    const [after] = await repoRows();
    expect(after).toMatchObject({ key: SEEN, source: "path", seen_via: null, local_path: src.dir, registered_at: before.registered_at });
    expect((await inject(curator.token, "POST", "/v1/repos/ingest", { key: SEEN })).statusCode).toBe(200);
    const brief = await inject(alice.token, "POST", "/v1/brief", { task: "exports", repo_key: SEEN });
    expect(brief.json().repo_indexed).toBe(true);
  });

  it("by URL: same row, now a URL repo with its clone; 201", async () => {
    const bare = path.join(src.root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    sh(src.dir, "remote", "set-url", "origin", bare);
    sh(src.dir, "push", "-q", "origin", "main");
    await asfRun();
    const [before] = await repoRows();
    const res = await inject(curator.token, "POST", "/v1/repos", { url: `file://${bare}`, key: SEEN });
    expect(res.statusCode, res.body).toBe(201);
    const rows = await repoRows();
    expect(rows).toHaveLength(1);
    const [after] = rows;
    expect(after).toMatchObject({ key: SEEN, source: "url", seen_via: null, clone_url: `file://${bare}`, registered_at: before.registered_at });
    expect(after.local_path).toBe(path.join(clonesRoot, SEEN));
  });

  it("a key registered by path or URL keeps today's 409s", async () => {
    await pool.query("insert into repos (key, source, local_path, clone_url) values ($1, 'url', '/c', 'https://github.com/acme/api')", [SEEN]);
    const byPath = await inject(curator.token, "POST", "/v1/repos", { path: src.dir });
    expect(byPath.statusCode).toBe(409);
    expect(byPath.json().error).toBe(`repo ${SEEN} is already registered by URL`);
    await pool.query("update repos set source = 'path', clone_url = null");
    const byUrl = await inject(curator.token, "POST", "/v1/repos", { url: "https://github.com/acme/api.git" });
    expect(byUrl.statusCode).toBe(409);
    expect(byUrl.json().error).toBe(`repo ${SEEN} is already registered (by path)`);
  });
});

describe("GET /v1/repo-keys", () => {
  it("a seen repo with a factory record is listed; one with only retracted facts or agent episodes is not", async () => {
    await pool.query("insert into repos (key, local_path) values ('gh/acme/indexed', '/x')");
    await asfDialog({ repo_key: "gh/acme/factory" });
    await episode(alice.token, { kind: "turn", session_id: "s1", content: "hi", repo_key: "gh/acme/chat" });
    const f = (await remember(curator.token, { text: "A throwaway test fact.", scope: "repo:e2e/throwaway" })).json().fact;
    await inject(curator.token, "POST", `/v1/facts/${f.id}/curate`, { action: "retire" });
    expect((await pool.query("select status from facts")).rows).toEqual([{ status: "retracted" }]);
    expect(await repoCount()).toBe(4);
    expect(await repoKeys()).toEqual(["gh/acme/factory", "gh/acme/indexed"]);
  });

  it("with no seen repos, registered repos plus live fact scopes as before", async () => {
    await pool.query("insert into repos (key, local_path) values ('gh/acme/indexed', '/x')");
    await pool.query(
      "insert into facts (text, kind, scope, origin, status, content_hash) values ('t1', 'convention', 'repo:gh/acme/old', 'authored', 'active', 'h1')",
    );
    expect(await repoKeys()).toEqual(["gh/acme/indexed", "gh/acme/old"]);
    expect((await inject(alice.token, "GET", "/v1/repos")).json().repos.map((r: { key: string; seen_via: null }) => [r.key, r.seen_via])).toEqual([
      ["gh/acme/indexed", null],
    ]);
  });
});

describe("letter case on reads and indexing", () => {
  it("a fact written under one spelling reads under both; reads write nothing", async () => {
    await asfRun();
    const fact = (await remember(curator.token, { text: "Exports run from the replica, never the primary.", scope: `repo:${TWIN}` })).json().fact;
    expect(fact.scope).toBe(`repo:${SEEN}`);
    const count = await repoCount();
    const task = "nightly invoice exports from the replica";
    const q = encodeURIComponent("exports replica");
    for (const key of [SEEN, TWIN]) {
      const brief = (await inject(alice.token, "POST", "/v1/brief", { task, repo_key: key })).json();
      expect(brief.repo_key).toBe(SEEN);
      expect(brief.facts.map((f: { id: string }) => f.id)).toEqual([fact.id]);
      const recall = (await inject(alice.token, "GET", `/v1/recall?q=${q}&repo_key=${key}`)).json();
      expect(recall.facts.map((f: { id: string }) => f.id)).toEqual([fact.id]);
      const search = (await inject(alice.token, "GET", `/v1/search?q=${q}&repo_key=${key}&source=fact`)).json();
      expect(search.facts.map((f: { id: string }) => f.id)).toEqual([fact.id]);
      expect(await mcp(alice.token, "hive_recall", { q: "exports replica", repo_key: key })).toContain(fact.text);
      expect(await mcp(alice.token, "hive_brief", { task, repo_key: key })).toContain(fact.text);
      const listed = (await inject(alice.token, "GET", `/v1/facts?repo_key=${key}&scope=${encodeURIComponent(`repo:${key}`)}`)).json();
      expect(listed.facts.map((f: { id: string }) => f.id)).toEqual([fact.id]);
      const stale = await inject(curator.token, "GET", `/v1/facts/stale?repo_key=${key}`);
      expect(stale.statusCode, stale.body).toBe(200);
    }
    const also = (await inject(alice.token, "POST", "/v1/brief", { task, repo_key: "gh/acme/web", also_repos: [TWIN] })).json();
    expect(also.unknown_repos).toEqual([]);
    expect(also.facts.map((f: { id: string }) => f.id)).toEqual([fact.id]);
    const alsoRecall = (await inject(alice.token, "GET", `/v1/recall?q=${q}&repo_key=gh/acme/web&also_repos=${TWIN}`)).json();
    expect(alsoRecall.unknown_repos).toEqual([]);
    expect(alsoRecall.facts.map((f: { id: string }) => f.id)).toEqual([fact.id]);
    expect(await repoCount()).toBe(count);
  });

  it("a playbook written under a twin is stored under the known key, listed and handed out under both", async () => {
    await asfRun();
    const res = await inject(curator.token, "POST", "/v1/playbooks", { scope: `repo:${TWIN}`, title: "Run the export", applies_words: ["export"], steps: [{ text: "Use the replica", fact_ids: [] }] });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().playbook.scope).toBe(`repo:${SEEN}`);
    for (const key of [SEEN, TWIN]) {
      const brief = (await inject(alice.token, "POST", "/v1/brief", { task: "run the export", repo_key: key })).json();
      expect(brief.playbook.map((p: { title: string }) => p.title)).toEqual(["Run the export"]);
      const listed = (await inject(alice.token, "GET", `/v1/playbooks?scope=${encodeURIComponent(`repo:${key}`)}`)).json();
      expect(listed.playbooks).toHaveLength(1);
    }
    expect(await repoCount()).toBe(1);
  });

  it("also_repos: a twin of the main repo or of another entry is dropped", async () => {
    await pool.query("insert into repos (key) values ($1), ('gh/acme/web')", [SEEN]);
    expect(await resolveAlsoRepos(pool, SEEN, [TWIN, "gh/acme/web", "gh/Acme/Web"])).toEqual({ known: ["gh/acme/web"], unknown: [] });
    expect(await resolveAlsoRepos(pool, SEEN, ["gh/Acme/Web", "x/new"])).toEqual({ known: ["gh/acme/web"], unknown: ["x/new"] });
  });

  it("indexing by path under another letter case upgrades the seen row, under its key", async () => {
    await asfRun();
    const res = await inject(curator.token, "POST", "/v1/repos", { path: src.dir, key: TWIN });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().repo.key).toBe(SEEN);
    expect((await repoRows()).map((r) => [r.key, r.source, r.local_path])).toEqual([[SEEN, "path", src.dir]]);
    // and again by path: that path row is updated
    expect((await inject(curator.token, "POST", "/v1/repos", { path: src.dir, key: "gh/ACME/API" })).statusCode).toBe(200);
    expect((await repoRows()).map((r) => [r.key, r.source])).toEqual([[SEEN, "path"]]);
  });

  it("indexing by URL under another letter case upgrades the seen row; the clone is under its key", async () => {
    const bare = path.join(src.root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    sh(src.dir, "remote", "set-url", "origin", bare);
    sh(src.dir, "push", "-q", "origin", "main");
    await asfRun();
    const res = await inject(curator.token, "POST", "/v1/repos", { url: `file://${bare}`, key: TWIN });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().repo.key).toBe(SEEN);
    expect((await repoRows()).map((r) => [r.key, r.source, r.local_path])).toEqual([[SEEN, "url", path.join(clonesRoot, SEEN)]]);
  });

  it("which twin wins: path or URL over seen, then the oldest", async () => {
    await pool.query("insert into repos (key, source, registered_at) values ($1, 'seen', now() - interval '1 day')", [TWIN]);
    await pool.query("insert into repos (key, source, local_path) values ($1, 'path', '/p')", [SEEN]);
    expect((await remember(curator.token, { text: "Exports run from the replica.", scope: "repo:gh/ACME/api" })).json().fact.scope).toBe(`repo:${SEEN}`);
    await pool.query("delete from repos where key = $1", [SEEN]);
    await pool.query("insert into repos (key, source) values ($1, 'seen')", [SEEN]);
    expect((await remember(curator.token, { text: "Exports never touch the primary.", scope: "repo:gh/ACME/api" })).json().fact.scope).toBe(`repo:${TWIN}`);
  });

  it("a key over 200 characters makes no row", async () => {
    const long = `gh/acme/${"a".repeat(193)}`;
    expect(long).toHaveLength(201);
    expect(await ensureRepoKnown(pool, long, { via: "fact" })).toBeNull();
    expect((await remember(curator.token, { text: "Long keys still keep facts.", scope: `repo:${long}` })).statusCode).toBe(201);
    expect(await repoCount()).toBe(0);
  });

  it("a refused fact (unknown supersedes) is a 400 and leaves no row", async () => {
    const res = await remember(curator.token, { text: "Exports run from the replica.", supersedes: "00000000-0000-4000-8000-000000000000" });
    expect(res.statusCode).toBe(400);
    expect(await repoCount()).toBe(0);
  });

  it("a path registration while the URL clone runs: 409, the path row untouched", async () => {
    const bare = path.join(src.root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    sh(src.dir, "remote", "set-url", "origin", bare);
    sh(src.dir, "push", "-q", "origin", "main");
    await asfRun();
    await app.close();
    const clone: typeof cloneRepo = async (...args) => {
      await pool.query("update repos set source = 'path', seen_via = null, local_path = '/p' where key = $1", [SEEN]);
      return cloneRepo(...args);
    };
    app = buildApp(pool, {
      version: "test",
      secretKey: SECRET,
      embedder: new FakeEmbedder(),
      repos: { roots: { root: src.root, hostRoot: src.root }, sync, clonesRoot, allowFileUrls: true, secretKey: SECRET, clone },
    });
    const res = await inject(curator.token, "POST", "/v1/repos", { url: `file://${bare}`, key: TWIN });
    expect(res.statusCode, res.body).toBe(409);
    expect((await repoRows()).map((r) => [r.key, r.source, r.local_path, r.clone_url])).toEqual([[SEEN, "path", "/p", null]]);
  });
});
