/**
 * Save to Vault (Bookmarks) Module — Browser & Node Testable Helpers.
 * Keeps starred status in 1 compact doc (`users/{uid}/meta/vaultIds`, cap 300)
 * and full card payloads in `users/{uid}/vault/{bankId}`.
 * NEVER attached before submission in Strict / Simulator exam modes.
 */
import { VAULT_MAX_SAVED } from "./config.js";
import { escapeHtml } from "./ui.js";
import { showUndoToast, runOptimisticUpdate } from "./ui-states.js";

export function makeVaultItemId(questionObj = {}) {
  if (questionObj?.bankId && String(questionObj.bankId).trim().length >= 8) {
    return String(questionObj.bankId).trim().slice(0, 64);
  }
  const text = String(questionObj?.question || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 48);
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `v_${(h >>> 0).toString(16)}_${text.slice(0, 16)}`;
}

export function buildVaultDocPayload(q = {}, { exam = "jee", note = "", nowMs = Date.now() } = {}) {
  const bankId = makeVaultItemId(q);
  return {
    bankId,
    exam: String(q.exam || exam || "jee").toLowerCase(),
    subject: String(q.subject || "General").slice(0, 50),
    topic: String(q.topic || "General").slice(0, 120),
    type: String(q.type || "MCQ_SINGLE"),
    difficulty: String(q.difficulty || "Moderate"),
    question: String(q.question || "").slice(0, 8000),
    options: Array.isArray(q.options) ? q.options.slice(0, 6).map((o) => String(o || "")) : [],
    correctAnswer: String(q.correctAnswer ?? ""),
    explanation: String(q.explanation || "").slice(0, 4000),
    note: String(note || "").slice(0, 1500),
    savedAt: Number(q.savedAt) || nowMs,
  };
}

export function computeNextVaultIdsList(existingIds = [], targetId, add = true) {
  const list = Array.isArray(existingIds) ? existingIds.map((x) => String(x)).filter(Boolean) : [];
  const dedup = [...new Set(list)];
  if (!targetId) return { ids: dedup, full: false };

  if (!add) {
    return { ids: dedup.filter((id) => id !== targetId), full: false };
  }
  if (dedup.includes(targetId)) {
    return { ids: dedup, full: false };
  }
  if (dedup.length >= VAULT_MAX_SAVED) {
    return { ids: dedup, full: true };
  }
  return { ids: [targetId, ...dedup], full: false };
}

async function getFirebaseDeps() {
  return import("./firebase-init.js");
}

export async function loadVaultIdsSet(uid) {
  if (!uid) return new Set();
  try {
    const { db, doc, getDoc } = await getFirebaseDeps();
    const snap = await getDoc(doc(db, "users", uid, "meta", "vaultIds"));
    const ids = snap.exists() && Array.isArray(snap.data()?.ids) ? snap.data().ids : [];
    return new Set(ids.map((x) => String(x)));
  } catch {
    return new Set();
  }
}

export async function toggleVaultQuestion(uid, questionObj, { exam = "jee", existingIds = null } = {}) {
  if (!uid) throw new Error("Sign in required to save questions to Vault.");
  const { db, doc, getDoc, setDoc, deleteDoc } = await getFirebaseDeps();
  const bankId = makeVaultItemId(questionObj);
  const metaRef = doc(db, "users", uid, "meta", "vaultIds");
  const vaultDocRef = doc(db, "users", uid, "vault", bankId);

  let currentList = existingIds ? [...existingIds] : null;
  if (!currentList) {
    const metaSnap = await getDoc(metaRef).catch(() => null);
    currentList = metaSnap && metaSnap.exists() && Array.isArray(metaSnap.data()?.ids)
      ? metaSnap.data().ids
      : [];
  }

  const currentlySaved = currentList.includes(bankId);
  const nextAdd = !currentlySaved;
  const { ids: nextIds, full } = computeNextVaultIdsList(currentList, bankId, nextAdd);

  if (full) {
    throw new Error(`Vault limit (${VAULT_MAX_SAVED}) reached. Remove an older card in Revise -> Vault first.`);
  }

  const nowMs = Date.now();
  if (nextAdd) {
    const payload = buildVaultDocPayload(questionObj, { exam, nowMs });
    await Promise.all([
      setDoc(vaultDocRef, payload, { merge: true }),
      setDoc(metaRef, { ids: nextIds, updatedAt: nowMs }),
    ]);
  } else {
    await Promise.all([
      deleteDoc(vaultDocRef).catch(() => {}),
      setDoc(metaRef, { ids: nextIds, updatedAt: nowMs }),
    ]);
  }

  return { saved: nextAdd, bankId, ids: nextIds };
}

export function renderVaultStarButtonHtml(bankId, saved = false) {
  const safeId = escapeHtml(bankId);
  return `
    <button type="button"
      data-vault-star="${safeId}"
      aria-pressed="${saved ? "true" : "false"}"
      title="${saved ? "Saved in Vault (click to remove)" : "Save to Vault"}"
      class="vault-star-btn inline-flex items-center gap-1 px-2 py-1 border font-mono text-[11px] uppercase cursor-pointer transition-colors ${
        saved ? "border-amber-500 bg-amber-500/15 text-ink font-bold" : "border-ink bg-paper text-ink hover:bg-white"
      }">
      <span aria-hidden="true">${saved ? "★" : "☆"}</span>
      <span>${saved ? "Saved" : "Vault"}</span>
    </button>
  `;
}

/**
 * Bind live Vault star buttons across post-submission cards in exam generators or Most Missed.
 */
export async function attachPostSubmitVaultStars(
  containerEl,
  solutions = [],
  { exam = "jee", getCurrentUid = () => null, onToast = () => {} } = {}
) {
  if (!containerEl || !Array.isArray(solutions) || solutions.length === 0) return;
  const uid = getCurrentUid();
  if (!uid) return;

  const savedSet = await loadVaultIdsSet(uid);

  const applyVisual = (btn, saved) => {
    btn.setAttribute("aria-pressed", saved ? "true" : "false");
    btn.title = saved ? "Saved in Vault (click to remove)" : "Save to Vault";
    btn.className = `vault-star-btn inline-flex items-center gap-1 px-2 py-1 border font-mono text-[11px] uppercase cursor-pointer transition-colors ${
      saved ? "border-ink bg-white text-ink font-bold" : "border-ink bg-paper text-ink hover:bg-white"
    }`;
    const spans = btn.querySelectorAll("span");
    if (spans[0]) spans[0].textContent = saved ? "★" : "☆";
    if (spans[1]) spans[1].textContent = saved ? "Saved" : "Vault";
  };

  solutions.forEach((sol) => {
    const card =
      containerEl.querySelector(`[data-index="${sol.index}"]`) ||
      (sol.bankId ? containerEl.querySelector(`[data-topq-card="${sol.bankId}"]`) : null);
    if (!card) return;

    const bankId = makeVaultItemId(sol);
    card.dataset.vaultId = bankId;
    if (card.querySelector(`[data-vault-star]`)) return;

    const slot =
      card.querySelector("[data-vault-slot]") ||
      card.querySelector(".flex.items-center.gap-2.shrink-0") ||
      card.querySelector(".flex.flex-wrap.items-center.justify-between");

    const wrap = document.createElement("span");
    wrap.innerHTML = renderVaultStarButtonHtml(bankId, savedSet.has(bankId));
    const btn = wrap.firstElementChild;
    if (!btn) return;
    applyVisual(btn, savedSet.has(bankId));

    let inFlight = false;
    btn.addEventListener("click", async () => {
      if (inFlight) return;
      inFlight = true;
      const wasSaved = savedSet.has(bankId);
      const nextSaved = !wasSaved;

      const outcome = await runOptimisticUpdate({
        apply: () => {
          if (nextSaved) savedSet.add(bankId);
          else savedSet.delete(bankId);
          applyVisual(btn, nextSaved);
          return wasSaved;
        },
        commit: () =>
          toggleVaultQuestion(uid, sol, {
            exam,
            existingIds: wasSaved ? new Set([...savedSet, bankId]) : new Set([...savedSet].filter((x) => x !== bankId)),
          }),
        rollback: (prev) => {
          if (prev) savedSet.add(bankId);
          else savedSet.delete(bankId);
          applyVisual(btn, prev);
        },
        errorLabel: "update Vault bookmark",
      });
      inFlight = false;

      if (outcome.ok) {
        if (nextSaved) {
          onToast("Saved to Vault.", "success");
        } else {
          showUndoToast({
            message: "Removed from Vault.",
            durationMs: 6000,
            onUndo: async () => {
              const undoRes = await runOptimisticUpdate({
                apply: () => {
                  savedSet.add(bankId);
                  applyVisual(btn, true);
                  return false;
                },
                commit: () =>
                  toggleVaultQuestion(uid, sol, {
                    exam,
                    existingIds: new Set([...savedSet].filter((x) => x !== bankId)),
                  }),
                rollback: () => {
                  savedSet.delete(bankId);
                  applyVisual(btn, false);
                },
                errorLabel: "restore Vault bookmark",
              });
              if (!undoRes.ok) onToast("Could not restore Vault bookmark.", "error");
            },
          });
        }
      }
    });

    if (slot) {
      slot.appendChild(btn);
    } else {
      card.prepend(btn);
    }
  });
}
