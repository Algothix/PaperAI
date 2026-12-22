import {
  escapeHtml,
  initTheme,
  setupAvatar,
} from "/js/ui.js";

export const TEACHER_NAV_ITEMS = [
  { id: "dashboard", label: "Dashboard", icon: "grid_view", href: "/teacher/index.html" },
  { id: "tests", label: "Tests", icon: "menu_book", href: "/teacher/tests.html" },
  { id: "create", label: "Create", icon: "edit_document", href: "/teacher/create.html" },
  { id: "results", label: "Results", icon: "monitoring", href: "/teacher/tests.html?tab=results" },
  { id: "profile", label: "Profile", icon: "person", href: "/teacher/profile.html" },
];

export function renderTeacherShell({
  activeTab = "dashboard",
  maxWidthClass = "max-w-6xl",
  showSidebar = true,
} = {}) {
  const headerHost = document.getElementById("teacherHeader");
  const navHost = document.getElementById("teacherNav");
  const footerHost = document.getElementById("teacherFooter");

  if (headerHost) {
    headerHost.innerHTML = `
      <header id="teacherTopBar" class="sticky top-0 z-30 bg-paper/95 backdrop-blur border-b-2 border-ink no-print">
        <div class="${maxWidthClass} mx-auto px-sm sm:px-lg py-sm sm:py-md flex items-center justify-between gap-2 sm:gap-sm">
          <div class="flex items-center gap-1.5 sm:gap-sm min-w-0">
            <a href="/index.html" class="flex items-center gap-1.5 sm:gap-sm shrink-0">
              <div class="w-8 h-8 bg-white border-2 border-ink logo-tilt flex items-center justify-center paper-stamp-shadow">
                <span class="font-display text-title-md font-bold text-ink">P</span>
              </div>
              <span class="font-headline text-headline-md font-bold tracking-tight text-ink">Paper</span>
            </a>
            <span class="hidden sm:inline font-label text-[10px] text-jeeblue border border-jeeblue bg-white px-2 py-0.5 uppercase tracking-wider shrink-0">TEACHER PORTAL</span>
            <span class="sm:hidden font-label text-[9px] text-jeeblue border border-jeeblue bg-white px-1.5 py-0.5 uppercase tracking-wider shrink-0">TEACHER</span>
          </div>

          <div class="flex items-center gap-1.5 sm:gap-sm shrink-0">
            <a href="/index.html" class="hit-target-24 hidden sm:inline font-label text-label-md text-pencil hover:text-ink hover:underline uppercase">Student App</a>
            <button id="themeToggleBtn" type="button" class="hit-target-24 border border-ink bg-white px-2 py-1 font-label text-[10px] sm:text-[11px] text-ink hover:bg-ink hover:text-paper transition-colors uppercase cursor-pointer whitespace-nowrap shrink-0">
              🌙 DARK
            </button>
            <div id="authNavContainer" class="flex items-center gap-1.5 sm:gap-2">
              <button id="loginHeaderBtn" type="button" class="inline-flex items-center gap-1.5 border-2 border-ink bg-ink text-paper px-2.5 sm:px-3 py-1 sm:py-1.5 font-display font-bold text-[11px] sm:text-xs uppercase tracking-wider paper-stamp-shadow hover:bg-examred transition-colors cursor-pointer whitespace-nowrap">
                <span>Sign In</span>
              </button>
              <div id="userProfileNav" class="hidden items-center gap-1.5 sm:gap-2 border-2 border-ink px-1.5 sm:px-2 py-1 bg-white">
                <img id="userAvatar" src="" alt="Teacher profile" class="w-6 h-6 rounded-full border border-ink object-cover" referrerpolicy="no-referrer" />
                <span id="userNameNav" class="font-display font-bold text-xs text-ink hidden sm:inline max-w-[110px] truncate">--</span>
                <button id="logoutBtn" type="button" class="hit-target-24 text-examred font-label hover:underline text-[10px] uppercase cursor-pointer">LOGOUT</button>
              </div>
            </div>
          </div>
        </div>
        <div id="teacherOfflineBanner" role="status" aria-live="polite" class="hidden bg-examred text-paper font-label text-xs uppercase text-center px-lg py-xs border-t border-ink">
          You are offline &mdash; draft edits stay on this device; reconnect to sync to the server.
        </div>
      </header>`;
  }

  if (typeof window !== "undefined") {
    import("/js/ui-states.js").then((m) => m.initVersionAndStatusMonitor?.()).catch(() => {});
  }

  if (navHost) {
    document.body.classList.toggle("has-desktop-sidebar", showSidebar);

    const sidebarLinks = TEACHER_NAV_ITEMS.map((item) => {
      const isActive = item.id === activeTab;
      return `<a href="${item.href}" data-teacher-nav="${item.id}" ${isActive ? 'aria-current="page"' : ""}
        class="px-md py-sm border-2 flex items-center gap-sm font-label text-label-md uppercase transition-colors ${
          isActive
            ? "bg-ink text-paper border-ink font-bold paper-stamp-shadow"
            : "bg-white text-ink border-ink hover:bg-paper"
        }">
        <span class="material-symbols-outlined text-[18px]" aria-hidden="true">${item.icon}</span>
        <span>${escapeHtml(item.label)}</span>
      </a>`;
    }).join("");

    const isApplyActive = activeTab === "apply";

    navHost.innerHTML = `
      <aside id="teacherDesktopSidebar" aria-label="Teacher sidebar" class="hidden ${showSidebar ? "lg:flex " : ""}fixed left-0 top-0 bottom-0 bg-paper border-r-2 border-ink flex-col justify-between p-md z-20 no-print">
        <nav class="flex flex-col gap-sm">
          <span class="font-label text-[10px] text-pencil uppercase tracking-widest px-1 pb-1">TEACHER WORKSPACE</span>
          ${sidebarLinks}
        </nav>
        <div class="border-t border-gridline pt-sm space-y-1 font-label text-[10px] text-pencil">
          <a href="/teacher/apply.html" ${isApplyActive ? 'aria-current="page"' : ""} class="hit-target-24 block hover:text-ink hover:underline uppercase ${isApplyActive ? "text-ink font-bold underline" : ""}">Educator Setup</a>
          <a href="/index.html" class="hit-target-24 block hover:text-ink hover:underline uppercase">Student App &rarr;</a>
        </div>
      </aside>

      <nav id="teacherBottomNav" aria-label="Teacher mobile navigation" class="${showSidebar ? "" : "hidden "}lg:hidden fixed bottom-0 left-0 right-0 z-30 bg-white border-t-2 border-ink no-print">
        <div class="max-w-md mx-auto grid grid-cols-5">
          ${TEACHER_NAV_ITEMS.map((item, idx) => {
            const isActive = item.id === activeTab;
            const borderRight = idx < TEACHER_NAV_ITEMS.length - 1 ? "border-r border-gridline" : "";
            return `<a href="${item.href}" data-teacher-nav="${item.id}" ${isActive ? 'aria-current="page"' : ""}
              class="min-h-14 py-xs flex flex-col items-center justify-center gap-0.5 ${borderRight} ${
                isActive ? "bg-ink text-paper" : "bg-white text-ink hover:bg-paper"
              }">
              <span class="material-symbols-outlined text-[20px]" aria-hidden="true">${item.icon}</span>
              <span class="font-label text-[10px] font-semibold uppercase tracking-wide">${escapeHtml(item.label)}</span>
            </a>`;
          }).join("")}
        </div>
      </nav>`;
  }

  if (footerHost) {
    footerHost.innerHTML = `
      <footer class="border-t-2 border-ink/15 mt-16 bg-paper/90 backdrop-blur no-print">
        <div class="${maxWidthClass} mx-auto px-lg py-2xl flex flex-col sm:flex-row items-center justify-between gap-lg text-xs font-label text-pencil">
          <div class="text-center sm:text-left space-y-1">
            <div class="font-display font-bold text-ink text-sm">Paper AI — Teacher Platform</div>
            <div>Strict zero-trust test hosting for JEE, NEET &amp; MHT-CET educators.</div>
          </div>
          <div class="flex flex-wrap items-center justify-center gap-4 uppercase">
            <a href="/about.html" class="hit-target-24 hover:text-ink hover:underline">About</a>
            <span>&middot;</span>
            <a href="/feedback.html" class="hit-target-24 hover:text-ink hover:underline">Feedback</a>
            <span>&middot;</span>
            <a href="/privacy.html" class="hit-target-24 hover:text-ink hover:underline">Privacy</a>
            <span>&middot;</span>
            <a href="/terms.html" class="hit-target-24 hover:text-ink hover:underline">Terms</a>
          </div>
        </div>
      </footer>`;
  }

  const syncTeacherOnline = () => {
    const b = document.getElementById("teacherOfflineBanner");
    if (b && typeof navigator !== "undefined") {
      b.classList.toggle("hidden", navigator.onLine !== false);
    }
  };
  syncTeacherOnline();
  if (typeof window !== "undefined" && !window.__teacherOfflineListenerBound) {
    window.__teacherOfflineListenerBound = true;
    window.addEventListener("offline", syncTeacherOnline);
    window.addEventListener("online", syncTeacherOnline);
  }

  initTheme(document.getElementById("themeToggleBtn"));
}

export function bindTeacherAuthHeader(user, { signInFn, signOutFn } = {}) {
  const loginBtn = document.getElementById("loginHeaderBtn");
  const logoutBtn = document.getElementById("logoutBtn");
  const profileNav = document.getElementById("userProfileNav");
  const avatar = document.getElementById("userAvatar");
  const nameEl = document.getElementById("userNameNav");

  if (loginBtn && !loginBtn.dataset.bound && signInFn) {
    loginBtn.dataset.bound = "1";
    loginBtn.addEventListener("click", () => signInFn());
  }
  if (logoutBtn && !logoutBtn.dataset.bound && signOutFn) {
    logoutBtn.dataset.bound = "1";
    logoutBtn.addEventListener("click", () => signOutFn());
  }

  if (user) {
    const displayName = user.displayName || (user.email || "").split("@")[0] || "Teacher";
    loginBtn?.classList.add("hidden");
    profileNav?.classList.remove("hidden");
    profileNav?.classList.add("flex");
    if (avatar) setupAvatar(avatar, user.photoURL, displayName);
    if (nameEl) nameEl.textContent = displayName;
  } else {
    loginBtn?.classList.remove("hidden");
    profileNav?.classList.add("hidden");
    profileNav?.classList.remove("flex");
  }
}
