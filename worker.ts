import "dotenv/config";
import PgBoss from "pg-boss";
import { promises as fs } from "fs";
import { ResumeAnalysisJobSchema, JOB_RESUME_ANALYSIS, JOB_RESUME_ANALYSIS_COMPLETE } from "./jobs/resume-analysis.types.js";
import { runResumeAnalysis } from "./lib/analyzeResume.js";
import { extractHostedLinks } from "./lib/hostedLinks.js";
import { exploreHostedApp, closeStagehand } from "./lib/exploreHostedApp.js";

async function writeOutput(input: {
    outFilePath: string;
    content: string;
}) {
  await fs.writeFile(input.outFilePath, input.content, "utf-8");
}

async function main() {
  const outputFile = "output.log";
  const boss = new PgBoss({
    connectionString: process.env.DATABASE_URL!,
  });

  await boss.start();
  console.log("[boss] started");
  await boss.createQueue(JOB_RESUME_ANALYSIS);

  await boss.work(JOB_RESUME_ANALYSIS, {
    batchSize: 1,
    pollingIntervalSeconds: 10,
  }, async (job) => {
    const jobRecord = Array.isArray(job) ? job[0] : job;
    const parsed = ResumeAnalysisJobSchema.safeParse((jobRecord as any).data);
    if (!parsed.success) {
      console.error("[boss] invalid payload", parsed.error.flatten());
      throw new Error("Invalid job payload");
    }

    const { resumePath, resumeText, candidateHint, maxChars } = parsed.data;
    console.log(`[boss] analyzing resume${resumePath ? `: ${resumePath}` : ""}`);

    try {
      const result = await runResumeAnalysis({ resumePath, resumeText, candidateHint, maxChars });

      const stagehandEnabled = !!process.env.BROWSERBASE_API_KEY || !!process.env.BROWSERBASE_PROJECT_ID;
      let hostedAnalyses = [] as any[];

      if (stagehandEnabled) {
        const sourceText = resumeText || JSON.stringify(result);
        const links = extractHostedLinks(sourceText);
        console.log(`[boss] hosted links detected:`, links);

        for (const url of links) {
          try {
            const analysis = await exploreHostedApp({
              url,
              projectDescription: candidateHint ?? (result as any)?.summary ?? result ?? ""
            });
            hostedAnalyses.push(analysis);
            console.log(`[boss] stagehand done: ${url}`);
          } catch (e) {
            console.warn(`[boss] stagehand failed for ${url}:`, (e as Error).message);
          }
        }
      } else {
        console.log("[boss] Stagehand skipped (missing Browserbase env).");
      }

      const resultObj =
      typeof result === "object" && result !== null
        ? result
        : { full: String(result) }; 
      const enriched = { ...resultObj, hostedAnalyses };

      await writeOutput({ outFilePath: outputFile, content: JSON.stringify(enriched, null, 2) });
      console.log("output", enriched);

      return { candidateHint: candidateHint ?? null, result: enriched };
    } catch (err) {
      console.error("[boss] job failed:", err);
      throw err; // let pg-boss retry
    } finally {
      // optional: keep Stagehand open across jobs for speed;
      // if you want to close per job:
      await closeStagehand();
    }
  });

  const shutdown = async () => {
    console.log("[boss] stopping...");
    await boss.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error("[boss] fatal", e);
  process.exit(1);
});
