// lib/stagehandExplore.ts
import { Stagehand } from "@browserbasehq/stagehand";
import { z } from "zod";
import fs from "fs/promises";
import path from "path";

// lazy singleton
let _stagehand: Stagehand | null = null;

async function getStagehand() {
  if (_stagehand) return _stagehand;
  // requires BROWSERBASE_* env; if not set, throw to let caller skip
  const sh = new Stagehand({ env: "BROWSERBASE" });
  await sh.init();
  _stagehand = sh;
  return sh;
}

export type HostedAppAnalysis = {
  url: string;
  title?: string;
  status?: number | null;
  exploredActions: string[];
  summary: {
    purpose?: string;
    core_features?: string[];
    target_users?: string[];
    notable_flows?: string[];
    reliability_notes?: string[];
    limitations?: string[];
    overall?: string;
  };
  screenshotPath?: string;
};

const SummarySchema = z.object({
  purpose: z.string().optional(),
  core_features: z.array(z.string()).optional(),
  target_users: z.array(z.string()).optional(),
  notable_flows: z.array(z.string()).optional(),
  reliability_notes: z.array(z.string()).optional(),
  limitations: z.array(z.string()).optional(),
  overall: z.string().optional(),
});

export async function exploreHostedApp(opts: {
  url: string;
  projectDescription?: string; // from your LLM resume analysis, if available
  timeoutMs?: number;          // per site
}): Promise<HostedAppAnalysis> {
  const { url, projectDescription, timeoutMs = 60_000 } = opts;
  const sh = await getStagehand();
  const page = sh.page;

  const explored: string[] = [];
  let title: string | undefined;
  let status: number | null = null;

  page.on("response", (resp) => {
    if (resp.url() === url) status = resp.status();
  });
  await page.goto(url, { waitUntil: "domcontentloaded" });

  try {
    title = await page.title();
  } catch {
    title = undefined;
  }

  // Try simple, safe interactions (best-effort)
  try {
    const primary = page.locator('button:has-text("Start"), button:has-text("Try"), button:has-text("Sign"), a:has-text("Start"), a:has-text("Demo")').first();
    if (await primary.count()) {
      await primary.click({ timeout: 5_000 }).catch(() => {});
      explored.push("Clicked primary CTA");
    }
  } catch {}

  try {
    const firstNav = page.locator('a[href]:visible').nth(0);
    if (await firstNav.count()) {
      await firstNav.click({ timeout: 5_000 }).catch(() => {});
      explored.push("Followed first nav link");
    }
  } catch {}

  // Gather visible text to help LLM summarize
  let visibleText = "";
  try {
    visibleText = await page.locator("body").innerText();
    visibleText = visibleText.trim().slice(0, 8000); // cap
  } catch {}

  // Ask Stagehand to summarize what it sees
  const schema = SummarySchema;
  const summary = await page.extract({
    instruction: `
Analyze this deployed web app at ${url}. Using the visible UI and any obvious flows we tried, summarize:

- purpose / what the app does
- core features you can access from the UI
- target users / audience
- notable flows (what steps you'd take to use it)
- reliability notes (errors, broken links, loading issues)
- limitations you observed
- brief overall assessment

If helpful, consider the candidate's description: "${(projectDescription || "").slice(0, 600)}"

Keep it concrete and UI-grounded (not speculative).`,
    schema
  });

  // Screenshot
  let screenshotPath: string | undefined;
  try {
    const dir = path.resolve("artifacts");
    await fs.mkdir(dir, { recursive: true });
    screenshotPath = path.join(dir, `stagehand_${Date.now()}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: true });
  } catch {}

  return {
    url,
    title,
    status,
    exploredActions: explored,
    summary,
    screenshotPath,
  };
}

export async function closeStagehand() {
  if (_stagehand) {
    await _stagehand.close();
    _stagehand = null;
  }
}
