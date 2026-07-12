const form = document.getElementById("analyze-form");
const repoUrlInput = document.getElementById("repo-url");
const githubTokenInput = document.getElementById("github-token");
const analyzeBtn = document.getElementById("analyze-btn");
const statusLine = document.getElementById("status-line");
const pipeline = document.getElementById("pipeline");
const results = document.getElementById("results");
const errorBanner = document.getElementById("error-banner");
const applyBar = document.getElementById("apply-bar");
const applyBtn = document.getElementById("apply-btn");
const applyToken = document.getElementById("apply-token");
const applyCount = document.getElementById("apply-count");
const applyStatus = document.getElementById("apply-status");
const customPromptBox = document.getElementById("custom-prompt-box");
const customPromptInput = document.getElementById("custom-prompt-input");
const customPromptBtn = document.getElementById("custom-prompt-btn");
const customPromptStatus = document.getElementById("custom-prompt-status");
const suggestionsLoading = document.getElementById("suggestions-loading");
const suggestionsError = document.getElementById("suggestions-error");
const suggestionsList = document.getElementById("suggestions-list");

let currentAnalysisId = null;
let currentRepoUrl = "";
let currentBranch = "";
let suggestions = [];
let editedContent = new Map(); // suggestion id -> user-edited file content

const STAGES = ["fetch", "read", "summarize", "suggest"];

function setStage(name, state) {
  const el = pipeline.querySelector(`[data-stage="${name}"]`);
  if (!el) return;
  el.classList.remove("active", "done");
  if (state) el.classList.add(state);
}

function resetPipeline() {
  STAGES.forEach((s) => setStage(s, null));
}

function runFakeSummaryProgress() {
  // Gives the first three stages a sense of motion while the summary call runs.
  const stages = ["fetch", "read", "summarize"];
  const timings = [0, 700, 1800];
  stages.forEach((stage, i) => {
    setTimeout(() => {
      stages.slice(0, i).forEach((s) => setStage(s, "done"));
      setStage(stage, "active");
    }, timings[i]);
  });
}

function showError(message) {
  errorBanner.textContent = message;
  errorBanner.classList.remove("hidden");
}

function clearError() {
  errorBanner.classList.add("hidden");
  errorBanner.textContent = "";
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearError();
  results.classList.add("hidden");
  applyBar.classList.add("hidden");
  customPromptBox.classList.add("hidden");
  suggestionsList.innerHTML = "";
  suggestionsError.classList.add("hidden");
  suggestionsLoading.classList.add("hidden");
  currentAnalysisId = null;
  currentBranch = "";
  suggestions = [];
  editedContent.clear();

  const repoUrl = repoUrlInput.value.trim();
  currentRepoUrl = repoUrl;
  const githubToken = githubTokenInput.value.trim();

  analyzeBtn.disabled = true;
  analyzeBtn.textContent = "Reviewing…";
  statusLine.textContent = "Talking to GitHub and Gemini — this can take a bit for larger repos.";
  resetPipeline();
  runFakeSummaryProgress();

  let summaryData;
  try {
    const res = await fetch("/api/analyze/summary", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoUrl, githubToken: githubToken || undefined }),
    });
    summaryData = await res.json();
    if (!res.ok) throw new Error(summaryData.error || "Analysis failed.");
  } catch (err) {
    resetPipeline();
    statusLine.textContent = "";
    showError(err.message);
    analyzeBtn.disabled = false;
    analyzeBtn.textContent = "Review this repo";
    return;
  }

  ["fetch", "read", "summarize"].forEach((s) => setStage(s, "done"));
  currentAnalysisId = summaryData.analysisId;
  currentBranch = summaryData.branch;
  statusLine.textContent = `Summarized ${summaryData.analyzedFileCount} of ${summaryData.fileCount} files on ${summaryData.branch} — fetching suggestions…`;
  renderSummary(summaryData);
  results.classList.remove("hidden");
  customPromptBox.classList.remove("hidden");
  results.scrollIntoView({ behavior: "smooth", block: "start" });

  await loadSuggestions(summaryData);

  analyzeBtn.disabled = false;
  analyzeBtn.textContent = "Review this repo";
});

async function loadSuggestions(summaryData) {
  setStage("suggest", "active");
  suggestionsLoading.classList.remove("hidden");
  suggestionsError.classList.add("hidden");
  try {
    const res = await fetch("/api/analyze/suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ analysisId: currentAnalysisId }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Fetching suggestions failed.");
    setStage("suggest", "done");
    statusLine.textContent = `Done — analyzed ${summaryData.analyzedFileCount} of ${summaryData.fileCount} files on ${summaryData.branch}.`;
    suggestions = data.suggestions || [];
    renderSuggestions();
  } catch (err) {
    setStage("suggest", null);
    statusLine.textContent = "";
    suggestionsError.textContent = err.message;
    suggestionsError.classList.remove("hidden");
  } finally {
    suggestionsLoading.classList.add("hidden");
  }
}

function renderSummary(data) {
  document.getElementById("repo-title").textContent = `${data.owner}/${data.repo}`;
  document.getElementById("repo-summary").textContent = data.summary;

  const techEl = document.getElementById("tech-stack");
  techEl.innerHTML = "";
  (data.techStack || []).forEach((t) => {
    const chip = document.createElement("span");
    chip.className = "tech-chip";
    chip.textContent = t;
    techEl.appendChild(chip);
  });

  document.getElementById("meta-row").textContent =
    `branch: ${data.branch} · files scanned: ${data.fileCount} · files read in full: ${data.analyzedFileCount}`;
}

function renderSuggestions() {
  suggestionsList.innerHTML = "";
  suggestions.forEach((s) => suggestionsList.appendChild(renderSuggestion(s)));
  updateApplyBarVisibility();
  updateApplyCount();
}

function updateApplyBarVisibility() {
  const hasApplicable = suggestions.some((s) => s.filePath && s.newContent);
  applyBar.classList.toggle("hidden", !hasApplicable);
}

function renderSuggestion(s) {
  const card = document.createElement("div");
  card.className = "suggestion-card";
  const canApply = Boolean(s.filePath && s.newContent);

  // ---- Collapsed bar (always visible) ----
  const bar = document.createElement("div");
  bar.className = "suggestion-bar";

  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.disabled = !canApply;
  checkbox.dataset.id = s.id;
  checkbox.addEventListener("click", (e) => e.stopPropagation());
  checkbox.addEventListener("change", updateApplyCount);

  const barMain = document.createElement("div");
  barMain.className = "suggestion-bar-main";

  const titleRow = document.createElement("div");
  titleRow.className = "suggestion-title-row";
  titleRow.innerHTML = `
    <h3>${escapeHtml(s.title || "Suggestion")}</h3>
    <span class="severity ${s.severity || "medium"}">${s.severity || "medium"}</span>
    ${s.source === "custom" ? '<span class="custom-chip">custom</span>' : ""}
  `;

  const fileLine = document.createElement("div");
  fileLine.className = "suggestion-file";
  fileLine.textContent = s.filePath ? s.filePath : "general suggestion (no single file)";

  barMain.appendChild(titleRow);
  barMain.appendChild(fileLine);

  const chevron = document.createElement("span");
  chevron.className = "suggestion-chevron";
  chevron.textContent = "▸";

  bar.appendChild(checkbox);
  bar.appendChild(barMain);
  bar.appendChild(chevron);

  const panel = document.createElement("div");
  panel.className = "suggestion-panel hidden";

  bar.addEventListener("click", () => {
    const isHidden = panel.classList.toggle("hidden");
    chevron.textContent = isHidden ? "▸" : "▾";
    card.classList.toggle("expanded", !isHidden);
  });

  card.appendChild(bar);

  // ---- Expandable panel ----
  const desc = document.createElement("p");
  desc.className = "suggestion-desc";
  desc.textContent = s.description || "";
  panel.appendChild(desc);

  if (canApply) {
    const editorBar = document.createElement("div");
    editorBar.className = "editor-bar";
    const editedBadge = document.createElement("span");
    editedBadge.className = "edited-badge hidden";
    editedBadge.textContent = "edited";
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "reset-edit";
    resetBtn.textContent = "reset to AI suggestion";
    resetBtn.disabled = true;
    editorBar.appendChild(editedBadge);
    editorBar.appendChild(resetBtn);

    const textarea = document.createElement("textarea");
    textarea.className = "suggestion-editor";
    textarea.spellcheck = false;
    textarea.value = s.newContent;
    textarea.rows = Math.min(20, Math.max(6, s.newContent.split("\n").length));

    const syncEditedState = () => {
      const isEdited = textarea.value !== s.newContent;
      editedBadge.classList.toggle("hidden", !isEdited);
      resetBtn.disabled = !isEdited;
      if (isEdited) editedContent.set(s.id, textarea.value);
      else editedContent.delete(s.id);
    };

    textarea.addEventListener("input", syncEditedState);
    textarea.addEventListener("click", (e) => e.stopPropagation());
    resetBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      textarea.value = s.newContent;
      syncEditedState();
    });

    panel.appendChild(editorBar);
    panel.appendChild(textarea);
    panel.appendChild(buildRefineRow(s, textarea, desc, syncEditedState));
  }

  card.appendChild(panel);
  return card;
}

function buildRefineRow(s, textarea, desc, syncEditedState) {
  const refineRow = document.createElement("div");
  refineRow.className = "refine-row";

  const refineInput = document.createElement("input");
  refineInput.type = "text";
  refineInput.className = "refine-input";
  refineInput.placeholder = "Ask the AI to adjust this change…";
  refineInput.addEventListener("click", (e) => e.stopPropagation());

  const refineBtn = document.createElement("button");
  refineBtn.type = "button";
  refineBtn.className = "refine-btn";
  refineBtn.textContent = "Refine with AI";

  const refineStatus = document.createElement("span");
  refineStatus.className = "refine-status";

  const runRefine = async () => {
    const prompt = refineInput.value.trim();
    if (!prompt) {
      refineStatus.textContent = "Type feedback first.";
      return;
    }
    refineBtn.disabled = true;
    refineBtn.textContent = "Refining…";
    refineStatus.textContent = "";
    try {
      const res = await fetch("/api/suggestions/refine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          analysisId: currentAnalysisId,
          filePath: s.filePath,
          currentContent: textarea.value,
          title: s.title,
          description: s.description,
          prompt,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Refine failed.");
      textarea.value = data.newContent;
      textarea.rows = Math.min(20, Math.max(6, data.newContent.split("\n").length));
      if (data.description) {
        s.description = data.description;
        desc.textContent = data.description;
      }
      syncEditedState();
      refineInput.value = "";
    } catch (err) {
      refineStatus.textContent = err.message;
    } finally {
      refineBtn.disabled = false;
      refineBtn.textContent = "Refine with AI";
    }
  };

  refineBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    runRefine();
  });
  refineInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runRefine();
    }
  });

  refineRow.appendChild(refineInput);
  refineRow.appendChild(refineBtn);
  refineRow.appendChild(refineStatus);
  return refineRow;
}

function updateApplyCount() {
  const checked = document.querySelectorAll('.suggestion-bar input[type="checkbox"]:checked');
  applyCount.textContent = `${checked.length} selected`;
  applyBtn.disabled = checked.length === 0;
}

async function runCustomPrompt() {
  const prompt = customPromptInput.value.trim();
  if (!prompt) {
    customPromptStatus.textContent = "Describe the change you want first.";
    return;
  }
  if (!currentAnalysisId) {
    customPromptStatus.textContent = "Run a review first.";
    return;
  }
  customPromptBtn.disabled = true;
  customPromptBtn.textContent = "Generating…";
  customPromptStatus.textContent = "";
  try {
    const res = await fetch("/api/suggestions/custom", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ analysisId: currentAnalysisId, prompt }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Generating that suggestion failed.");

    const suggestion = {
      id: `custom-${Date.now()}`,
      title: data.suggestion.title || prompt,
      description: data.suggestion.description || "",
      severity: data.suggestion.severity || "medium",
      filePath: data.suggestion.filePath || null,
      newContent: data.suggestion.newContent || null,
      source: "custom",
    };
    suggestions.unshift(suggestion);
    renderSuggestions();

    const firstBar = suggestionsList.querySelector(".suggestion-card .suggestion-bar");
    if (firstBar) firstBar.click();

    customPromptInput.value = "";
  } catch (err) {
    customPromptStatus.textContent = err.message;
  } finally {
    customPromptBtn.disabled = false;
    customPromptBtn.textContent = "Generate";
  }
}

customPromptBtn.addEventListener("click", runCustomPrompt);
customPromptInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    runCustomPrompt();
  }
});

applyBtn.addEventListener("click", async () => {
  const token = applyToken.value.trim();
  if (!token) {
    applyStatus.textContent = "Add a GitHub token with write access to open a pull request.";
    return;
  }
  const checked = Array.from(
    document.querySelectorAll('.suggestion-bar input[type="checkbox"]:checked')
  ).map((cb) => cb.dataset.id);

  const selected = suggestions
    .filter((s) => checked.includes(s.id))
    .map((s) => (editedContent.has(s.id) ? { ...s, newContent: editedContent.get(s.id) } : s));

  applyBtn.disabled = true;
  applyBtn.textContent = "Opening pull request…";
  applyStatus.textContent = "";

  try {
    const res = await fetch("/api/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repoUrl: currentRepoUrl,
        githubToken: token,
        branch: currentBranch,
        suggestions: selected,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to apply changes.");

    applyStatus.innerHTML = `Opened <a href="${data.prUrl}" target="_blank" rel="noopener">pull request</a> with ${data.filesChanged.length} file(s) changed on branch <code>${data.branch}</code>.`;
  } catch (err) {
    applyStatus.textContent = err.message;
  } finally {
    applyBtn.disabled = false;
    applyBtn.textContent = "Open pull request";
  }
});
