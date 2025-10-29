import "dotenv/config";
import { query, type Options, type ToolInput } from "@anthropic-ai/claude-agent-sdk";
import { pdfToText } from "pdf-ts";
import fs from "fs/promises";
import { z } from "zod";

// ---------- config ----------
const PDF_PATH = process.argv[2] ?? "/Users/manojha/Downloads/mine/Sujay_J_CV.pdf";
const LLM_PROVIDER = (process.env.LLM_PROVIDER || "anthropic").toLowerCase();

// ---------- helpers ----------
function chunkText(s: string, max = 8000) {
  const chunks: string[] = [];
  for (let i = 0; i < s.length; i += max) chunks.push(s.slice(i, i + max));
  return chunks;
}

function extractGithubHandle(text: string): string | null {
  // Common patterns: URLs and standalone handles
  const urlMatch = text.match(/github\.com\/([A-Za-z0-9-]{1,39})/i);
  if (urlMatch?.[1]) return urlMatch[1];

  const handleMatch = text.match(/\bGitHub[:\s@-]*([A-Za-z0-9-]{1,39})\b/);
  if (handleMatch?.[1]) return handleMatch[1];

  return null;
}

// ---------- schema ----------
const ResumeAnalysisSchema = z.object({
  candidate: z.object({
    name: z.string().nullable().optional(),
    location: z.string().nullable().optional(),
    years_experience: z.number().nullable().optional(),
    github_username_inferred: z.string().nullable().optional(),
  }),
  summary: z.string(),                               // high-level professional summary
  core_skills: z.array(z.string()),                  // normalized skill list
  tools_and_tech: z.array(z.string()),               // frameworks, libs, cloud, DBs, etc.
  notable_projects: z.array(z.object({
    name: z.string(),
    description: z.string(),
    tech: z.array(z.string()).optional(),
    link: z.string().url().optional(),
  })).optional(),
  roles: z.array(z.object({
    title: z.string().optional(),
    company: z.string().optional(),
    period: z.string().optional(),
    highlights: z.array(z.string()).optional(),
  })).optional(),
  education: z.array(z.object({
    institution: z.string().optional(),
    degree: z.string().optional(),
    period: z.string().optional(),
  })).optional(),
  suggested_roles: z.array(z.string()).optional(),   // e.g., "Platform Engineer", "Terraform Dev"
  github_repos_matched: z.array(z.object({
    repo: z.string(),                                 // owner/name
    reason_match: z.string(),                         // why relevant to resume
    url: z.string().url()
  })).optional()
});

// ---------- tool policy ----------
const DISALLOWED = new Set([
  "Bash","Write","Edit","MultiEdit","NotebookEdit","KillBash","TodoWrite"
]);

const canUseTool: Options["canUseTool"] = async (toolName: string, input: ToolInput) => {
  if (DISALLOWED.has(toolName)) {
    return { behavior: "deny", message: `Blocked tool: ${toolName}`, interrupt: false };
  }
  // allow all others (e.g., GitHub MCP tools)
  return { behavior: "allow", updatedInput: input };
};

// ---------- options ----------
const options: Options = {
  cwd: process.cwd(),
  permissionMode: "bypassPermissions",
  canUseTool,
  // If both Anthropic and OpenAI keys exist, agent SDK usually prefers Anthropic—force provider by env if needed.
  // (The provider selection is handled internally by the SDK + your env keys.)
  mcpServers: {
    github: {
      type: "http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: process.env.GITHUB_TOKEN
        ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, "X-MCP-Readonly": "true" }
        : undefined,
    },
  },
};

// ---------- main ----------
async function main() {
  // 1) Load + extract PDF text
  const pdf = await fs.readFile(PDF_PATH);
  const text = await pdfToText(pdf);
  const chunks = chunkText(text, 8000);
  const ghUser = extractGithubHandle(text);

  // 2) Build the instruction (include chunks; model may use MCP to fetch GitHub repos)
  const instruction = `
You are analyzing a candidate resume. Provide a **structured** JSON response validating against the given schema.

Rules:
- Summarize skills, tools, experience, notable projects, roles, education.
- Normalize technology names (e.g., "GCP" not "Google cloud platform").
- If a GitHub username can be inferred (${ghUser ?? "none"}), use the **GitHub MCP** tools (read-only) to find up to 5 relevant public repos, and map them to resume projects; include "github_repos_matched".
- Do **NOT** use any local shell/CLI tools.

Resume text (may be chunked):
${chunks.map((c, i) => `--- CHUNK ${i + 1} ---\n${c}`).join("\n")}
`;

  // 3) Stream the analysis (JSON object expected)
  const schemaNote = `Schema (Zod): ${ResumeAnalysisSchema.toString()}`;

  let raw = "";
  for await (const msg of query({
    prompt: `${instruction}\n\n${schemaNote}\nReturn ONLY JSON.`,
    options
  })) {
    raw += typeof msg === "string" ? msg : JSON.stringify(msg);
  }

  // 4) Try to parse & validate
  let parsed: unknown;
  try {
    // The model may surround JSON with text; try to find the first JSON block.
    const match = raw.match(/\{[\s\S]*\}$/);
    parsed = match ? JSON.parse(match[0]) : JSON.parse(raw);
  } catch {
    console.error("Could not parse model output as JSON. Raw:\n", raw.slice(0, 2000));
    process.exit(1);
  }

  const validated = ResumeAnalysisSchema.safeParse(parsed);
  if (!validated.success) {
    console.error("Schema validation failed:", validated.error.flatten());
    console.error("Raw (first 2k):", raw.slice(0, 2000));
    process.exit(1);
  }

  console.log(JSON.stringify(validated.data, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});