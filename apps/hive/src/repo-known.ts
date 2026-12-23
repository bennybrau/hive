import type pg from "pg";

/** The shape of a repo key, e.g. gh/owner/name (routes/repos.ts KEY, mentions.ts). */
export const KEY_PATTERN = "^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)+$";
export const KEY_SHAPE = new RegExp(KEY_PATTERN);
export const KEY_MAX = 200;

/** What made a repo known: a factory record, an agent's episode, a fact written there, a curator's approve or move. */
export type SeenVia = "asf" | "agent" | "fact" | "curator";

/**
 * The repo row with `key` in any letter case, or null. When twins exist, one registered by path or URL beats a seen one,
 * then the oldest wins.
 */
export async function findRepo(db: pg.Pool | pg.PoolClient, key: string): Promise<{ key: string; source: string } | null> {
  const { rows } = await db.query<{ key: string; source: string }>(
    "select key, source from repos where lower(key) = lower($1) order by (source = 'seen'), registered_at, key limit 1",
    [key],
  );
  return rows[0] ?? null;
}

/** The stored key for `key` (findRepo), or `key` as sent when there is none or it isn't repo-key shaped. Never writes. */
export async function resolveRepoKey(db: pg.Pool | pg.PoolClient, key: string): Promise<string> {
  if (key.length < 3 || key.length > KEY_MAX || !KEY_SHAPE.test(key)) return key;
  return (await findRepo(db, key))?.key ?? key;
}

/** A scope with `repo:<key>` under the stored key (resolveRepoKey); any other scope as it is. Never writes. */
export async function resolveScopeKey(db: pg.Pool | pg.PoolClient, scope: string): Promise<string> {
  return scope.startsWith("repo:") ? `repo:${await resolveRepoKey(db, scope.slice(5))}` : scope;
}

/**
 * Make `key` a known repo: when no repo has that key in any letter case, add a `seen` row. An existing row is never
 * changed, except to fill an empty remote_url. Returns the key to store (the existing row's, so a letter-case twin
 * lands under it; which row wins: findRepo), or null for a key that isn't repo-key shaped (nothing is written).
 */
export async function ensureRepoKnown(
  db: pg.Pool | pg.PoolClient,
  key: string,
  opts: { via: SeenVia; remoteUrl?: string },
): Promise<string | null> {
  if (key.length < 3 || key.length > KEY_MAX || !KEY_SHAPE.test(key)) return null;
  const remoteUrl = opts.remoteUrl ?? null;
  const found = await findRepo(db, key);
  if (found) {
    if (remoteUrl) await db.query("update repos set remote_url = $2 where key = $1 and remote_url is null", [found.key, remoteUrl]);
    return found.key;
  }
  await db.query(
    `insert into repos (key, source, seen_via, remote_url) values ($1, 'seen', $2, $3) on conflict (key) do nothing`,
    [key, opts.via, remoteUrl],
  );
  return key;
}

/** A scope with its repo made known (ensureRepoKnown): `repo:<key>` under the stored key; any other scope as it is. */
export async function ensureScopeKnown(db: pg.Pool | pg.PoolClient, scope: string, via: SeenVia): Promise<string> {
  if (!scope.startsWith("repo:")) return scope;
  const key = await ensureRepoKnown(db, scope.slice(5), { via });
  return key ? `repo:${key}` : scope;
}
