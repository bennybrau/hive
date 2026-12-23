import type pg from "pg";
import { repoKeyFromRemote } from "./repo-key.js";
import { KEY_MAX, KEY_SHAPE } from "./repo-known.js";

/** A session names at most this many repos (most mentioned first). */
export const MENTIONED_MAX = 3;
/** A bare repo name counts only from this many characters and this many mentions. */
const BARE_MIN_CHARS = 5;
const BARE_MIN_COUNT = 2;
/** github.com/<these>/… are GitHub's own pages, not repos. */
const GITHUB_PAGES = new Set([
  "about", "apps", "collections", "enterprise", "explore", "features", "login", "marketplace", "new", "notifications",
  "orgs", "pricing", "search", "settings", "site", "sponsors", "topics", "users",
]);

/**
 * Every repo key there is: repos registered by path or URL, the repo scopes of active or candidate facts, and seen
 * repos that hold a factory record (a seen repo with only retracted facts stays out, so test repos don't fill pickers).
 */
export async function knownRepoKeys(db: pg.Pool | pg.PoolClient): Promise<string[]> {
  const { rows } = await db.query<{ key: string }>(
    `select key from (
       select key from repos where source in ('path', 'url')
       union
       select r.key from repos r
       where r.source = 'seen' and exists (select 1 from episodes e where e.repo_key = r.key and e.kind in ('asf_run', 'asf_dialog'))
       union
       select substr(scope, 6) from facts where scope like 'repo:%' and status in ('active', 'candidate')
     ) k order by key collate "C"`,
  );
  return rows.map((r) => r.key);
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const trimEnd = (s: string) => s.replace(/[.,;:!?)\]}'"`]+$/, "");

/**
 * The repos `text` names, as repo keys: most mentions first (ties: the earliest), at most MENTIONED_MAX, `ownKey`
 * left out. No model call. What counts, each mention once:
 * - a git remote (`git@host:path`, `ssh://`/`git://`, or a URL ending `.git`), keyed as repoKeyFromRemote;
 * - a GitHub web URL, keyed by its first two path segments (so issue, pull request and file links count);
 * - another web URL only when its host and path start with a known key;
 * - a known key written out in full;
 * - `owner/name#123` when exactly one known key ends in `/owner/name`;
 * - a known repo's bare name as a whole word (any case), when no other known repo has that name, it is at least
 *   BARE_MIN_CHARS long and it appears at least BARE_MIN_COUNT times.
 */
export function mentionedRepos(text: string, knownKeys: string[], ownKey: string | null): string[] {
  const byLower = new Map(knownKeys.map((k) => [k.toLowerCase(), k]));
  const seen = new Map<string, { count: number; first: number }>();
  let rest = text;
  const add = (key: string, at: number, n = 1) => {
    key = byLower.get(key.toLowerCase()) ?? key;
    if (!KEY_SHAPE.test(key) || key.length > KEY_MAX) return;
    const s = seen.get(key);
    if (s) s.count += n;
    else seen.set(key, { count: n, first: at });
  };
  // A counted mention is blanked out (same length, so positions hold) so a later form doesn't count it again.
  const take = (re: RegExp, keyOf: (m: RegExpExecArray) => string | null) => {
    for (const m of [...rest.matchAll(re)]) {
      const key = keyOf(m);
      if (!key) continue;
      add(key, m.index);
      rest = rest.slice(0, m.index) + " ".repeat(m[0].length) + rest.slice(m.index + m[0].length);
    }
  };
  const knownPrefix = (path: string) => {
    const p = path.toLowerCase();
    return knownKeys.filter((k) => p === k.toLowerCase() || p.startsWith(`${k.toLowerCase()}/`)).sort((a, b) => b.length - a.length)[0] ?? null;
  };

  // URLs with a scheme
  take(/\b(?:https?|ssh|git):\/\/[^\s"'<>()[\]{}`\\]+/gi, (m) => {
    const url = trimEnd(m[0]);
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    const host = u.hostname.toLowerCase();
    if (/^https?:$/.test(u.protocol) && (host === "github.com" || host === "www.github.com")) {
      const [owner, name] = u.pathname.split("/").filter(Boolean);
      if (!owner || !name || GITHUB_PAGES.has(owner.toLowerCase())) return null;
      return `gh/${owner}/${name.replace(/\.git$/, "")}`;
    }
    if (!/^https?:$/.test(u.protocol) || u.pathname.endsWith(".git")) return repoKeyFromRemote(url) || null;
    return knownPrefix(`${host}${u.pathname.replace(/\/+$/, "")}`);
  });
  // github.com/owner/name with no scheme
  take(/(?<![\w.@/-])(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)/gi, (m) => {
    const name = trimEnd(m[2]!).replace(/\.git$/, "");
    return name && !GITHUB_PAGES.has(m[1]!.toLowerCase()) ? `gh/${m[1]}/${name}` : null;
  });
  // scp-like remotes: git@host:owner/name.git
  take(/(?<![\w.-])[\w.-]+@[\w-]+(?:\.[\w-]+)+:(?!\/\/)[\w.-]+(?:\/[\w.-]+)+/g, (m) => repoKeyFromRemote(trimEnd(m[0])) || null);
  // known keys in full, longest first so a key inside a longer one isn't counted for it
  for (const k of [...knownKeys].sort((a, b) => b.length - a.length)) {
    take(new RegExp(`(?<![\\w./-])${escape(k)}(?![\\w/-]|\\.\\w)`, "g"), () => k);
  }
  // owner/name#123
  take(/(?<![\w./-])([\w.-]+)\/([\w.-]+)#\d+\b/g, (m) => {
    const tail = `/${m[1]}/${m[2]}`.toLowerCase();
    const hits = knownKeys.filter((k) => k.toLowerCase().endsWith(tail));
    return hits.length === 1 ? hits[0]! : null;
  });
  // bare names
  const byName = new Map<string, string[]>();
  for (const k of knownKeys) {
    const name = k.slice(k.lastIndexOf("/") + 1).toLowerCase();
    byName.set(name, [...(byName.get(name) ?? []), k]);
  }
  for (const [name, keys] of byName) {
    if (keys.length !== 1 || name.length < BARE_MIN_CHARS) continue;
    const hits = [...rest.matchAll(new RegExp(`(?<![\\w-])${escape(name)}(?![\\w-])`, "gi"))];
    if (hits.length >= BARE_MIN_COUNT) add(keys[0]!, hits[0]!.index, hits.length);
  }

  return [...seen]
    .filter(([k]) => k !== ownKey)
    .sort(([, a], [, b]) => b.count - a.count || a.first - b.first)
    .slice(0, MENTIONED_MAX)
    .map(([k]) => k);
}
