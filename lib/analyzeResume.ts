import { query } from "@anthropic-ai/claude-agent-sdk";
import { pdfToText } from "pdf-ts";
import fs from "fs/promises";
import path from "path";

/**
 * Try to load Stagehand dynamically. If not present, return null.
 * Stagehand example lib name assumed as "stagehand" with a minimal API:
 *   const sh = new Stagehand();
 *   await sh.init();                      // optional depending on lib
 *   const summary = await sh.describe(url, { maxChars?: number });
 */
async function loadStagehand() {
  try {
    // @ts-ignore - dynamic import if available
    const mod = await import("stagehand");
    // common shapes: { Stagehand } or default export
    const Stagehand = (mod as any).Stagehand ?? (mod as any).default ?? null;
    if (!Stagehand) return null;
    const sh = new Stagehand();
    if (typeof sh.init === "function") {
      await sh.init();
    }
    return sh;
  } catch {
    return null;
  }
}

/** Naive fallback page summarizer without external deps. */
async function fallbackDescribe(url: string, maxChars = 700): Promise<string> {
  try {
    const res = await fetch(url, { redirect: "follow" });
    const html = await res.text();

    // crude title/meta extraction
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const title = titleMatch?.[1]?.trim();

    const metaDescMatch = html.match(
      /<meta\s+name=["']description["']\s+content=["']([^"']+)["'][^>]*>/i
    );
    const metaOgMatch = html.match(
      /<meta\s+property=["']og:description["']\s+content=["']([^"']+)["'][^>]*>/i
    );
    const meta = (metaDescMatch?.[1] ?? metaOgMatch?.[1] ?? "").trim();

    // super-light text fallback (strip tags, collapse spaces)
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    const body = bodyMatch?.[1] ?? html;
    const text = body
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    const snippet = meta || text.slice(0, maxChars);
    return [title, snippet].filter(Boolean).join(" — ").slice(0, maxChars);
  } catch {
    return "Could not fetch site for description.";
  }
}

export async function runResumeAnalysis(input: {
  resumePath?: string;
  resumeText?: string;
  candidateHint?: string;
  maxChars?: number;
}) {
  const { resumePath, candidateHint, maxChars = 35_000 } = input;

  // 1) Load/derive resumeText
  let resumeText = input.resumeText ?? "";
  if (!resumeText) {
    if (!resumePath) throw new Error("Provide resumePath or resumeText");
    const buf = await fs.readFile(resumePath);
    const ext = path.extname(resumePath).toLowerCase();
    if (ext === ".pdf") {
      resumeText = await pdfToText(buf);
    } else {
      // assume utf8 text files (txt/md/json)
      resumeText = buf.toString("utf8");
    }
  }

  // Safety truncation
  if (resumeText.length > maxChars) {
    resumeText = resumeText.slice(0, maxChars) + "\n...[truncated]...";
  }

  // 2) Claude Agent SDK options – GitHub MCP in read-only
  const options: any = {
    cwd: process.cwd(),
    permissionMode: "bypassPermissions",
    // Optional hardening: block shell/file tools
    disallowedTools: ["Bash","Write","Edit","MultiEdit","NotebookEdit","KillBash","TodoWrite"],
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

  // 3) STRICT prompt: have the model INFER hosted links (no code extraction) and output final JSON
  const analysisPrompt = `
You are connected to the GitHub MCP server. Only use MCP tools; do NOT use Bash or local CLI.
Work in read-only mode.

Task:
1) Analyze the resume text below.
2) Produce a SINGLE final JSON object with EXACTLY this shape (no prose outside JSON):

{
  "summary_25w": "string (<=25 words)",
  "tools_by_category_25w": "string (<=25 words, grouped compactly)",
  "github_repos": [
    { "name": "string", "url": "string", "reason": "string" }
  ],
  "hosted_links": [
    "https://example.com", "https://app.example.org"
  ]
}

Rules:
- "hosted_links": infer any hosted websites the candidate likely owns or references (portfolio, live app/demo). Use only AI inference from resume content; do NOT fabricate impossible domains. Include up to 5, de-duplicate, prefer HTTPS.
- For "github_repos": If a GitHub profile is shown or inferable from the resume (e.g., a username), use the GitHub MCP server to find relevant public repositories that match the described projects. Be conservative. Up to 5 items.

${candidateHint ? `Candidate hint: ${candidateHint}` : ""}

RESUME TEXT:
${resumeText}

Return only the JSON.`;

  // 4) Stream & collect output
  let raw = "";
  for await (const msg of query({ prompt: analysisPrompt, options })) {
    raw += typeof msg === "string" ? msg : JSON.stringify(msg) + "\n";
  }

  // 5) Try to extract/parse the JSON block from model output
  let parsed: {
    summary_25w?: string;
    tools_by_category_25w?: string;
    github_repos?: Array<{ name: string; url: string; reason: string }>;
    hosted_links?: string[];
  } = {};

  const jsonMatch =
    raw.match(/```json\s*([\s\S]*?)```/i)?.[1] ||
    raw.match(/\{[\s\S]*\}$/)?.[0]; // fallback: last JSON-looking object

  if (jsonMatch) {
    try {
      parsed = JSON.parse(jsonMatch);
    } catch {
      // keep parsed as {}
    }
  }

  // Ensure arrays
  const hostedLinks = Array.isArray(parsed.hosted_links) ? parsed.hosted_links : [];
  const repos = Array.isArray(parsed.github_repos) ? parsed.github_repos : [];

  // 6) For each hosted link, fetch a short description using Stagehand if available, else fallback
  const sh = await loadStagehand();
  const projects_with_descriptions: Array<{
    url: string;
    description: string;
    via: "stagehand" | "fallback";
  }> = [];

  for (const url of hostedLinks) {
    // basic URL sanity
    if (typeof url !== "string" || !/^(https|http):\/\/\S+/i.test(url)) continue;

    try {
      if (sh && typeof (sh as any).describe === "function") {
        const desc = await (sh as any).describe(url, { maxChars: 700 });
        projects_with_descriptions.push({
          url,
          description: typeof desc === "string" ? desc : JSON.stringify(desc),
          via: "stagehand",
        });
      } else {
        const desc = await fallbackDescribe(url, 700);
        projects_with_descriptions.push({ url, description: desc, via: "fallback" });
      }
    } catch {
      projects_with_descriptions.push({
        url,
        description: "Failed to summarize this site.",
        via: sh ? "stagehand" : "fallback",
      });
    }
  }

  // 7) Return a tidy result object suitable for rendering or storing
  const result = {
    summary_25w: parsed.summary_25w ?? "",
    tools_by_category_25w: parsed.tools_by_category_25w ?? "",
    github_repos: repos,
    hosted_links: hostedLinks,
    projects_with_descriptions, // ← place these under your "Projects" section
    raw_model_output: raw.trim(), // optional: keep for debugging
  };

  return result;
}

// import { query } from "@anthropic-ai/claude-agent-sdk";
// import { pdfToText } from "pdf-ts";
// import fs from "fs/promises";
// import path from "path";

// export async function runResumeAnalysis(input: {
//   resumePath?: string;
//   resumeText?: string;
//   candidateHint?: string;
//   maxChars?: number;
// }) {
//   const { resumePath, candidateHint, maxChars = 35_000 } = input;

//   // 1) Load/derive resumeText
//   let resumeText = input.resumeText ?? "";
//   if (!resumeText) {
//     if (!resumePath) throw new Error("Provide resumePath or resumeText");
//     const buf = await fs.readFile(resumePath);
//     const ext = path.extname(resumePath).toLowerCase();
//     if (ext === ".pdf") {
//       resumeText = await pdfToText(buf);
//     } else {
//       // assume utf8 text files (txt/md/json)
//       resumeText = buf.toString("utf8");
//     }
//   }

//   // Safety truncation
//   if (resumeText.length > maxChars) {
//     resumeText = resumeText.slice(0, maxChars) + "\n...[truncated]...";
//   }

//   // 2) Claude Agent SDK options – GitHub MCP in read-only
//   const options: any = {
//     cwd: process.cwd(),
//     permissionMode: "bypassPermissions",
//     // Optional hardening: block shell/file tools
//     disallowedTools: ["Bash","Write","Edit","MultiEdit","NotebookEdit","KillBash","TodoWrite"],
//     mcpServers: {
//       github: {
//         type: "http",
//         url: "https://api.githubcopilot.com/mcp/",
//         headers: process.env.GITHUB_TOKEN
//           ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, "X-MCP-Readonly": "true" }
//           : undefined,
//       },
//     },
//   };

//   // 3) Prompt (your original, lightly structured)
//   const analysisPrompt = `
// You are connected to the GitHub MCP server. Only use MCP tools; do NOT use Bash or local CLI.
// Work in read-only mode.

// Analyze the following resume and return:
// - A concise summary of the candidate's skills and experience, rate it for SDE role in 25 words.
// - A list of tools and technologies mentioned (group by category: languages, cloud/IaC/DevOps, frameworks, data, etc.) in 25 words
// - If a GitHub profile is shown or inferable from the resume (e.g., a username), use the GitHub MCP server to find relevant public repositories that match the described projects.
//   - If no direct repo links are in the resume, try to match by username + keywords in project or description (conservative).
//   - Return up to 5 relevant repos with name, url, and one-line reason.

// ${candidateHint ? `Candidate hint: ${candidateHint}` : ""}

// RESUME TEXT:
// ${resumeText}
// `;

//   // 4) Stream & collect output
//   let output = "";
//   for await (const msg of query({ prompt: analysisPrompt, options })) {
//     output += typeof msg === "string" ? msg : JSON.stringify(msg) + "\n";
//   }

//   return output.trim();
// }
