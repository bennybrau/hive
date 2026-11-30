import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { distillView, episodeScopes } from "../src/distill.js";
import { mentionedRepos } from "../src/mentions.js";

const KNOWN = ["gh/acme/ledger", "gh/acme/web", "gh/other/web", "gitlab.example.com/team/payroll", "gh/acme/infra"];
const m = (text: string, own: string | null = null, known = KNOWN) => mentionedRepos(text, known, own);

describe("mentionedRepos", () => {
  it.each([
    ["a GitHub issue link", "see https://github.com/acme/ledger/issues/12 for it", ["gh/acme/ledger"]],
    ["a GitHub pull request link", "merged https://github.com/acme/ledger/pull/3.", ["gh/acme/ledger"]],
    ["a GitHub file link", "(https://github.com/acme/ledger/blob/main/src/export.ts#L10)", ["gh/acme/ledger"]],
    ["a GitHub URL with no scheme", "it lives at github.com/acme/ledger, I think", ["gh/acme/ledger"]],
    ["an scp remote", "origin is git@github.com:acme/ledger.git", ["gh/acme/ledger"]],
    ["an ssh remote", "ssh://git@gitlab.example.com/team/payroll.git", ["gitlab.example.com/team/payroll"]],
    ["an https remote on another host", "clone https://gitlab.com/team/sub/repo.git", ["gitlab.com/team/sub/repo"]],
    ["a web URL under a known key", "https://gitlab.example.com/team/payroll/-/issues/4", ["gitlab.example.com/team/payroll"]],
    ["owner/name#123", "as decided in acme/ledger#88", ["gh/acme/ledger"]],
    ["a known key in full", "the facts in repo:gh/acme/infra say so; gh/acme/infra too", ["gh/acme/infra"]],
    ["a bare name twice", "the ledger export is slow. In Ledger we stream rows.", ["gh/acme/ledger"]],
    ["a URL to a repo the Hive has never seen", "https://github.com/someone/newthing/issues/1", ["gh/someone/newthing"]],
    ["a GitHub URL in another case than the known key", "https://github.com/ACME/Ledger", ["gh/acme/ledger"]],
  ])("%s", (_, text, want) => {
    expect(m(text)).toEqual(want);
  });

  it.each([
    ["a non-repo web URL", "download it from https://nodejs.org/dist/index.json"],
    ["a web URL on another host not under a known key", "https://gitlab.example.com/team/other/-/issues/4"],
    ["GitHub's own pages", "make a token at https://github.com/settings/tokens or github.com/orgs/acme/people"],
    ["owner/name#123 with no known key", "see foo/bar#12"],
    ["owner/name#123 matching two known keys", "see acme/web#12", ["gh/acme/web", "gitlab.com/acme/web"]],
    ["a short bare name, twice", "the core repo; core again", ["gh/acme/core"]],
    ["a bare name two known repos share", "the widgets app and the widgets tests", ["gh/x/widgets", "gh/y/widgets"]],
    ["a bare name once", "the ledger export is slow"],
    ["a bare name inside a longer word", "ledgers and ledger-like ledger_x"],
  ] as [string, string, string[]?][])("none for %s", (_, text, known = KNOWN) => {
    expect(m(text, null, known)).toEqual([]);
  });

  it("leaves out the episode's own repo", () => {
    expect(m("https://github.com/acme/ledger and https://github.com/acme/infra", "gh/acme/ledger")).toEqual(["gh/acme/infra"]);
  });

  it("orders by mentions, ties by the earliest, and keeps at most 3", () => {
    const text = [
      "https://github.com/a/one", // 1
      "https://github.com/a/two https://github.com/a/two", // 2
      "https://github.com/a/three", // 1, after one
      "https://github.com/a/four https://github.com/a/four https://github.com/a/four", // 3
    ].join("\n");
    expect(m(text)).toEqual(["gh/a/four", "gh/a/two", "gh/a/one"]);
  });

  it("counts a mention once, whatever forms it matches", () => {
    // the URL contains the full key and the bare name; only the URL counts, so ledger has 1 and infra 2
    const text = "https://github.com/acme/ledger/issues/1 then gh/acme/infra and gh/acme/infra";
    expect(m(text)).toEqual(["gh/acme/infra", "gh/acme/ledger"]);
  });
});

describe("episodeScopes", () => {
  it("adds a repo scope for each mentioned repo", () => {
    expect(episodeScopes(null, null)).toEqual(["global"]);
    expect(episodeScopes("gh/a/b", "alice", ["gh/a/c"])).toEqual(["global", "repo:gh/a/b", "personal:alice", "repo:gh/a/c"]);
  });
});

// A case's mentioned_repos is what the claim would send for its transcript (no repo known to the Hive yet).
describe("eval-distill cases name the repos they say", () => {
  const dir = fileURLToPath(new URL("../../../scripts/eval-distill/cases/", import.meta.url));
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  for (const f of files) {
    const meta = JSON.parse(readFileSync(join(dir, f), "utf8")) as { repo_key: string | null; kind?: string; mentioned_repos?: string[] };
    if ((meta.kind ?? "session") !== "session") continue;
    const transcript = readFileSync(join(dir, f.replace(/\.json$/, ".txt")), "utf8");
    it(`${f}: mentioned_repos`, () => {
      expect(mentionedRepos(distillView(transcript), [], meta.repo_key)).toEqual(meta.mentioned_repos ?? []);
    });
  }
});
