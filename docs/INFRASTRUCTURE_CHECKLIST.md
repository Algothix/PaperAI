# Paper AI — Owner Infrastructure & Console Checklist

**Purpose:** Security controls (`B09`, `B13`, `#11`, `#12`, `#13`, `#14`, `B19`, `B20`) that depend on cloud dashboards, DNS/CDN providers, and environment secrets outside application source code. Complete these directly in the respective consoles.

---

## 1. Account Security & 2-Step Verification (`B09`)
Turn on hardware key or authenticator-app **2-Step Verification (MFA)** on every administrative account owning Paper AI infrastructure:
- [ ] **Google / Firebase / Google Cloud account** (Project: `paper-ai-1a2c9`)
- [ ] **GitHub account** hosting the Paper AI repository
- [ ] **Vercel account** (`paperaitestgenerator.vercel.app`)
- [ ] **Cloudflare account** (if Turnstile / DNS / Proxy is active)
- [ ] **Domain registrar account** (if custom domain is attached)

---

## 2. Secrets, Key Rotation & Environment Variables (`B12`, `B13`, `B15`, `#14`)
Verify every production variable in **Vercel Dashboard -> Settings -> Environment Variables (Production + Preview)**:
- [ ] `GEMINI_API_KEY`: Confirm server-only (not prefixed with anything public) and rotate periodically.
- [ ] `FIREBASE_SERVICE_ACCOUNT_B64`: Stored in Vercel Env only, zero copies committed or left in downloads.
- [ ] `ALLOWED_ORIGIN`: Set strictly to exact origin(s), e.g. `https://paperaitestgenerator.vercel.app` (no `*`, no trailing slash).
- [ ] `ADMIN_EMAILS`: Set explicitly to authorized owner email(s); confirm Firebase Custom Claim `admin: true` is set on owner UID(s) via Admin SDK so hardcoded fallbacks can be removed cleanly.
- [ ] `TEACHER_HMAC_SECRET` *(new for Phase 4 B08/B12)*: Generate a random 256-bit hex/base64 secret (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`) for HMAC hashing of PINs, invites, and email locks (prefix `v1:` for key rotation).
- [ ] `TEACHER_IP_HASH_SALT`: Set to an independent random 256-bit secret (replacing the fallback string).
- [ ] `TEACHER_TURNSTILE_ENABLED` & `TURNSTILE_SECRET_KEY`: Create a free Cloudflare Turnstile widget for production domains, set secret key in Vercel, and configure the site key in `teacher/js/teacher-config.js`.
- [ ] **Git History Check:** Automated scan (`AIza`, `BEGIN PRIVATE KEY`, Turnstile test keys) found no leaked server/Gemini keys in git history. If any older pre-git copy or manual test key was ever pasted publicly, rotate it now.

---

## 3. Firebase & Google Cloud Console Restrictions (`B13`)
1. **Google Cloud Console -> APIs & Services -> Credentials -> Browser API key (`AIza...` used in `js/firebase-init.js`):**
   - [ ] Set **Application restrictions** -> **Websites (HTTP referrers)** allowing only:
     - `https://paperaitestgenerator.vercel.app/*`
     - Local dev origin (`http://localhost:3000/*`) only on a non-prod key if used separately.
   - [ ] Set **API restrictions** -> **Restrict key** to only required Firebase client APIs (Identity Toolkit API, Token Service API, Cloud Firestore API, Firebase Installations API if used). **Never include Generative Language API (Gemini) on the Firebase Web key.**
2. **Firebase Console -> Authentication -> Settings -> Authorized domains:**
   - [ ] Remove unused preview/wildcard domains; keep only exact production domain(s) and `localhost` for local testing if needed.

---

## 4. Hosting Edge, Caching & Log Retention (`#11`, `#12`, `#13`, `#14`, `B19`)
1. **Vercel Edge (`#11` HTTP/2 Rapid Reset, `#12` HTTP Request Smuggling, `#13` Cache Poisoning):**
   - [ ] Confirm Vercel platform DDoS / Firewall / HTTP/2 edge protections are active (Vercel manages TLS/H2 termination automatically; confirm Attack Challenge Mode availability if targeted).
   - [ ] Verify Vercel CDN / Edge Network does NOT key cached `/api/public-testimonials` responses on `Host` or `X-Forwarded-Host` and strips spoofed forwarding headers at edge ingress (`x-vercel-forwarded-for` / `x-real-ip`).
2. **If Cloudflare Proxy Is Placed in Front of Vercel (`#14`):**
   - [ ] Enable **"Authenticated Origin Pulls"** or Vercel firewall rules so attackers cannot bypass Cloudflare WAF/rate-limiting by hitting the raw Vercel origin URL directly.
3. **Log Retention (`B19`):**
   - [ ] Check Vercel Project -> Logs retention policy (Hobby keeps short runtime logs) and ensure no unredacted third-party error tracker (e.g., Sentry/LogRocket without scrubbing) is connected.

---

## 5. GitHub & Supply Chain Monitoring (`B20`)
- [ ] **GitHub -> Repository Settings -> Code security and analysis:**
  - Enable **Dependabot alerts** and **Dependabot security updates** (free for public and private repos).
  - Turn on **Secret scanning** & **Push protection** (free for public repos).
- [ ] **Routine:** Review Dependabot PRs monthly (`npm audit` and pinned CDN hashes), especially upgrading `firebase-admin` to clear the 8 transitive `moderate` advisories (`uuid <11.1.1`) when major upgrades are convenient.
- [ ] **Unapproved Page SRI Follow-Up (`B20`):** When ready to approve edits to `progress.html`, `notebook.html`, and `top-questions.html`, pin exact Chart.js / MathJax / SmilesDrawer versions with `integrity=` SRI attributes matching `admin.html` and the generator pages.

---

## 6. Legacy Netlify Decommissioning & Key Rotation (`B15`, `B18`, Owner Decision #4)
Paper AI deploys strictly to Vercel. Per approval, `netlify/` and `netlify.toml` were **not** ported with Phase 4 security patches; they remain in git for rollback history only and are excluded from Vercel deployment by `.vercelignore`.
- [ ] **Redirect or Delete Netlify Site:** Open the Netlify dashboard for any historical Paper AI deployment and delete the site (or configure an edge HTTP `301` redirect to `https://paperaitestgenerator.vercel.app` with functions disabled) so unpatched endpoints under `netlify/functions/` (`publish = "."` exposing `tests/`, `docs/`, `scripts/`) are unreachable.
- [ ] **Rotate Legacy Netlify Environment Keys:** Rotate every secret ever entered into Netlify Environment Settings (`GEMINI_API_KEY`, `FIREBASE_SERVICE_ACCOUNT_B64` / service-account private key, `ADMIN_EMAILS` / custom secrets).
- [ ] **Vercel Preview Check:** After deploying this branch/commit to Vercel, open Chrome DevTools Console across `/`, `/admin`, `/jee-generator`, `/teacher/create`, and `/t/?c=...` to verify strict CSP (`no 'unsafe-inline'` in `script-src`) + SRI scripts execute without console violations in live hosting.
