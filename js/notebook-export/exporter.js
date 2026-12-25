/**
 * Orchestration for Gemini Notebook export, partial-source retry, 24h deduplication metadata,
 * best-effort chapter summaries, and Markdown download/copy fallback.
 */

import { buildNotebookSources } from "./markdown.js";
import { buildNotebookWebUrl } from "./client.js";

export const EXPORT_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Trigger direct sequential downloads of each Markdown source file so students can import cleanly.
 */
export function buildMarkdownDownloadList(sources = []) {
  return (Array.isArray(sources) ? sources : []).map((src, idx) => {
    const slug = String(src.displayName || `source-${idx + 1}`)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60);
    return {
      filename: `${String(idx).padStart(2, "0")}-${slug || "notes"}.md`,
      displayName: src.displayName || `Source ${idx + 1}`,
      content: src.content || "",
    };
  });
}

export function triggerMarkdownDownloads(sources = []) {
  if (typeof document === "undefined") return 0;
  const files = buildMarkdownDownloadList(sources);
  files.forEach((file, i) => {
    setTimeout(() => {
      const blob = new Blob([file.content], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.filename;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(url);
        a.remove();
      }, 1500);
    }, i * 160);
  });
  return files.length;
}

export async function copyMarkdownSources(sources = []) {
  const combined = (Array.isArray(sources) ? sources : [])
    .map((s) => `<!-- Source: ${s.displayName} -->\n\n${s.content}`)
    .join("\n\n---\n\n");
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(combined);
  }
  return combined;
}

/**
 * Fetch short AI chapter summaries best-effort without ever failing the export.
 */
export async function fetchChapterSummariesBestEffort(exportModel, fetchSummaryFn) {
  const summaries = {};
  if (!exportModel || typeof fetchSummaryFn !== "function") return summaries;

  const chapters = [];
  for (const subj of exportModel.subjects || []) {
    for (const chap of subj.chapters || []) {
      chapters.push({
        summaryKey: chap.summaryKey,
        exam: exportModel.exam,
        subject: chap.subject,
        chapter: chap.chapter,
      });
    }
  }

  for (const ch of chapters.slice(0, 8)) {
    try {
      const res = await fetchSummaryFn(ch);
      if (res && Array.isArray(res.bullets) && res.bullets.length > 0) {
        summaries[ch.summaryKey] = { bullets: res.bullets };
      }
    } catch {
      // Never block notebook export when summaries fail or hit daily quota
    }
  }
  return summaries;
}

/**
 * Find whether the exact exam + scope was already exported within the last 24 hours.
 */
export function isRecentExportRecord(record, now = Date.now()) {
  if (!record || !record.notebookUrl || !record.createdAt) return false;
  return now - Number(record.createdAt) <= EXPORT_DEDUP_WINDOW_MS;
}

/**
 * Export or resume partial upload onto the same Gemini Notebook.
 */
export async function exportToGeminiNotebook({
  exportModel,
  client,
  getTokenFn,
  refreshTokenFn,
  fetchSummaryFn = null,
  saveExportRecordFn = null,
  onProgress = () => {},
  resumeState = null,
  now = Date.now(),
} = {}) {
  if (!exportModel || !exportModel.questions?.length) {
    throw new Error("No unresolved mistakes in this scope to export.");
  }

  onProgress({ stage: "preparing", message: "Preparing Markdown sources..." });

  let sources = resumeState?.sources;
  if (!Array.isArray(sources) || sources.length === 0) {
    const summaries = await fetchChapterSummariesBestEffort(exportModel, fetchSummaryFn);
    sources = buildNotebookSources(exportModel, summaries);
  }

  if (sources.length === 0) {
    throw new Error("Could not generate Markdown sources for export.");
  }

  let token = await getTokenFn();
  let refreshedOnce = false;

  const callWithAuthRetry = async (fn) => {
    try {
      return await fn(token);
    } catch (err) {
      if (err?.status === 401 && !refreshedOnce && typeof refreshTokenFn === "function") {
        refreshedOnce = true;
        token = await refreshTokenFn();
        return fn(token);
      }
      throw err;
    }
  };

  let notebookName = resumeState?.notebookName || "";
  let notebookUrl = resumeState?.notebookUrl || "";
  const uploadedIndices = new Set(Array.isArray(resumeState?.uploadedIndices) ? resumeState.uploadedIndices : []);

  if (!notebookName) {
    onProgress({ stage: "creating_notebook", message: "Creating notebook in Gemini Notebook..." });
    const created = await callWithAuthRetry((t) => client.createNotebook(t, exportModel.title));
    notebookName = created.name;
    notebookUrl = created.webUrl || buildNotebookWebUrl(notebookName);
  }

  for (let i = 0; i < sources.length; i++) {
    if (uploadedIndices.has(i)) continue;
    onProgress({
      stage: "adding_sources",
      current: i + 1,
      total: sources.length,
      message: `Adding sources (${i + 1} of ${sources.length}): ${sources[i].displayName}`,
    });

    try {
      await callWithAuthRetry((t) => client.addSource(t, notebookName, sources[i]));
      uploadedIndices.add(i);
      if (i < sources.length - 1 && typeof client.paceDelay === "function") {
        await client.paceDelay();
      }
    } catch (err) {
      err.partialState = {
        notebookName,
        notebookUrl,
        uploadedIndices: [...uploadedIndices],
        sources,
        failedIndex: i,
      };
      throw err;
    }
  }

  const metadata = {
    exam: exportModel.exam,
    scopeKey: exportModel.scopeKey,
    title: exportModel.title,
    notebookName,
    notebookUrl,
    createdAt: now,
    sourceCount: sources.length,
    questionCount: exportModel.totalExported,
  };

  if (typeof saveExportRecordFn === "function") {
    try {
      await saveExportRecordFn(metadata);
    } catch (err) {
      console.warn("Could not save export metadata:", err?.message || err);
    }
  }

  onProgress({ stage: "done", message: "Done!", metadata });
  return {
    ...metadata,
    sources,
  };
}
