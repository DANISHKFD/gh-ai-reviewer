import "dotenv/config";
import crypto from "crypto";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI } from "@google/genai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const SERVER_GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";

// ---------- Helpers ----------

function parseRepoUrl(input) {
  const cleaned = input.trim().replace(/\.git$/, "").replace(/\/$/, "");
  const match = cleaned.match(
    /github\.com[/:]([^/]+)\/([^/]+?)(?:\/tree\/([^/]+))?$/i
  );
  if (!match) throw new Error("That doesn't look like a valid GitHub repo URL.");
  return { owner: match[1], repo: match[2], refHint: match[3] || null };
}

function ghHeaders(token) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "gh-ai-reviewer-app",
  };
  const t = token || SERVER_GITHUB_TOKEN;
  if (t) headers.Authorization = `Bearer ${t}`;
  return headers;
}

async function ghJson(url, token, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { ...ghHeaders(token), ...(opts.headers || {}) } });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GitHub API ${res.status} on ${url}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

// File-selection rules: skip binaries, huge lockfiles, vendored/build dirs.
const SKIP_DIR_RE = /(^|\/)(node_modules|dist|build|vendor|\.git|\.next|target|coverage|__pycache__|\.venv|venv)(\/|$)/i;
const SKIP_FILE_RE = /\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|pdf|zip|gz|tar|mp4|mp3|mov|avi|lock|min\.js|min\.css|map)$/i;
const PRIORITY_NAMES = /^(readme(\.md)?|package\.json|requirements\.txt|pyproject\.toml|go\.mod|cargo\.toml|pom\.xml|composer\.json|dockerfile|makefile|main\.(py|js|ts|go|rs|java)|index\.(js|ts))$/i;

function scoreFile(p) {
  const base = p.split("/").pop().toLowerCase();
  let score = 0;
  if (PRIORITY_NAMES.test(base)) score += 100;
  const depth = p.split("/").length;
  score += Math.max(0, 10 - depth); // shallower files score higher
  if (/\.(md)$/i.test(base)) score += 20;
  if (/\.(js|ts|jsx|tsx|py|go|rs|java|rb|php|c|cpp|cs)$/i.test(base)) score += 5;
  return score;
}

async function getDefaultBranch(owner, repo, token) {
  const info = await ghJson(`https://api.github.com/repos/${owner}/${repo}`, token);
  return info.default_branch;
}

async function getRepoTree(owner, repo, branch, token) {
  const refData = await ghJson(
    `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    token
  );
  return (refData.tree || []).filter(
    (item) =>
      item.type === "blob" &&
      !SKIP_DIR_RE.test(item.path) &&
      !SKIP_FILE_RE.test(item.path) &&
      (item.size || 0) < 60000 // skip anything bigger than ~60KB
  );
}

async function fetchFileContent(owner, repo, filePath, ref, token) {
  const url = `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(ref)}/${filePath
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
  const res = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) return null;
  return res.text();
}

async function buildRepoContext(owner, repo, branch, token) {
  const tree = await getRepoTree(owner, repo, branch, token);
  const ranked = tree.sort((a, b) => scoreFile(b.path) - scoreFile(a.path));

  const MAX_FILES = 25;
  const MAX_TOTAL_CHARS = 90000;
  const picked = [];
  let totalChars = 0;

  for (const item of ranked) {
    if (picked.length >= MAX_FILES || totalChars >= MAX_TOTAL_CHARS) break;
    const content = await fetchFileContent(owner, repo, item.path, branch, token);
    if (content == null) continue;
    const trimmed = content.slice(0, 12000); // cap individual file size in prompt
    picked.push({ path: item.path, content: trimmed });
    totalChars += trimmed.length;
  }

  return {
    fileTree: tree.map((t) => t.path),
    files: picked,
  };
}

// ---------- Analysis cache ----------
// Keeps the fetched repo context (file tree + file contents) around between
// the summary call and the follow-up suggestions/custom-prompt/refine calls,
// so those don't have to re-fetch everything from GitHub.
const analysisCache = new Map(); // analysisId -> { owner, repo, branch, context, createdAt }
const ANALYSIS_TTL_MS = 60 * 60 * 1000;

function pruneAnalysisCache() {
  const cutoff = Date.now() - ANALYSIS_TTL_MS;
  for (const [id, entry] of analysisCache) {
    if (entry.createdAt < cutoff) analysisCache.delete(id);
  }
}

function getAnalysis(analysisId) {
  const entry = analysisCache.get(analysisId);
  if (!entry) throw new Error("This analysis has expired. Please re-run the review.");
  return entry;
}

// ---------- Prompts ----------

function buildContextBlock(owner, repo, branch, context) {
  const fileList = context.fileTree.slice(0, 300).join("\n");
  const fileBlocks = context.files
    .map((f) => `----- FILE: ${f.path} -----\n${f.content}`)
    .join("\n\n");
  return `Repository: ${owner}/${repo} (branch: ${branch})

FILE TREE:
${fileList}

FILE CONTENTS:
${fileBlocks}`;
}

function buildSummaryPrompt(owner, repo, branch, context) {
  return `You are a senior software engineer reviewing a GitHub repository.

${buildContextBlock(owner, repo, branch, context)}

Write a clear summary of what this project does, its architecture, and its main components, and list its tech stack (languages, frameworks, notable libraries).

Respond with ONLY valid JSON matching exactly this shape, no markdown fences, no commentary:
{
  "summary": "string, 3-6 sentences",
  "techStack": ["string", ...]
}`;
}

function buildSuggestionsPrompt(owner, repo, branch, context) {
  return `You are a senior software engineer reviewing a GitHub repository.

${buildContextBlock(owner, repo, branch, context)}

Propose 3 to 6 concrete, high-value improvements (bug fixes, missing error handling, security issues, readability, missing tests, docs, performance). For each suggestion that changes a specific existing file from the FILE CONTENTS above, include the COMPLETE new file content after applying the fix (not a diff, not a snippet - the full file, ready to commit). Only propose a full-file rewrite for files whose content you were actually given above.

Respond with ONLY valid JSON matching exactly this shape, no markdown fences, no commentary:
{
  "suggestions": [
    {
      "id": "string, short slug",
      "title": "string, short title",
      "description": "string, why this matters and what changes",
      "severity": "low" | "medium" | "high",
      "filePath": "string, exact path from FILE CONTENTS, or null if it's a general/repo-wide suggestion",
      "newContent": "string, full new file content, or null if filePath is null or the file wasn't in FILE CONTENTS"
    }
  ]
}`;
}

function buildCustomSuggestionPrompt(owner, repo, branch, context, userPrompt) {
  return `You are a senior software engineer making a specific, requested change to a GitHub repository.

${buildContextBlock(owner, repo, branch, context)}

The user asked for this specific change:
"""
${userPrompt}
"""

If this corresponds to one of the files in FILE CONTENTS above, make that change and return the COMPLETE new file content (not a diff or snippet). If it doesn't correspond to a specific file you were given above, describe it as a general suggestion with no file content (filePath and newContent both null).

Respond with ONLY valid JSON matching exactly this shape, no markdown fences, no commentary:
{
  "title": "string, short title summarizing the change",
  "description": "string, what changed and why",
  "severity": "low" | "medium" | "high",
  "filePath": "string, exact path from FILE CONTENTS, or null",
  "newContent": "string, full new file content, or null"
}`;
}

function buildRefinePrompt({ filePath, originalContent, currentContent, title, description, userPrompt }) {
  return `You are revising a previously proposed code change based on new feedback.

File: ${filePath || "(no specific file)"}
${originalContent != null ? `\nORIGINAL FILE CONTENT (before any proposed changes):\n${originalContent}\n` : ""}
CURRENT PROPOSED CONTENT:
${currentContent}

Original suggestion title: ${title || ""}
Original suggestion description: ${description || ""}

The user's feedback on this proposed change:
"""
${userPrompt}
"""

Apply the feedback and return the COMPLETE revised file content (not a diff or snippet).

Respond with ONLY valid JSON matching exactly this shape, no markdown fences, no commentary:
{
  "newContent": "string, full revised file content",
  "description": "string, brief updated description reflecting the revision"
}`;
}

let genAI = null;
function gemini() {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not set on the server. Add it to your .env file.");
  }
  if (!genAI) genAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return genAI;
}

async function callGeminiJson(prompt) {
  const ai = gemini();
  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: prompt,
    config: {
      responseMimeType: "application/json",
      temperature: 0.3,
    },
  });
  const text = response.text;
  try {
    return JSON.parse(text);
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    throw new Error("Gemini did not return valid JSON.");
  }
}

// ---------- Routes ----------

app.post("/api/analyze/summary", async (req, res) => {
  try {
    const { repoUrl, githubToken } = req.body;
    if (!repoUrl) return res.status(400).json({ error: "repoUrl is required." });

    const { owner, repo, refHint } = parseRepoUrl(repoUrl);
    const branch = refHint || (await getDefaultBranch(owner, repo, githubToken));
    const context = await buildRepoContext(owner, repo, branch, githubToken);

    if (context.files.length === 0) {
      return res.status(404).json({ error: "Couldn't read any files from that repo. Check the URL and, if it's private, provide a token." });
    }

    const result = await callGeminiJson(buildSummaryPrompt(owner, repo, branch, context));

    pruneAnalysisCache();
    const analysisId = crypto.randomUUID();
    analysisCache.set(analysisId, { owner, repo, branch, context, createdAt: Date.now() });

    res.json({
      analysisId,
      owner,
      repo,
      branch,
      fileCount: context.fileTree.length,
      analyzedFileCount: context.files.length,
      ...result,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Summary failed." });
  }
});

app.post("/api/analyze/suggestions", async (req, res) => {
  try {
    const { analysisId } = req.body;
    if (!analysisId) return res.status(400).json({ error: "analysisId is required." });
    const { owner, repo, branch, context } = getAnalysis(analysisId);

    const result = await callGeminiJson(buildSuggestionsPrompt(owner, repo, branch, context));
    res.json({ suggestions: result.suggestions || [] });
  } catch (err) {
    console.error(err);
    res.status(err.message.includes("expired") ? 404 : 500).json({ error: err.message || "Fetching suggestions failed." });
  }
});

app.post("/api/suggestions/custom", async (req, res) => {
  try {
    const { analysisId, prompt } = req.body;
    if (!analysisId) return res.status(400).json({ error: "analysisId is required." });
    if (!prompt || !prompt.trim()) return res.status(400).json({ error: "A prompt describing the change is required." });
    const { owner, repo, branch, context } = getAnalysis(analysisId);

    const result = await callGeminiJson(buildCustomSuggestionPrompt(owner, repo, branch, context, prompt.trim()));
    res.json({ suggestion: result });
  } catch (err) {
    console.error(err);
    res.status(err.message.includes("expired") ? 404 : 500).json({ error: err.message || "Generating that suggestion failed." });
  }
});

app.post("/api/suggestions/refine", async (req, res) => {
  try {
    const { analysisId, filePath, currentContent, title, description, prompt } = req.body;
    if (!analysisId) return res.status(400).json({ error: "analysisId is required." });
    if (!currentContent) return res.status(400).json({ error: "currentContent is required." });
    if (!prompt || !prompt.trim()) return res.status(400).json({ error: "A prompt describing the feedback is required." });
    const { context } = getAnalysis(analysisId);

    const original = context.files.find((f) => f.path === filePath);
    const result = await callGeminiJson(
      buildRefinePrompt({
        filePath,
        originalContent: original ? original.content : null,
        currentContent,
        title,
        description,
        userPrompt: prompt.trim(),
      })
    );
    res.json({ newContent: result.newContent, description: result.description || description });
  } catch (err) {
    console.error(err);
    res.status(err.message.includes("expired") ? 404 : 500).json({ error: err.message || "Refining that suggestion failed." });
  }
});

app.post("/api/apply", async (req, res) => {
  try {
    const { repoUrl, githubToken, branch, suggestions } = req.body;
    if (!githubToken) {
      return res.status(400).json({ error: "A GitHub personal access token with repo write access is required to apply changes." });
    }
    if (!Array.isArray(suggestions) || suggestions.length === 0) {
      return res.status(400).json({ error: "No suggestions with file changes were selected." });
    }

    const { owner, repo } = parseRepoUrl(repoUrl);
    const baseBranch = branch || (await getDefaultBranch(owner, repo, githubToken));

    // 1. Get the SHA of the base branch tip
    const baseRef = await ghJson(
      `https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
      githubToken
    );
    const baseSha = baseRef.object.sha;

    // 2. Create a new branch
    const newBranchName = `ai-review/${Date.now()}`;
    await ghJson(`https://api.github.com/repos/${owner}/${repo}/git/refs`, githubToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: `refs/heads/${newBranchName}`, sha: baseSha }),
    });

    // 3. Commit each changed file to the new branch
    const applied = [];
    for (const s of suggestions) {
      if (!s.filePath || !s.newContent) continue;

      let existingSha;
      try {
        const existing = await ghJson(
          `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURIComponent(s.filePath)}?ref=${encodeURIComponent(newBranchName)}`,
          githubToken
        );
        existingSha = existing.sha;
      } catch {
        existingSha = undefined; // file doesn't exist yet, will be created
      }

      await ghJson(
        `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURIComponent(s.filePath)}`,
        githubToken,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: `AI review: ${s.title || s.filePath}`,
            content: Buffer.from(s.newContent, "utf-8").toString("base64"),
            branch: newBranchName,
            ...(existingSha ? { sha: existingSha } : {}),
          }),
        }
      );
      applied.push(s.filePath);
    }

    if (applied.length === 0) {
      return res.status(400).json({ error: "None of the selected suggestions had file changes to apply." });
    }

    // 4. Open a pull request
    const prBody = suggestions
      .filter((s) => applied.includes(s.filePath))
      .map((s) => `- **${s.title}**: ${s.description}`)
      .join("\n");

    const pr = await ghJson(`https://api.github.com/repos/${owner}/${repo}/pulls`, githubToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: `AI-suggested improvements (${applied.length} file${applied.length > 1 ? "s" : ""})`,
        head: newBranchName,
        base: baseBranch,
        body: `This pull request was generated automatically after an AI review.\n\n${prBody}`,
      }),
    });

    res.json({ prUrl: pr.html_url, branch: newBranchName, filesChanged: applied });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || "Applying changes failed." });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`gh-ai-reviewer running at http://localhost:${PORT}`));
