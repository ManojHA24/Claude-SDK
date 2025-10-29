import "dotenv/config";
import PgBoss from "pg-boss";
import { JOB_RESUME_ANALYSIS } from "./jobs/resume-analysis.types.js";

const candidateHint = "/Users/manojha/Downloads/mine/My_resume_01.pdf";

async function main() {
  const boss = new PgBoss({
    connectionString: process.env.DATABASE_URL!,
    // schema: process.env.PGBOSS_SCHEMA,
  });
  await boss.start();
  await boss.createQueue(JOB_RESUME_ANALYSIS);

  const payload = { resumePath: candidateHint, candidateHint };

  const id = await boss.send(JOB_RESUME_ANALYSIS, payload, {
    retryLimit: 3,
    retryDelay: 30,
    expireInSeconds: 300,
    // prevent duplicates for same input (optional)
    singletonKey: `path:${payload.resumePath}`,
  });

  console.log(`[boss] enqueued ${JOB_RESUME_ANALYSIS} (${id})`);
  await boss.stop();
}

main().catch(e => {
  console.error("[boss] enqueue error", e);
  process.exit(1);
});