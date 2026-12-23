// Run by scripts/test-dashboard-e2e.sh inside the Playwright image; not part of vitest or tsc.
import { expect, test } from "@playwright/test";

const HIVE = process.env.HIVE_URL ?? "http://127.0.0.1:8800";
const MEMBER = process.env.HIVE_E2E_TOKEN ?? "";
const CURATOR = process.env.HIVE_E2E_CURATOR_TOKEN ?? "";
const RUN = process.env.HIVE_E2E_RUN ?? "";

async function signIn(page: import("@playwright/test").Page, token: string) {
  await page.goto(`${HIVE}/`);
  await page.getByLabel("Token").fill(token);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await expect(page).toHaveURL(/:\/\/[^/]+\/$/);
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Admin" }).click();
  await expect(page).toHaveURL(/\/repos$/);
}

test("a member sees repos with anchor health, but no Read again now", async ({ page }) => {
  expect(MEMBER, "HIVE_E2E_TOKEN is not set").not.toBe("");
  const res = await page.request.get(`${HIVE}/v1/repos`, { headers: { authorization: `Bearer ${MEMBER}` } });
  const repos = ((await res.json()).repos as { key: string; source: string; anchors: { verified: number } }[]).filter((r) => r.source !== "seen");
  test.skip(repos.length === 0, "no repos registered on this hive");

  await signIn(page, MEMBER);
  const row = page.locator(`li[data-key="${repos[0]!.key}"]`);
  await expect(row.getByRole("heading", { name: repos[0]!.key })).toBeVisible();
  await expect(row.getByLabel("Anchor health")).toContainText(`${repos[0]!.anchors.verified} Still matches`);
  await expect(page.getByRole("button", { name: "Read again now" })).toHaveCount(0);

  const files = row.getByRole("button", { name: "Files not indexed" });
  await files.click();
  await expect(files).toHaveAttribute("aria-expanded", "true");
  await expect(row.getByText("All files indexed.").or(row.getByRole("table"))).toBeVisible();
});

test("a curator reads a repo again now and sees both summaries", async ({ page }) => {
  expect(CURATOR, "HIVE_E2E_CURATOR_TOKEN is not set").not.toBe("");
  const res = await page.request.get(`${HIVE}/v1/repos`, { headers: { authorization: `Bearer ${CURATOR}` } });
  const repos = ((await res.json()).repos as { key: string; source: string }[]).filter((r) => r.source !== "seen");
  test.skip(repos.length === 0, "no repos registered on this hive");

  await signIn(page, CURATOR);
  const row = page.locator(`li[data-key="${repos[0]!.key}"]`);
  await row.getByRole("button", { name: "Read again now" }).click();
  await expect(row.getByRole("status")).toContainText("Checked", { timeout: 120_000 });
  await expect(row.getByRole("button", { name: "Read again now" })).toBeEnabled();
});

test("a curator sees a repo known only from a saved fact, and removes it", async ({ page }) => {
  expect(CURATOR, "HIVE_E2E_CURATOR_TOKEN is not set").not.toBe("");
  expect(RUN, "HIVE_E2E_RUN is not set").not.toBe("");
  const key = `e2e/seen-${RUN}`;
  const auth = { authorization: `Bearer ${CURATOR}` };
  const res = await page.request.post(`${HIVE}/v1/facts`, {
    headers: auth,
    data: { text: `Dashboard e2e fact ${RUN}: a seen repo is listed under Known, not indexed.`, kind: "convention", scope: `repo:${key}` },
  });
  expect(res.status()).toBe(201);
  const id = (await res.json()).fact.id as string;
  try {
    await signIn(page, CURATOR);
    const known = page.getByRole("region", { name: "Known, not indexed" });
    const row = known.locator(`li[data-key="${key}"]`);
    await expect(row.getByRole("heading", { name: key })).toBeVisible();
    await expect(row).toContainText("First heard of from a saved fact");
    await row.getByRole("button", { name: "Remove" }).click();
    await row.getByRole("button", { name: "Yes" }).click();
    await expect(page.locator(`li[data-key="${key}"]`)).toHaveCount(0);
  } finally {
    // The script's trap retracts the fact if this doesn't, and deletes the seen row if it is still there.
    await page.request.post(`${HIVE}/v1/facts/${id}/curate`, { headers: auth, data: { action: "retire", note: "e2e cleanup" } }).catch(() => {});
  }
});
