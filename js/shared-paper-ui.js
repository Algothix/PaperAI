/**
 * Minimal Shared Coaching Paper client helpers (external JS module — zero inline HTML edits).
 * Uses existing css/paper.css & css/tailwind.css classes; zero backdrop-blur; CSP-safe.
 */
import { escapeHtml, showToast } from "./ui.js";

async function postSharedPaper(payload) {
  const { apiPost } = await import("./api.js");
  return apiPost("/api/shared-papers", payload, { timeoutMs: 20000 });
}

async function getSharedPaper(shareId) {
  const { apiGet } = await import("./api.js");
  return apiGet(`/api/shared-papers?id=${encodeURIComponent(shareId)}`, { timeoutMs: 20000 });
}

function buildShareUrl(shareId) {
  const base = `${window.location.origin}${window.location.pathname}`;
  return `${base}?paper=${encodeURIComponent(shareId)}`;
}

/**
 * Inject a compact "Share Paper Link" button into the existing rules consent modal card.
 * Copies a ?paper=<shareId> link so ~100 students can open the same verified paper with 0 LLM calls.
 */
export function attachSharePaperButton(startModalEl, sessionId) {
  if (!startModalEl || !sessionId || typeof document === "undefined") return;
  const card = startModalEl.querySelector(":scope > div") || startModalEl;
  card.querySelector("#sharePaperBtnWrap")?.remove();

  const wrap = document.createElement("div");
  wrap.id = "sharePaperBtnWrap";
  wrap.className = "mt-3 flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-gridline";
  wrap.innerHTML = `
    <span class="font-label text-[10px] text-pencil uppercase tracking-wider">Coaching batch? Share this paper</span>
    <button type="button" id="sharePaperLinkBtn" class="px-3 py-1.5 border border-ink bg-white text-ink font-label text-[11px] font-bold uppercase hover:bg-ink hover:text-paper transition-colors cursor-pointer">
      Share Paper Link
    </button>
  `;
  card.appendChild(wrap);

  const btn = wrap.querySelector("#sharePaperLinkBtn");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = "CREATING LINK…";
    try {
      const res = await postSharedPaper({ sessionId });
      if (!res?.shareId) throw new Error("Missing share ID.");
      const url = buildShareUrl(res.shareId);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url).catch(() => {});
      }
      btn.textContent = "LINK COPIED";
      showToast(`Shared paper link ready: ${url}`, "success", 5000);
    } catch (err) {
      btn.textContent = orig;
      showToast(err?.message || "Could not create share link.", "error", 4000);
    } finally {
      btn.disabled = false;
    }
  });
}

/**
 * Inspect URL for `?paper=<shareId>`, load stripped metadata, and resolve an independent
 * per-student sessionId right when the student clicks Start inside the consent modal.
 */
export async function checkAndOpenSharedPaper({
  examKey,
  formErrorEl,
  openConsentModal,
} = {}) {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  const shareId = String(params.get("paper") || "").trim();
  if (!shareId) return false;

  try {
    const info = await getSharedPaper(shareId);
    if (!info?.ok || !info.shareId) {
      throw new Error(info?.error || "Could not load shared paper.");
    }

    const startRes = await postSharedPaper({ action: "start", shareId: info.shareId });
    if (!startRes?.sessionId) {
      throw new Error(startRes?.error || "Could not initialize shared paper session.");
    }

    openConsentModal({
      sessionId: startRes.sessionId,
      questionCount: Number(startRes.questionCount || info.questionCount) || 1,
      durationSec: Number(startRes.durationSec || info.durationSec) || 3600,
      meta: {
        class: info.classStd || "both",
        paper: info.paper || null,
        group: info.group || null,
        difficulty: info.difficulty || "Moderate",
        sharedFrom: info.shareId,
      },
      hideShareButton: true,
    });
    return true;
  } catch (err) {
    if (formErrorEl) {
      formErrorEl.textContent = err?.message || `Could not open shared paper (${escapeHtml(shareId)}).`;
      formErrorEl.classList.remove("hidden");
    }
    showToast(err?.message || "Could not open shared paper.", "error", 5000);
    return false;
  }
}
