/**
 * Central UX copy catalog for Paper AI UI states (plain, concise, encouraging).
 * Designed for easy localization into Hindi / Marathi later.
 */
export const UX_STRINGS = Object.freeze({
  common: Object.freeze({
    retry: "Retry now",
    cancel: "Cancel",
    close: "Close",
    backHome: "Back to Home",
    saving: "Saving...",
    saved: "Saved",
    signIn: "Sign In",
    checkStatus: "Check status",
  }),

  offline: Object.freeze({
    studentBanner:
      "You are offline. Saved pages stay readable, but generating papers and syncing progress need an internet connection.",
    teacherBanner:
      "You are offline. Local draft edits stay on this device, but publishing and loading results need a connection.",
    examStrictBanner:
      "You are offline. Your answers are saved on this device and queued to sync. Your timer keeps running on the server. No extra time, no pause.",
  }),

  reconnecting: Object.freeze({
    attempt: (attempt, max) => `Connection dropped — reconnecting (Attempt ${attempt} of ${max})...`,
    waitingOnline: "Back online — syncing saved updates...",
    syncedDone: "Back online — all saved changes synced.",
  }),

  sync: Object.freeze({
    deviceOnly: "Saved on this device",
    syncing: "Syncing to server...",
    synced: "Synced to server",
    failed: "Sync failed — Retry",
  }),

  timeout: Object.freeze({
    title: "Request Timed Out",
    examBody:
      "The server took too long to reply. Do not submit again yet — your attempt may already be saved.",
    genBody:
      "Generation is taking longer than expected. Check whether your paper is ready before trying again so quota is not spent twice.",
    actionCheck: "Check status",
  }),

  sessionExpired: Object.freeze({
    title: "Sign-In Expired",
    body: "Please sign in again to save your changes. What you typed stays right here.",
    cta: "Sign in to continue",
  }),

  unsavedChanges: Object.freeze({
    title: "Unsaved Changes",
    body: (itemName = "this page") =>
      `You have unsaved edits in ${itemName}. Choose what to do before leaving.`,
    save: "Save changes",
    discard: "Discard changes",
    stay: "Stay on this page",
  }),

  conflict: Object.freeze({
    title: "Newer Version Saved Elsewhere",
    body: (title = "this draft", ver = "") =>
      `Another tab or device saved a newer copy of ${title}${ver ? ` (v${ver})` : ""}. Keeping your version blindly could overwrite recent edits.`,
    review: "Review latest",
    keepMine: "Keep mine anyway",
    saveCopy: "Save as new copy",
  }),

  confirmations: Object.freeze({
    examSubmitTitle: "Submit Test Now?",
    examSubmitBody: ({ answered = 0, unanswered = 0, marked = 0 } = {}) =>
      `Once submitted, your answers are locked and graded on the server. Answered: ${answered}, Unanswered: ${unanswered}, Marked for review: ${marked}.`,
    examSubmitAction: "Submit test",

    examLeaveTitle: "Leave Active Test?",
    examLeaveBody:
      "Leaving or opening a new test ends this active tab session and leaves your attempt open until timer expiry. Submit first if you want your score graded.",
    examLeaveAction: "Leave test",

    closeEarlyTitle: "Close Test Early?",
    closeEarlyBody:
      "Students will no longer be able to start this test. Already-running attempts finish per your hard-stop rule.",
    closeEarlyAction: "Close test early",

    regenCodeTitle: "Generate New Share Code?",
    regenCodeBody:
      "The old student link and QR code will stop working immediately. You will need to share the new link.",
    regenCodeAction: "Regenerate link",

    revokeInviteTitle: "Revoke Student Invite?",
    revokeInviteBody:
      "This single-use link will stop working right away unless you issue a new invite.",
    revokeInviteAction: "Revoke invite",

    resetAttemptTitle: "Reset Student Attempt?",
    resetAttemptBody: (name = "this student") =>
      `This permanently deletes the recorded score for ${name} and allows exactly one fresh attempt.`,
    resetAttemptAction: "Reset attempt",

    deleteResultTitle: "Delete Student Result?",
    deleteResultBody: (name = "this student") =>
      `This permanently removes ${name}'s score and cannot be undone.`,
    deleteResultAction: "Delete result",
  }),

  rateLimit: Object.freeze({
    lockedBtn: (sec) => `Retry in ${sec}s`,
    hourlyMsg: (sec) => `Too many requests right now. You can try again in ${sec}s.`,
  }),

  validation: Object.freeze({
    required: "Please fill in this field.",
    email: "Please enter a valid email address (for example name@example.com).",
    minLen: (label, n) => `${label} must be at least ${n} characters.`,
    apiKeyFormat: "Gemini API keys must be at least 20 characters with no spaces.",
  }),

  guest: Object.freeze({
    missingCodeTitle: "Test Link Incomplete",
    missingCodeBody:
      "This link is missing its test code. Ask your teacher for the full classroom test link and open it again.",
  }),

  p1: Object.freeze({
    empty: Object.freeze({
      defaultTitle: "Nothing here yet",
      defaultBody: "Once you complete a test or save items, they will appear right here.",
      defaultAction: "Go Home",
    }),
    noResults: Object.freeze({
      title: "No matching items",
      body: (query = "", filterSummary = "") => {
        const parts = [];
        if (query) parts.push(`search "${query}"`);
        if (filterSummary) parts.push(`filters (${filterSummary})`);
        return parts.length
          ? `Nothing matches your ${parts.join(" and ")}.`
          : "No items match the selected filters.";
      },
      clearLabel: "Clear filters",
    }),
    permissionDenied: Object.freeze({
      signInTitle: "Sign in to continue",
      signInBody: "Please sign in with your Google account to open this page.",
      ownerTitle: "Restricted to test owner",
      ownerBody: "Only the educator who created this test can open, edit, or view its analytics.",
      suspendedTitle: "Teacher access paused",
      suspendedBody: "Your teacher workspace access is currently paused. Contact support if you think this is a mistake.",
      roleTitle: "Access denied",
      roleBody: "Your current account does not have permission to open this area.",
      homeLabel: "Back to Home",
      teacherHomeLabel: "Open Teacher Dashboard",
      applyLabel: "Open Educator Portal",
    }),
    error: Object.freeze({
      defaultTitle: "Could not load this section",
      defaultBody: "Something interrupted the request. Check your connection and try again.",
      retryLabel: "Try again",
    }),
    partialSuccess: Object.freeze({
      genTitle: (readyCount, targetCount) => `${readyCount} of ${targetCount} questions ready`,
      genBody: (failedCount) =>
        `${failedCount} remaining questions hit a server or network error. You can start with the ${failedCount > 0 ? "ready questions" : "generated set"} or retry the rest.`,
      useReadyLabel: (n) => `Use ${n} ready questions`,
      retryRemainingLabel: "Retry remaining",
      csvSummary: (imported, skipped) =>
        `Imported ${imported} question${imported === 1 ? "" : "s"}; skipped ${skipped} row${skipped === 1 ? "" : "s"}.`,
      bankSummary: (queued, skipped) =>
        `Submitted ${queued} question${queued === 1 ? "" : "s"} for verification & review${skipped ? `; skipped ${skipped}` : ""}.`,
    }),
    cancelled: Object.freeze({
      title: "Generation stopped",
      bodyQuotaUsed:
        "Generation was cancelled before finishing. Your test quota for this request was recorded when the session started.",
      bodyNoQuota:
        "Generation was cancelled before starting any batch. No quota was spent.",
      restartLabel: "Adjust settings & start again",
    }),
    oldData: Object.freeze({
      justNow: "Updated just now",
      minsAgo: (m) => `Updated ${m} min ago`,
      hoursAgo: (h) => `Updated ${h} hr ago`,
      staleNotice: "Cached view — refresh for the latest numbers.",
      refreshLabel: "Refresh",
    }),
    background: Object.freeze({
      keepOpen:
        "Keep this tab open until generation completes — leaving or closing stops remaining batches on this device.",
      serverRuns:
        "Server verification continues in the background once submitted; check the queue status anytime.",
    }),
    queue: Object.freeze({
      waitingLabel: "Waiting for next AI verification slot...",
    }),
    download: Object.freeze({
      exportDone: (exported, total) => `Exported ${exported} of ${total} items.`,
      qrTooLarge:
        "This classroom URL is too long for a compact Version-5 QR code. Copy or share the link directly instead.",
    }),
  }),

  p2: Object.freeze({
    undo: Object.freeze({
      undoLabel: "Undo",
      restored: "Undone cleanly.",
      clearAnswerMsg: "Answer cleared.",
      deleteQuestionMsg: (num) => `Removed question ${num}.`,
      archiveTestMsg: (title) => `Archived "${title}".`,
      unstarVaultMsg: "Removed from Vault.",
      deleteNoteMsg: "Note cleared.",
      deleteMistakeMsg: "Mistake card removed.",
    }),
    optimistic: Object.freeze({
      failedRollback: (action = "save change") => `Could not ${action}. Your previous state was restored.`,
      resolvedDone: "Marked as resolved — removed from active due queue.",
      reopenedDone: "Reopened into your revision queue.",
    }),
    firstTime: Object.freeze({
      badge: "GETTING STARTED",
      title: "Your 3-step week one plan",
      body: "Complete these three quick habits to calibrate weak topics and lock in accurate readiness scores.",
      ctaLabel: "Take a diagnostic or first test",
      skipLabel: "Skip for now",
      doneSummary: "Starter checklist finished! You're ready for regular timed mocks.",
      steps: Object.freeze([
        Object.freeze({
          key: "firstTest",
          label: "Take a diagnostic or first mock test",
          detail: "Sets your baseline accuracy, speed, and weak chapters",
          href: "practice.html",
        }),
        Object.freeze({
          key: "reviewMistake",
          label: "Review or resolve a mistake in Notebook",
          detail: "Tag careless errors vs concept gaps right after grading",
          href: "notebook.html",
        }),
        Object.freeze({
          key: "planWeekend",
          label: "Plan your weekend streak days",
          detail: "Pick Saturday, Sunday, or both in Study Goals",
          href: "profile.html#study-goals",
        }),
      ]),
    }),
    completion: Object.freeze({
      onboardingTitle: "Study goals saved — workspace calibrated",
      onboardingBody: (targetLabel = "your target exam") =>
        `Your dashboard, league cohort, and Daily Challenge now prioritize ${targetLabel}. This setup prompt will not appear again.`,
      wizardTitle: "Test published and ready to share",
      wizardBody:
        "Your question paper is frozen under Strict Mode rules, share link & QR code are active, and student answers stay server-only.",
    }),
    update: Object.freeze({
      bannerText: "A newer version of Paper AI is available.",
      refreshBtn: "Refresh now",
      dismissBtn: "Dismiss",
    }),
    maintenance: Object.freeze({
      scheduledText: (windowText) =>
        windowText
          ? `Planned maintenance window (${windowText}). Already-running exams finish normally.`
          : "Planned maintenance is active — starting new tests is paused while active attempts finish cleanly.",
      statusLinkLabel: "Status page",
      detailsLabel: "Details",
    }),
  }),
});
