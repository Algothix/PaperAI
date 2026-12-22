/**
 * Paper AI Teacher Platform — Published Test Hub, Share, Invites, Live PIN,
 * Results Analytics, Reset Attempt & PNG Scorecard Controller (/teacher/test.html).
 */
import { onAuth, signInWithGoogle, signOutUser } from "/js/firebase-init.js";
import { escapeHtml, showToast } from "/js/ui.js";
import { UX_STRINGS } from "/js/ux-strings.js";
import {
  openAccessibleModal,
  confirmDangerDialog,
  createIdempotencyKey,
  setButtonBusy,
  renderStaleDataBar,
} from "/js/ui-states.js";
import { renderMascot } from "/js/mascot.js";
import { teacherApiGet, teacherApiPost } from "/teacher/js/teacher-api.js";
import { renderTeacherShell, bindTeacherAuthHeader } from "/teacher/js/teacher-shell.js";
import {
  examBadgeMeta,
  testStatusBadgeHtml,
  formatShortDateTime,
  buildGuestShareUrl,
  copyShareUrl,
  renderTeacherAccessDenied,
} from "/teacher/js/teacher-ui-helpers.js";
import { safeBuildQrSvgString, downloadQrPng } from "/teacher/js/teacher-qr.js";
import {
  renderStudentResultCardPng,
  renderClassSummaryCardPng,
  shareOrDownloadResultPng,
} from "/teacher/js/teacher-result-cards.js";
import { csvEscapeCell } from "/teacher/js/teacher-csv.js";
import { TEACHER_LARGE_CLASS_WARN_THRESHOLD } from "/teacher/js/teacher-config.js";

let currentUser = null;
let loadedTest = null;
let invitesList = [];
let freshCreatedInvites = [];
let testId = "";

let resultsData = null;
let bankSubmissions = [];
let resSearch = "";
let resSort = "score_desc";
let resPage = 1;
let activeResTab = "students";
let activeModalStudent = null;
let closeSummaryModalFn = null;

function setHubSection(mode) {
  const sections = {
    signedOut: document.getElementById("testHubSignedOut"),
    loading: document.getElementById("testHubLoading"),
    error: document.getElementById("testHubError"),
    gate: document.getElementById("testHubApprovalGate"),
    workspace: document.getElementById("testHubWorkspace"),
  };
  Object.entries(sections).forEach(([k, el]) => {
    if (el) el.classList.toggle("hidden", k !== mode);
  });
}

function msToLocalInput(ms) {
  if (!ms) return "";
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function buildPersonalUrl(shareCode, inviteCode) {
  const base = buildGuestShareUrl(shareCode);
  return `${base}&i=${encodeURIComponent(inviteCode)}`;
}

function integrityBadgeHtml(label) {
  if (label === "flagged") {
    return `<span class="teacher-status-badge teacher-status-rejected"><span class="material-symbols-outlined text-[12px]" aria-hidden="true">flag</span><span>Flagged</span></span>`;
  }
  if (label === "verification_pending") {
    return `<span class="teacher-status-badge teacher-status-pending"><span class="material-symbols-outlined text-[12px]" aria-hidden="true">warning</span><span>Review</span></span>`;
  }
  return `<span class="teacher-status-badge teacher-status-approved"><span class="material-symbols-outlined text-[12px]" aria-hidden="true">verified</span><span>Verified</span></span>`;
}

function renderTestHub() {
  const t = loadedTest;
  if (!t) return;

  const badge = examBadgeMeta(t.exam);
  document.getElementById("hubExamBadge").innerHTML = `<span class="font-label text-[10px] border px-2 py-0.5 uppercase font-bold ${badge.cls}">${badge.label}</span>`;
  document.getElementById("hubStatusBadge").innerHTML = testStatusBadgeHtml(t.status);
  document.getElementById("hubTestTitle").textContent = t.title || "Untitled Test";
  document.getElementById("hubTestMeta").textContent = `${t.questionCount || 0} Questions · ${t.maxMarks || 0} Max Marks · ${Math.round((t.durationSec || 3600) / 60)} min · ${t.counts?.started || 0} started / ${t.counts?.submitted || 0} submitted`;

  document.getElementById("hubLargeClassNote")?.classList.toggle(
    "hidden",
    Number(t.counts?.submitted || 0) < TEACHER_LARGE_CLASS_WARN_THRESHOLD
  );

  const shareUrl = t.shareCode ? buildGuestShareUrl(t.shareCode) : "";
  const linkEnabled = t.linkEnabled !== false && Boolean(t.shareCode);
  const chip = document.getElementById("hubLinkStateChip");
  if (chip) {
    chip.textContent = !t.shareCode ? "Unpublished Draft" : linkEnabled ? "Link Active" : "Link Disabled";
  }

  const shareInput = document.getElementById("hubShareUrlInput");
  if (shareInput) shareInput.value = shareUrl || "Publish test in Create Studio first";

  const qrBox = document.getElementById("hubQrBox");
  if (qrBox) {
    if (!shareUrl) {
      qrBox.innerHTML = `<div class="p-lg text-xs text-pencil">No active share code</div>`;
    } else {
      const qrRes = safeBuildQrSvgString(shareUrl, { sizePx: 184 });
      qrBox.innerHTML = qrRes.ok
        ? qrRes.svg
        : `<p class="font-body text-xs text-pencil p-md">${escapeHtml(UX_STRINGS.p1.download.qrTooLarge)}</p>`;
    }
  }

  const toggleBtn = document.getElementById("hubToggleLinkBtn");
  if (toggleBtn) toggleBtn.textContent = linkEnabled ? "Disable Link" : "Enable Link";

  document.getElementById("hubOpensAt").textContent = formatShortDateTime(t.window?.opensAt);
  document.getElementById("hubClosesAt").textContent = formatShortDateTime(t.window?.closesAt);
  document.getElementById("hubHardStop").textContent = t.window?.hardStop ? "Yes (auto-submit at close)" : "No (finish duration)";
  document.getElementById("hubReleaseAt").textContent = formatShortDateTime(t.resultsReleaseAt || t.window?.resultsReleaseAt);

  const extInput = document.getElementById("hubExtendInput");
  if (extInput) {
    extInput.value = msToLocalInput(Math.max(Date.now() + 3600 * 1000, Number(t.window?.closesAt) || Date.now() + 3600 * 1000));
  }

  const relKeyCb = document.getElementById("hubReleaseKeyCb");
  if (relKeyCb) relKeyCb.checked = t.settings?.releaseAnswerKey !== false;

  const accessMode = t.accessMode || "open";
  document.getElementById("hubAccessModeBadge").textContent = accessMode.replace("_", " + ");
  document.querySelectorAll("[data-hub-mode]").forEach((btn) => {
    const active = btn.dataset.hubMode === accessMode;
    btn.className = active
      ? "border border-ink bg-ink text-paper p-2 text-left text-xs font-display font-bold cursor-pointer"
      : "border border-ink bg-paper text-ink p-2 text-left text-xs font-display font-bold cursor-pointer";
  });

  const pinStatus = document.getElementById("hubPinStatusText");
  if (pinStatus) {
    pinStatus.textContent = t.hasPin
      ? `PIN active${t.pinDeadlineAt ? ` until ${formatShortDateTime(t.pinDeadlineAt)}` : ""}`
      : "No PIN active";
  }
  const pinDlInput = document.getElementById("hubPinDeadlineInput");
  if (pinDlInput) {
    pinDlInput.value = msToLocalInput(t.pinDeadlineAt || t.window?.closesAt || Date.now() + 86400000);
  }

  renderInvitesPanel();
  renderResultsWorkspace();
  renderBankSubmissionsPanel();
}

function renderInvitesPanel() {
  const countEl = document.getElementById("hubInviteCountBadge");
  if (countEl) countEl.textContent = `${invitesList.length} invite(s)`;

  const freshBox = document.getElementById("hubFreshInvitesBox");
  const freshListEl = document.getElementById("hubFreshInvitesList");
  if (freshBox && freshListEl) {
    freshBox.classList.toggle("hidden", freshCreatedInvites.length === 0);
    if (freshCreatedInvites.length > 0 && loadedTest?.shareCode) {
      freshListEl.innerHTML = freshCreatedInvites
        .map((inv) => {
          const personalUrl = buildPersonalUrl(loadedTest.shareCode, inv.code);
          const waText = encodeURIComponent(`${loadedTest.title || "Test"}\nPersonal link for ${inv.studentName}: ${personalUrl}`);
          return `
            <div class="flex flex-wrap items-center justify-between gap-2 bg-white border border-gridline px-2 py-1">
              <span class="truncate max-w-[170px] font-bold">${escapeHtml(inv.studentName)}</span>
              <span class="text-jeeblue font-bold">${escapeHtml(inv.code)}</span>
              <div class="flex gap-1.5">
                <button type="button" data-copy-personal="${escapeHtml(personalUrl)}" class="underline text-ink cursor-pointer">Copy</button>
                <a href="https://wa.me/?text=${waText}" target="_blank" rel="noopener noreferrer" class="underline text-emerald">WhatsApp</a>
              </div>
            </div>`;
        })
        .join("");

      freshListEl.querySelectorAll("[data-copy-personal]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await navigator.clipboard.writeText(btn.dataset.copyPersonal).catch(() => {});
          showToast("Personal student invite link copied.", "success", 2000);
        });
      });
    }
  }

  const host = document.getElementById("hubInvitesTableHost");
  if (!host) return;
  if (invitesList.length === 0) {
    host.innerHTML = `<div class="p-md text-xs text-pencil text-center">No invites generated yet for this test.</div>`;
    return;
  }

  host.innerHTML = invitesList
    .map((inv) => {
      const isConsumed = inv.status === "consumed";
      const isRevoked = inv.status === "revoked";
      const stCls = isConsumed ? "text-jeeblue" : isRevoked ? "text-examred" : "text-emerald";
      return `
        <div class="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs bg-white">
          <div class="min-w-0">
            <div class="font-semibold text-ink truncate">${escapeHtml(inv.studentName || "Candidate")} <span class="font-mono text-[10px] text-pencil">${escapeHtml(inv.codeHint || "")}</span></div>
            <div class="font-mono text-[10px] ${stCls} uppercase">${escapeHtml(inv.status)} ${inv.studentEmail ? `&middot; ${escapeHtml(inv.studentEmail)}` : ""}</div>
          </div>
          ${
            !isConsumed
              ? `<div class="flex gap-1.5 shrink-0">
                   <button type="button" data-inv-act="regenerate" data-inv-id="${escapeHtml(inv.inviteId)}" class="hit-target-24 px-2 py-0.5 border border-ink bg-paper font-label text-[10px] uppercase cursor-pointer">Regenerate</button>
                   ${!isRevoked ? `<button type="button" data-inv-act="revoke" data-inv-id="${escapeHtml(inv.inviteId)}" class="hit-target-24 px-2 py-0.5 border border-examred text-examred font-label text-[10px] uppercase cursor-pointer">Revoke</button>` : ""}
                 </div>`
              : ""
          }
        </div>`;
    })
    .join("");

  host.querySelectorAll("[data-inv-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const action = btn.dataset.invAct;
      const inviteId = btn.dataset.invId;
      if (action === "revoke") {
        const okRev = await confirmDangerDialog({
          title: UX_STRINGS.confirmations.revokeInviteTitle,
          body: UX_STRINGS.confirmations.revokeInviteBody,
          confirmLabel: UX_STRINGS.confirmations.revokeInviteAction,
          cancelLabel: UX_STRINGS.common.cancel,
          returnFocusTo: btn,
        });
        if (!okRev) return;
      }
      const restoreInv = setButtonBusy(btn, true, UX_STRINGS.common.saving);
      try {
        const res = await teacherApiPost(
          "teacher-invites",
          { testId, action, inviteId },
          { idempotencyKey: createIdempotencyKey(`tinv_${action}`) }
        );
        if (action === "regenerate" && res?.invite) {
          freshCreatedInvites = [res.invite, ...freshCreatedInvites];
          showToast("New personal invite generated above.", "success", 2500);
        } else {
          showToast("Invite revoked.", "info", 2200);
        }
        await reloadHubData();
      } catch (err) {
        restoreInv();
        showToast(err?.message || "Invite update failed.", "error");
      }
    });
  });
}

function renderBankSubmissionsPanel() {
  const badge = document.getElementById("hubBankCountsBadge");
  const listEl = document.getElementById("hubBankSubmissionsList");
  const consentCb = document.getElementById("hubBankConsentCb");
  if (consentCb && loadedTest?.saveToBank) consentCb.checked = true;
  if (!listEl) return;

  if (badge) badge.textContent = `${bankSubmissions.length} submitted`;
  if (bankSubmissions.length === 0) {
    listEl.innerHTML = `<div class="p-md text-center font-mono text-[11px] text-pencil bg-white">No questions from this test have been submitted to the Paper AI Bank yet.</div>`;
    return;
  }

  const labelMap = {
    pending_review: { cls: "teacher-status-pending", text: "Blind-Verified & Queued" },
    pending_verification: { cls: "teacher-status-pending", text: "Awaiting Blind Verification" },
    rejected_verification: { cls: "teacher-status-rejected", text: "Failed Blind Solve Check" },
    approved: { cls: "teacher-status-approved", text: "Approved in Bank" },
    rejected: { cls: "teacher-status-rejected", text: "Rejected by Reviewer" },
    withdrawn: { cls: "teacher-status-pending", text: "Withdrawn" },
    removed: { cls: "teacher-status-rejected", text: "Removed from Bank" },
  };

  listEl.innerHTML = bankSubmissions
    .map((s) => {
      const meta = labelMap[s.status] || { cls: "teacher-status-pending", text: s.status || "Pending" };
      const preview = s.snapshotPreview || {};
      const canWithdraw = s.status !== "approved" && s.status !== "withdrawn" && s.status !== "removed";
      const canRequestRemove = s.status === "approved" && !s.removalRequested;
      const badgeHtml = s.removalRequested
        ? `<span class="teacher-status-badge teacher-status-pending">Removal Requested</span>`
        : `<span class="teacher-status-badge ${meta.cls}">${escapeHtml(meta.text)}</span>`;

      return `
        <div class="p-sm bg-white flex flex-wrap items-center justify-between gap-sm">
          <div class="min-w-0 flex-1 space-y-0.5">
            <div class="font-mono text-[10px] text-pencil">${escapeHtml(preview.subject || "")} &middot; ${escapeHtml(preview.topic || "")} &middot; ${escapeHtml(preview.difficulty || "")}</div>
            <div class="font-body text-xs text-ink truncate">${escapeHtml(preview.question || "Question snapshot")}</div>
            ${s.verificationReason && s.verificationStatus === "failed" ? `<div class="font-mono text-[10px] text-examred">${escapeHtml(s.verificationReason)}</div>` : ""}
            ${s.reviewNote ? `<div class="font-mono text-[10px] text-graphite">Reviewer: ${escapeHtml(s.reviewNote)}</div>` : ""}
          </div>
          <div class="flex flex-wrap items-center gap-2 shrink-0">
            ${badgeHtml}
            ${canWithdraw ? `<button type="button" data-bank-withdraw="${escapeHtml(s.subId)}" class="px-2 py-0.5 border border-ink bg-paper font-label text-[10px] uppercase cursor-pointer">Withdraw</button>` : ""}
            ${canRequestRemove ? `<button type="button" data-bank-remove-req="${escapeHtml(s.subId)}" class="px-2 py-0.5 border border-examred text-examred font-label text-[10px] uppercase cursor-pointer">Request Removal</button>` : ""}
          </div>
        </div>`;
    })
    .join("");
}

function renderResultsWorkspace() {
  const ov = resultsData?.overview || {};
  const stripEl = document.getElementById("resOverviewStrip");
  if (stripEl) {
    const kpis = [
      { label: "Attempts", value: String(ov.attempts ?? 0) },
      { label: "Completion", value: `${ov.completionRatePct ?? 0}%` },
      { label: "Average", value: ov.averageScore !== null && ov.averageScore !== undefined ? `${ov.averageScore}/${ov.maxMarks || 0}` : "—" },
      { label: "Highest", value: ov.highestScore !== null && ov.highestScore !== undefined ? `${ov.highestScore}` : "—" },
      { label: "Lowest", value: ov.lowestScore !== null && ov.lowestScore !== undefined ? `${ov.lowestScore}` : "—" },
      { label: "Avg Time", value: ov.avgTimeSec ? `${Math.round(ov.avgTimeSec / 60)}m` : "—" },
    ];
    stripEl.innerHTML = kpis
      .map(
        (k) => `<div class="bg-white border-2 border-ink p-sm paper-card-shadow">
                  <div class="font-label text-[10px] text-pencil uppercase">${escapeHtml(k.label)}</div>
                  <div class="font-display text-lg font-bold text-ink mt-0.5">${escapeHtml(k.value)}</div>
                </div>`
      )
      .join("");
  }

  document.querySelectorAll("[data-res-tab]").forEach((btn) => {
    const active = btn.dataset.resTab === activeResTab;
    btn.className = active
      ? "px-3 py-1.5 border border-ink bg-ink text-paper font-label text-xs uppercase cursor-pointer"
      : "px-3 py-1.5 border border-ink bg-white text-ink font-label text-xs uppercase cursor-pointer";
  });
  document.getElementById("resPanelStudents")?.classList.toggle("hidden", activeResTab !== "students");
  document.getElementById("resPanelQuestions")?.classList.toggle("hidden", activeResTab !== "questions");
  document.getElementById("resPanelCards")?.classList.toggle("hidden", activeResTab !== "cards");

  const list = resultsData?.results || [];
  const hasSearchQuery = Boolean(String(resSearch || "").trim());
  let staleEl = document.getElementById("resStaleBar");
  const panelStudentsEl = document.getElementById("resPanelStudents");
  if (!staleEl && panelStudentsEl) {
    staleEl = document.createElement("div");
    staleEl.id = "resStaleBar";
    staleEl.className = "hidden";
    panelStudentsEl.prepend(staleEl);
  }
  renderStaleDataBar(staleEl, {
    fetchedAt: resultsData?.fetchedAt || Date.now(),
    onRefresh: () => reloadResultsOnly(),
  });

  const tbody = document.getElementById("resStudentsTbody");
  if (tbody) {
    if (list.length === 0) {
      tbody.innerHTML = hasSearchQuery
        ? `<tr><td colspan="7" class="p-lg text-center space-y-2"><p class="text-graphite font-body">No students match &ldquo;${escapeHtml(resSearch)}&rdquo;.</p><button type="button" id="resClearSearchBtn" class="paper-btn-secondary py-1.5 px-3 text-xs">${escapeHtml(UX_STRINGS.p1.noResults.clearLabel)}</button></td></tr>`
        : `<tr><td colspan="7" class="p-lg text-center text-pencil font-body">No student submissions recorded yet. Share the test link to begin collecting results.</td></tr>`;
      tbody.querySelector("#resClearSearchBtn")?.addEventListener("click", () => {
        resSearch = "";
        const searchEl = document.getElementById("resSearchInput");
        if (searchEl) searchEl.value = "";
        reloadResultsOnly();
      });
    } else {
      tbody.innerHTML = list
        .map(
          (r) => `
          <tr class="hover:bg-paper/60">
            <td class="p-2.5 font-mono font-bold text-jeeblue">#${r.rank}</td>
            <td class="p-2.5">
              <div class="font-semibold text-ink">${escapeHtml(r.name)} ${r.possibleDuplicate ? `<span class="teacher-status-badge teacher-status-pending ml-1">Possible duplicate</span>` : ""}</div>
              <div class="font-mono text-[10px] text-pencil">${escapeHtml(r.email)}</div>
            </td>
            <td class="p-2.5 font-mono font-bold text-ink">${r.score} / ${r.maxMarks}</td>
            <td class="p-2.5 font-mono text-ink">${r.accuracy}%</td>
            <td class="p-2.5 font-mono text-pencil">${Math.floor((r.timeTakenSec || 0) / 60)}m ${(r.timeTakenSec || 0) % 60}s</td>
            <td class="p-2.5">${integrityBadgeHtml(r.integrityLabel)} <span class="font-mono text-[10px] text-pencil ml-1">(${r.violationCounts?.total || 0})</span></td>
            <td class="p-2.5 text-right whitespace-nowrap space-x-1">
              <button type="button" data-open-summary="${escapeHtml(r.emailHash)}" class="px-2 py-1 border border-ink bg-paper font-label text-[10px] uppercase cursor-pointer">Summary &amp; Actions</button>
            </td>
          </tr>`
        )
        .join("");

      tbody.querySelectorAll("[data-open-summary]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const found = list.find((s) => s.emailHash === btn.dataset.openSummary);
          if (found) openStudentSummaryModal(found);
        });
      });
    }
  }

  const pag = resultsData?.pagination || { page: 1, totalPages: 1, totalFiltered: 0 };
  const pagEl = document.getElementById("resPaginationBar");
  if (pagEl) {
    pagEl.innerHTML = `
      <span>Showing page ${pag.page} of ${pag.totalPages} (${pag.totalFiltered} total)</span>
      <div class="flex gap-2">
        <button type="button" id="resPrevPageBtn" ${pag.page <= 1 ? "disabled" : ""} class="px-2 py-1 border border-ink bg-paper text-ink uppercase cursor-pointer">Prev</button>
        <button type="button" id="resNextPageBtn" ${pag.page >= pag.totalPages ? "disabled" : ""} class="px-2 py-1 border border-ink bg-paper text-ink uppercase cursor-pointer">Next</button>
      </div>`;
    document.getElementById("resPrevPageBtn")?.addEventListener("click", async () => {
      if (resPage > 1) {
        resPage -= 1;
        await reloadResultsOnly();
      }
    });
    document.getElementById("resNextPageBtn")?.addEventListener("click", async () => {
      if (resPage < pag.totalPages) {
        resPage += 1;
        await reloadResultsOnly();
      }
    });
  }

  if (activeResTab === "questions") {
    renderQuestionAnalyticsView();
  }
  if (activeResTab === "cards") {
    refreshClassCardPreview();
  }
}

function renderQuestionAnalyticsView() {
  const an = resultsData?.analytics || {};
  const hist = Array.isArray(an.histogram) ? an.histogram : [];
  const maxHist = Math.max(1, ...hist);
  const histHost = document.getElementById("resHistogramHost");
  if (histHost) {
    const activeBuckets = hist.map((count, idx) => ({ label: `${idx * 5}–${idx * 5 + 5}%`, count })).filter((b) => b.count > 0);
    histHost.innerHTML = activeBuckets.length
      ? activeBuckets
          .map(
            (b) => `
            <div class="flex items-center gap-2 text-xs font-mono">
              <span class="w-16 text-pencil">${escapeHtml(b.label)}</span>
              <div class="flex-1 bg-paper border border-gridline h-4 overflow-hidden">
                <div class="bg-ink h-full" style="width: ${Math.round((b.count / maxHist) * 100)}%"></div>
              </div>
              <span class="w-8 text-right font-bold text-ink">${b.count}</span>
            </div>`
          )
          .join("")
      : `<p class="text-xs text-pencil">No histogram data yet.</p>`;
  }

  const subjHost = document.getElementById("resSubjectTopicHost");
  if (subjHost) {
    const subjs = an.subjects || [];
    const topics = an.topics || [];
    subjHost.innerHTML =
      subjs.length === 0
        ? `<p class="text-pencil">No analytics yet.</p>`
        : `
          <div class="space-y-1.5">
            ${subjs
              .map(
                (s) => `<div class="flex justify-between border-b border-gridline pb-1"><strong class="text-ink">${escapeHtml(s.subject)} (${s.questions} Qs)</strong><span class="font-mono text-jeeblue font-bold">${s.accuracyPct}% Accuracy</span></div>`
              )
              .join("")}
          </div>
          <div class="pt-2 space-y-1 max-h-40 overflow-y-auto">
            <div class="font-label text-[10px] text-pencil uppercase">Topics Breakdown</div>
            ${topics
              .map(
                (t) => `<div class="flex justify-between text-[11px]"><span class="text-graphite">${escapeHtml(t.subject)} &middot; ${escapeHtml(t.topic)}</span><span class="font-mono text-ink">${t.accuracyPct}%</span></div>`
              )
              .join("")}
          </div>`;
  }

  const qHost = document.getElementById("resQuestionAnalyticsList");
  if (qHost) {
    const qList = an.questions || [];
    qHost.innerHTML =
      qList.length === 0
        ? `<p class="text-xs text-pencil">No question counters available yet.</p>`
        : qList
            .map((q) => {
              const opts = Object.entries(q.optionCounts || {})
                .map(([k, v]) => `${k}: ${v}`)
                .join(" · ");
              return `
                <div class="border ${q.mostMissed ? "border-examred bg-examred/5" : "border-gridline bg-paper"} p-sm space-y-1 text-xs">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex items-center gap-2">
                      <span class="font-mono font-bold text-ink">Q${q.index + 1}</span>
                      <span class="font-mono text-[11px] text-pencil">${escapeHtml(q.subject)} &middot; ${escapeHtml(q.topic)}</span>
                      ${q.mostMissed ? `<span class="teacher-status-badge teacher-status-rejected">Most Missed</span>` : ""}
                    </div>
                    <div class="font-mono text-[11px] text-ink">
                      <strong>${q.correctPct}%</strong> Correct &middot; ${q.skippedPct}% Skipped &middot; Avg ${q.avgTimeSec}s
                    </div>
                  </div>
                  <p class="font-body text-xs text-graphite truncate">${escapeHtml(q.questionPreview)}</p>
                  ${opts ? `<div class="font-mono text-[10px] text-pencil">Options picked: ${escapeHtml(opts)} (Key: ${escapeHtml(q.correctAnswer)})</div>` : ""}
                </div>`;
            })
            .join("");
  }
}

async function refreshClassCardPreview() {
  const box = document.getElementById("cardPreviewBox");
  if (!box || !loadedTest) return;
  const includeName = Boolean(document.getElementById("cardIncludeNameCb")?.checked);
  const includeRank = Boolean(document.getElementById("cardIncludeRankCb")?.checked);
  const dataUrl = await renderClassSummaryCardPng({
    testTitle: loadedTest.title,
    dateLabel: formatShortDateTime(loadedTest.window?.closesAt || Date.now()),
    overview: resultsData?.overview || {},
    topPerformers: resultsData?.topPerformers || [],
    includeName,
    includeRank,
  });
  box.innerHTML = `<img src="${dataUrl}" alt="Light mode class summary result card" class="max-w-full h-auto border border-ink" />`;
}

function openStudentSummaryModal(student) {
  activeModalStudent = student;
  document.getElementById("sumModalName").textContent = `${student.name} (Rank #${student.rank})`;
  document.getElementById("sumModalEmail").textContent = `${student.email} · Submitted ${formatShortDateTime(student.submittedAt)}`;
  document.getElementById("sumModalNoteInput").value = student.teacherNote || "";

  const vc = student.violationCounts || {};
  const subjs = Object.entries(student.subjectMarks || {});

  document.getElementById("sumModalBody").innerHTML = `
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
      <div class="border border-ink bg-paper p-2"><div class="font-label text-[10px] text-pencil">Score</div><div class="font-mono font-bold text-ink">${student.score} / ${student.maxMarks}</div></div>
      <div class="border border-ink bg-paper p-2"><div class="font-label text-[10px] text-pencil">Correct</div><div class="font-mono font-bold text-emerald">${student.correct}</div></div>
      <div class="border border-ink bg-paper p-2"><div class="font-label text-[10px] text-pencil">Wrong</div><div class="font-mono font-bold text-examred">${student.wrong}</div></div>
      <div class="border border-ink bg-paper p-2"><div class="font-label text-[10px] text-pencil">Skipped</div><div class="font-mono font-bold text-pencil">${student.unattempted}</div></div>
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
      ${subjs
        .map(
          ([sName, s]) => `<div class="border border-gridline p-2 flex justify-between"><span class="font-semibold text-ink">${escapeHtml(sName)}</span><span class="font-mono text-jeeblue">${s.marks} / ${s.maxMarks}</span></div>`
        )
        .join("")}
    </div>
    <div class="border border-gridline bg-paper p-2 font-mono text-[11px] text-graphite">
      <strong>Integrity (${escapeHtml(student.integrityLabel)}):</strong> Total=${vc.total || 0} &middot; Tab=${vc.tabSwitch || 0} &middot; Blur=${vc.blur || 0} &middot; FullscreenExit=${vc.fullscreenExit || 0} &middot; Print/Copy=${(vc.shortcut || 0) + (vc.pasteAttempt || 0)} &middot; HeartbeatGaps=${vc.heartbeatGaps || 0}
    </div>
    <p class="font-body text-[11px] text-pencil">Paper AI does not store individual question responses per student, so no per-question answer sheet is kept.</p>
  `;

  const sumModalEl = document.getElementById("studentSummaryModal");
  closeSummaryModalFn = openAccessibleModal(sumModalEl, {
    role: "dialog",
    ariaLabelledBy: "sumModalName",
    initialFocusSelector: "#sumModalCloseBtn",
  });
}

async function reloadResultsOnly() {
  try {
    const url = `teacher-results?testId=${encodeURIComponent(testId)}&page=${resPage}&sort=${encodeURIComponent(resSort)}${resSearch ? `&search=${encodeURIComponent(resSearch)}` : ""}`;
    resultsData = await teacherApiGet(url);
    if (resultsData && !resultsData.fetchedAt) resultsData.fetchedAt = Date.now();
    renderResultsWorkspace();
  } catch (err) {
    showToast(err?.message || "Could not refresh results.", "error");
  }
}

async function reloadHubData() {
  if (!testId) {
    setHubSection("error");
    document.getElementById("testHubErrorMsg").textContent = "Missing ?id=<testId> in URL.";
    return;
  }
  try {
    setHubSection("loading");
    const [draftRes, invRes, resRes, bankRes] = await Promise.all([
      teacherApiGet(`teacher-draft-load?testId=${encodeURIComponent(testId)}`),
      teacherApiGet(`teacher-invites?testId=${encodeURIComponent(testId)}`),
      teacherApiGet(`teacher-results?testId=${encodeURIComponent(testId)}&page=${resPage}&sort=${encodeURIComponent(resSort)}`),
      teacherApiGet(`teacher-bank-submit?testId=${encodeURIComponent(testId)}`).catch(() => ({ submissions: [] })),
    ]);
    loadedTest = draftRes?.test || null;
    invitesList = Array.isArray(invRes?.invites) ? invRes.invites : [];
    resultsData = resRes || null;
    bankSubmissions = Array.isArray(bankRes?.submissions) ? bankRes.submissions : [];
    setHubSection("workspace");
    renderTestHub();
  } catch (err) {
    if (err?.status === 403) {
      setHubSection("gate");
      renderTeacherAccessDenied(document.getElementById("testHubApprovalGate"), err);
      return;
    }
    setHubSection("error");
    document.getElementById("testHubErrorMsg").textContent = err?.message || "Failed to load test management hub.";
  }
}

function parseStudentsTextarea(raw) {
  return String(raw || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(",").map((p) => p.trim());
      return { name: parts[0] || "", email: parts[1] || "" };
    })
    .filter((s) => s.name.length > 0);
}

function bindEvents() {
  const signIn = async () => {
    try {
      await signInWithGoogle();
    } catch {
      showToast("Sign-in cancelled or blocked.", "error");
    }
  };
  document.getElementById("testHubSignInBtn")?.addEventListener("click", signIn);
  document.getElementById("testHubRetryBtn")?.addEventListener("click", reloadHubData);

  document.getElementById("hubEditDraftBtn")?.addEventListener("click", () => {
    if (testId) window.location.href = `/teacher/create.html?id=${encodeURIComponent(testId)}`;
  });

  document.getElementById("hubDuplicateBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const restore = setButtonBusy(btn, true, UX_STRINGS.common.saving);
    try {
      const res = await teacherApiPost(
        "teacher-test-update",
        { testId, action: "duplicate" },
        { idempotencyKey: createIdempotencyKey("tdup") }
      );
      if (res?.test?.id) {
        showToast("Duplicated! Opening draft...", "success");
        window.location.href = `/teacher/create.html?id=${encodeURIComponent(res.test.id)}`;
      }
    } catch (err) {
      restore();
      showToast(err?.message || "Duplicate failed.", "error");
    }
  });

  document.getElementById("hubCopyLinkBtn")?.addEventListener("click", () => {
    if (loadedTest?.shareCode) copyShareUrl(loadedTest.shareCode);
  });

  document.getElementById("hubShareLinkBtn")?.addEventListener("click", async () => {
    if (!loadedTest?.shareCode) return;
    const url = buildGuestShareUrl(loadedTest.shareCode);
    const msg = `${loadedTest.title || "Paper AI Test"}\nStart test: ${url}`;
    if (navigator.share) {
      try {
        await navigator.share({ title: loadedTest.title, text: msg, url });
        return;
      } catch {}
    }
    window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, "_blank", "noopener,noreferrer");
  });

  document.getElementById("hubDownloadQrBtn")?.addEventListener("click", async () => {
    if (loadedTest?.shareCode) {
      const qrRes = await downloadQrPng(buildGuestShareUrl(loadedTest.shareCode), `paper-ai-${loadedTest.shareCode}.png`);
      if (qrRes && qrRes.ok === false) {
        showToast(UX_STRINGS.p1.download.qrTooLarge, "info", 3800);
      }
    }
  });

  document.getElementById("hubToggleLinkBtn")?.addEventListener("click", async () => {
    try {
      await teacherApiPost("teacher-test-update", { testId, action: "toggle_link" });
      await reloadHubData();
      showToast("Link status updated.", "success", 2000);
    } catch (err) {
      showToast(err?.message || "Failed to update link status.", "error");
    }
  });

  document.getElementById("hubRegenCodeBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const okRegen = await confirmDangerDialog({
      title: UX_STRINGS.confirmations.regenCodeTitle,
      body: UX_STRINGS.confirmations.regenCodeBody,
      confirmLabel: UX_STRINGS.confirmations.regenCodeAction,
      cancelLabel: UX_STRINGS.common.cancel,
      returnFocusTo: btn,
    });
    if (!okRegen) return;
    const restore = setButtonBusy(btn, true, UX_STRINGS.common.saving);
    try {
      await teacherApiPost(
        "teacher-test-update",
        { testId, action: "regenerate_code" },
        { idempotencyKey: createIdempotencyKey("tregen") }
      );
      await reloadHubData();
      showToast("New share link created (old link disabled).", "success", 2800);
    } catch (err) {
      showToast(err?.message || "Failed to regenerate link code.", "error");
    } finally {
      restore();
    }
  });

  document.getElementById("hubCloseEarlyBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const okClose = await confirmDangerDialog({
      title: UX_STRINGS.confirmations.closeEarlyTitle,
      body: UX_STRINGS.confirmations.closeEarlyBody,
      confirmLabel: UX_STRINGS.confirmations.closeEarlyAction,
      cancelLabel: UX_STRINGS.common.cancel,
      returnFocusTo: btn,
    });
    if (!okClose) return;
    const restore = setButtonBusy(btn, true, UX_STRINGS.common.saving);
    try {
      await teacherApiPost("teacher-test-update", { testId, action: "close_early" });
      await reloadHubData();
      showToast("Test closed early.", "info", 2500);
    } catch (err) {
      showToast(err?.message || "Failed to close test.", "error");
    } finally {
      restore();
    }
  });

  document.getElementById("hubExtendBtn")?.addEventListener("click", async () => {
    const val = document.getElementById("hubExtendInput")?.value;
    const ms = val ? new Date(val).getTime() : NaN;
    if (!Number.isFinite(ms)) return showToast("Select a valid closing date and time.", "error");
    try {
      await teacherApiPost("teacher-test-update", { testId, action: "extend", closesAt: ms });
      await reloadHubData();
      showToast("Window & results release time updated.", "success", 2500);
    } catch (err) {
      showToast(err?.message || "Could not extend closing time.", "error");
    }
  });

  document.getElementById("hubReleaseKeyCb")?.addEventListener("change", async (e) => {
    try {
      await teacherApiPost("teacher-test-update", { testId, action: "update_settings", releaseAnswerKey: e.target.checked });
      await reloadHubData();
      showToast("Answer key release preference saved.", "success", 2000);
    } catch (err) {
      showToast(err?.message || "Failed to save preference.", "error");
    }
  });

  document.querySelectorAll("[data-hub-mode]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await teacherApiPost("teacher-invites", { testId, action: "set_access_mode", accessMode: btn.dataset.hubMode });
        await reloadHubData();
        showToast("Access mode updated.", "success", 2000);
      } catch (err) {
        showToast(err?.message || "Could not switch access mode.", "error");
      }
    });
  });

  document.getElementById("hubSavePinBtn")?.addEventListener("click", async () => {
    const pin = document.getElementById("hubPinInput")?.value || "";
    const dlStr = document.getElementById("hubPinDeadlineInput")?.value || "";
    const pinDeadlineAt = dlStr ? new Date(dlStr).getTime() : undefined;
    try {
      await teacherApiPost("teacher-invites", { testId, action: "set_pin", pin, pinDeadlineAt });
      document.getElementById("hubPinInput").value = "";
      await reloadHubData();
      showToast("Live PIN updated cleanly.", "success", 2500);
    } catch (err) {
      showToast(err?.message || "Invalid PIN.", "error");
    }
  });

  document.getElementById("hubClearPinBtn")?.addEventListener("click", async () => {
    try {
      await teacherApiPost("teacher-invites", { testId, action: "clear_pin" });
      await reloadHubData();
      showToast("Live PIN removed.", "info", 2000);
    } catch (err) {
      showToast(err?.message || "Could not remove PIN.", "error");
    }
  });

  document.getElementById("hubCreateInvitesBtn")?.addEventListener("click", async () => {
    const rawText = document.getElementById("hubInvitesStudentList")?.value || "";
    const students = parseStudentsTextarea(rawText);
    const count = Number(document.getElementById("hubInvitesCountInput")?.value || 10);
    try {
      const res = await teacherApiPost("teacher-invites", {
        testId,
        action: "create",
        ...(students.length > 0 ? { students } : { count }),
      });
      if (Array.isArray(res?.created)) {
        freshCreatedInvites = [...res.created, ...freshCreatedInvites];
        document.getElementById("hubInvitesStudentList").value = "";
        showToast(`Created ${res.created.length} single-use invite link(s).`, "success", 2800);
      }
      await reloadHubData();
    } catch (err) {
      showToast(err?.message || "Could not create invites.", "error");
    }
  });

  document.getElementById("hubDownloadInvitesCsvBtn")?.addEventListener("click", () => {
    if (!loadedTest?.shareCode || freshCreatedInvites.length === 0) return;
    const header = "Student Name,Email,Invite Code,Personal Link";
    const rows = freshCreatedInvites.map((inv) =>
      [
        csvEscapeCell(inv.studentName || ""),
        csvEscapeCell(inv.studentEmail || ""),
        csvEscapeCell(inv.code),
        csvEscapeCell(buildPersonalUrl(loadedTest.shareCode, inv.code)),
      ].join(",")
    );
    const blob = new Blob([[header, ...rows].join("\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `invites-${loadedTest.shareCode}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });

  // Phase 6 Results & Analytics Controls
  document.querySelectorAll("[data-res-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeResTab = btn.dataset.resTab;
      renderResultsWorkspace();
    });
  });

  let searchDebounce = null;
  document.getElementById("resSearchInput")?.addEventListener("input", (e) => {
    resSearch = e.target.value;
    resPage = 1;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(reloadResultsOnly, 250);
  });
  document.getElementById("resSortSelect")?.addEventListener("change", (e) => {
    resSort = e.target.value;
    resPage = 1;
    reloadResultsOnly();
  });

  document.getElementById("resExportCsvBtn")?.addEventListener("click", async () => {
    try {
      const allRes = await teacherApiGet(`teacher-results?testId=${encodeURIComponent(testId)}&limit=300&sort=${encodeURIComponent(resSort)}`);
      const rows = allRes?.results || [];
      const header = "Rank,Name,Email,Score,MaxMarks,AccuracyPct,Correct,Wrong,Unattempted,TimeSec,Violations,Integrity,PossibleDuplicate,SubmittedAt";
      const lines = rows.map((r) =>
        [
          r.rank,
          csvEscapeCell(r.name),
          csvEscapeCell(r.email),
          r.score,
          r.maxMarks,
          r.accuracy,
          r.correct,
          r.wrong,
          r.unattempted,
          r.timeTakenSec,
          r.violationCounts?.total || 0,
          csvEscapeCell(r.integrityLabel),
          r.possibleDuplicate ? "YES" : "NO",
          csvEscapeCell(formatShortDateTime(r.submittedAt)),
        ].join(",")
      );
      const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv;charset=utf-8;" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `results-${loadedTest?.shareCode || testId}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (err) {
      showToast(err?.message || "CSV export failed.", "error");
    }
  });

  [document.getElementById("cardIncludeNameCb"), document.getElementById("cardIncludeRankCb")].forEach((cb) => {
    cb?.addEventListener("change", refreshClassCardPreview);
  });

  document.getElementById("cardSaveClassBtn")?.addEventListener("click", async () => {
    const dataUrl = await renderClassSummaryCardPng({
      testTitle: loadedTest?.title,
      dateLabel: formatShortDateTime(loadedTest?.window?.closesAt || Date.now()),
      overview: resultsData?.overview || {},
      topPerformers: resultsData?.topPerformers || [],
      includeName: Boolean(document.getElementById("cardIncludeNameCb")?.checked),
      includeRank: Boolean(document.getElementById("cardIncludeRankCb")?.checked),
    });
    await shareOrDownloadResultPng(dataUrl, { filename: `class-summary-${loadedTest?.shareCode || testId}.png`, mode: "download" });
  });

  document.getElementById("cardShareClassBtn")?.addEventListener("click", async () => {
    const dataUrl = await renderClassSummaryCardPng({
      testTitle: loadedTest?.title,
      dateLabel: formatShortDateTime(loadedTest?.window?.closesAt || Date.now()),
      overview: resultsData?.overview || {},
      topPerformers: resultsData?.topPerformers || [],
      includeName: Boolean(document.getElementById("cardIncludeNameCb")?.checked),
      includeRank: Boolean(document.getElementById("cardIncludeRankCb")?.checked),
    });
    await shareOrDownloadResultPng(dataUrl, {
      title: loadedTest?.title || "Class Results",
      filename: `class-summary-${loadedTest?.shareCode || testId}.png`,
      mode: "share",
    });
  });

  // Student Summary Modal Actions
  document.getElementById("sumModalCloseBtn")?.addEventListener("click", () => {
    if (closeSummaryModalFn) closeSummaryModalFn();
    else document.getElementById("studentSummaryModal")?.classList.add("hidden");
  });

  document.getElementById("sumModalSaveNoteBtn")?.addEventListener("click", async (e) => {
    if (!activeModalStudent) return;
    const btn = e.currentTarget;
    const restore = setButtonBusy(btn, true, UX_STRINGS.common.saving);
    const note = document.getElementById("sumModalNoteInput")?.value || "";
    try {
      await teacherApiPost("teacher-results", {
        testId,
        action: "save_note",
        emailHash: activeModalStudent.emailHash,
        note,
      }, { idempotencyKey: createIdempotencyKey("tnote") });
      showToast("Private teacher note saved.", "success", 2200);
      await reloadResultsOnly();
    } catch (err) {
      showToast(err?.message || "Failed to save note.", "error");
    } finally {
      restore();
    }
  });

  document.getElementById("sumModalSavePngBtn")?.addEventListener("click", async () => {
    if (!activeModalStudent) return;
    const dataUrl = await renderStudentResultCardPng({
      testTitle: loadedTest?.title,
      dateLabel: formatShortDateTime(activeModalStudent.submittedAt),
      student: activeModalStudent,
      includeName: Boolean(document.getElementById("cardIncludeNameCb")?.checked),
      includeRank: Boolean(document.getElementById("cardIncludeRankCb")?.checked),
    });
    await shareOrDownloadResultPng(dataUrl, { filename: `result-${activeModalStudent.name.replace(/\s+/g, "-")}.png`, mode: "download" });
  });

  document.getElementById("sumModalSharePngBtn")?.addEventListener("click", async () => {
    if (!activeModalStudent) return;
    const dataUrl = await renderStudentResultCardPng({
      testTitle: loadedTest?.title,
      dateLabel: formatShortDateTime(activeModalStudent.submittedAt),
      student: activeModalStudent,
      includeName: Boolean(document.getElementById("cardIncludeNameCb")?.checked),
      includeRank: Boolean(document.getElementById("cardIncludeRankCb")?.checked),
    });
    await shareOrDownloadResultPng(dataUrl, {
      title: `${loadedTest?.title} — Result`,
      filename: `result-${activeModalStudent.name.replace(/\s+/g, "-")}.png`,
      mode: "share",
    });
  });

  document.getElementById("sumModalResetBtn")?.addEventListener("click", async (e) => {
    if (!activeModalStudent) return;
    const btn = e.currentTarget;
    const okReset = await confirmDangerDialog({
      title: UX_STRINGS.confirmations.resetAttemptTitle,
      body: UX_STRINGS.confirmations.resetAttemptBody(activeModalStudent.name || "this student"),
      confirmLabel: UX_STRINGS.confirmations.resetAttemptAction,
      cancelLabel: UX_STRINGS.common.cancel,
      returnFocusTo: btn,
    });
    if (!okReset) return;
    const restore = setButtonBusy(btn, true, UX_STRINGS.common.saving);
    try {
      await teacherApiPost(
        "teacher-reset-attempt",
        {
          testId,
          emailHash: activeModalStudent.emailHash,
          confirm: true,
          reason: "Teacher reset via results card",
        },
        { idempotencyKey: createIdempotencyKey("treset") }
      );
      if (closeSummaryModalFn) closeSummaryModalFn();
      else document.getElementById("studentSummaryModal")?.classList.add("hidden");
      showToast("Attempt reset! Student may take 1 new attempt.", "success", 3000);
      await reloadHubData();
    } catch (err) {
      showToast(err?.message || "Reset attempt failed.", "error");
    } finally {
      restore();
    }
  });

  document.getElementById("sumModalDeleteBtn")?.addEventListener("click", async (e) => {
    if (!activeModalStudent) return;
    const btn = e.currentTarget;
    const okDel = await confirmDangerDialog({
      title: UX_STRINGS.confirmations.deleteResultTitle,
      body: UX_STRINGS.confirmations.deleteResultBody(activeModalStudent.name || "this student"),
      confirmLabel: UX_STRINGS.confirmations.deleteResultAction,
      cancelLabel: UX_STRINGS.common.cancel,
      returnFocusTo: btn,
    });
    if (!okDel) return;
    const restore = setButtonBusy(btn, true, "Deleting...");
    try {
      await teacherApiPost(
        "teacher-results",
        {
          testId,
          action: "delete_result",
          emailHash: activeModalStudent.emailHash,
          confirm: true,
        },
        { idempotencyKey: createIdempotencyKey("tdelres") }
      );
      if (closeSummaryModalFn) closeSummaryModalFn();
      else document.getElementById("studentSummaryModal")?.classList.add("hidden");
      showToast("Result deleted.", "info", 2200);
      await reloadHubData();
    } catch (err) {
      showToast(err?.message || "Could not delete result.", "error");
    } finally {
      restore();
    }
  });

  document.getElementById("hubBankSubmitBtn")?.addEventListener("click", async (e) => {
    const consent = Boolean(document.getElementById("hubBankConsentCb")?.checked);
    if (!consent) {
      showToast("Tick the consent checkbox first.", "warning");
      return;
    }
    const btn = e.currentTarget;
    const restore = setButtonBusy(btn, true, UX_STRINGS.common.saving);
    try {
      const res = await teacherApiPost(
        "teacher-bank-submit",
        { testId, action: "submit", bankConsent: true },
        { idempotencyKey: createIdempotencyKey("tbank") }
      );
      const s = res?.summary || {};
      const queued = Number(s.queuedForReview) || 0;
      const skipped = (Number(s.skippedDuplicates) || 0) + (Number(s.failedVerification) || 0);
      showToast(
        UX_STRINGS.p1.partialSuccess.bankSummary(queued, skipped),
        skipped > 0 ? "info" : "success",
        3600
      );
      await reloadHubData();
    } catch (err) {
      showToast(err?.message || "Could not submit questions to bank.", "error");
    } finally {
      restore();
    }
  });

  document.getElementById("hubBankSubmissionsList")?.addEventListener("click", async (e) => {
    const wBtn = e.target.closest("button[data-bank-withdraw]");
    if (wBtn) {
      try {
        await teacherApiPost("teacher-bank-submit", { action: "withdraw", subId: wBtn.dataset.bankWithdraw }, { idempotencyKey: createIdempotencyKey("tbank_w") });
        showToast("Submission withdrawn.", "info", 2200);
        await reloadHubData();
      } catch (err) {
        showToast(err?.message || "Could not withdraw submission.", "error");
      }
      return;
    }
    const rBtn = e.target.closest("button[data-bank-remove-req]");
    if (rBtn) {
      const okReq = await confirmDangerDialog({
        title: "Request Removal from Question Bank?",
        body: "Paper AI admins will review your removal request and unpublish this question from future student tests.",
        confirmLabel: "Send removal request",
        cancelLabel: UX_STRINGS.common.cancel,
        returnFocusTo: rBtn,
      });
      if (!okReq) return;
      try {
        await teacherApiPost(
          "teacher-bank-submit",
          {
            action: "request_removal",
            subId: rBtn.dataset.bankRemoveReq,
            reason: "Author requested removal",
          },
          { idempotencyKey: createIdempotencyKey("tbank_r") }
        );
        showToast("Removal request sent to Paper AI admins.", "success", 2800);
        await reloadHubData();
      } catch (err) {
        showToast(err?.message || "Could not send removal request.", "error");
      }
    }
  });

  onAuth((user) => {
    currentUser = user;
    bindTeacherAuthHeader(user, { signInFn: signIn, signOutFn: signOutUser });
    if (!user) {
      setHubSection("signedOut");
      return;
    }
    reloadHubData();
  });
}

function initTestHub() {
  renderTeacherShell({ activeTab: "tests", maxWidthClass: "max-w-6xl", showSidebar: true });
  const signedOutMascot = document.getElementById("testHubMascot");
  if (signedOutMascot) renderMascot(signedOutMascot, "waving", { width: 76, height: 88 });
  const urlParams = new URLSearchParams(window.location.search);
  testId = String(urlParams.get("id") || "").trim();
  bindEvents();
}

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", initTestHub);
}
