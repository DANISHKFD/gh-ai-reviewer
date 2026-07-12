# Repo Reviewer

Paste a GitHub repo URL, get an AI-generated summary of what it does, and a
list of concrete suggested code changes — each one a full, ready-to-commit
file. Select the ones you like and it opens a real pull request for you.

Backend: Node + Express. AI: Google Gemini (`@google/genai`). No frontend
framework — plain HTML/CSS/JS served by Express.

## How it works

1. You paste a repo URL (e.g. `https://github.com/expressjs/express`).
2. The server fetches the repo's file tree from the GitHub API, picks the
   most relevant files (READMEs, manifests, source files — skipping
   `node_modules`, build output, binaries, lockfiles), and reads their content.
3. It sends that context to Gemini and asks for: a plain-English summary,
   the tech stack, and 3–6 concrete improvement suggestions. Where a
   suggestion touches a file it actually read, Gemini returns the *complete*
   fixed file content.
4. You tick the suggestions you want. Clicking "Open pull request" makes the
   server create a branch, commit each changed file via the GitHub Contents
   API, and open a PR back to the repo's default branch.

## Setup

```bash
npm install
cp .env.example .env
```

Edit `.env`:

```
GEMINI_API_KEY=your_key_from_https://aistudio.google.com/app/apikey
```

That's the only required value. Then run:

```bash
npm start
```

Open http://localhost:3000.

## Notes on tokens

- **Reading public repos** works with no GitHub token at all, though you'll
  hit GitHub's low unauthenticated rate limit (60 req/hour) faster. Paste a
  read-only personal access token in the "Private repo, or hitting rate
  limits?" box to raise that limit, or to read a private repo.
- **Opening a pull request** always requires a token, entered in the bar at
  the bottom of the page, with the `repo` scope (write access) on that
  repository. It's sent only with that one request and never written to
  disk.
- Never commit a real token into `.env` and push it anywhere public. The
  `GITHUB_TOKEN` var in `.env` is optional and only used server-side to
  raise read rate limits — it is not used for writing/opening PRs.

## Limits / things to know

- Large repos are sampled, not fully ingested: up to ~25 files and ~90,000
  characters of code are sent to Gemini, prioritizing README, manifest
  files (`package.json`, `pyproject.toml`, etc.) and shallow source files.
  Very large monorepos will only get a partial review.
- Suggestions that aren't tied to one of the files actually read (e.g. "add
  a CI pipeline") show up as general notes without an applicable diff.
- Applying changes creates a new branch per run (`ai-review/<timestamp>`)
  and one PR — it never pushes straight to your default branch.

## Project structure

```
server.js          Express app + GitHub/Gemini integration
public/index.html  Page markup
public/style.css   Styling
public/app.js      Frontend logic (fetch, render, apply)
```
I think pushed?
