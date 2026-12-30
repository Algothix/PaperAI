# AGENT.md: Instructions for AI agents working on Paper AI

Paper AI is a free test generator and online exam platform for JEE Main, JEE Advanced, NEET UG and MHT-CET students. Real students depend on it. **Do not break what already works.**

Read this whole file before doing anything.

## 1. Golden rules

1. **Do not change the existing UI.** No existing element, layout, colour, font, spacing, icon, animation, text or behaviour changes.
2. **Do not change the paper generator backend or the main features** (section 4) unless the owner explicitly asks for that exact change.
3. **Test after every change** (section 6). Work is not done until the app is shown to work.
4. **Stay in scope.** Do only what was asked. No unrequested refactors, renames, upgrades or "clean-ups".
5. **When unsure, stop and ask** one clear question.

## 2. Before you start

- Read `Design.md`, and `PRD.md` if present.
- Read the files you will touch and everything that calls them. Do not guess file names, functions or data shapes.
- State a short plan: what you will change, which files, and what could be affected.
- Wait for approval if the plan touches anything in section 4.

## 3. UI rules

**Existing UI is frozen.** This includes pages, shared styles, shared UI scripts, the exam screen, the loading stages and all messages.

A UI change is allowed only if the owner asks for it directly.

**New UI elements** must follow `Design.md`, which is the source of truth:

- Reuse existing components, classes and tokens first. Create new ones only if none fit.
- No new colours, fonts, gradients, rounded cards or soft shadows.
- Quick reference (if it differs from `Design.md`, `Design.md` wins):
  - Ink `#0B1D33`, Paper `#F7F4EC`, Pencil `#5B6472`, Gridline `#DCE6F0`
  - Exam Red `#B23327`, JEE Blue `#1E4C8A`, Emerald `#059669`
  - Space Grotesk (headings, buttons), Source Serif 4 (body), IBM Plex Mono (labels, numbers)
  - Square corners, 2px ink borders
- New elements are **additive**. Adding one must not move, resize or restyle what is already there.
- Include loading, empty and error states, light and dark mode, keyboard access, and a 360px phone layout.
- If `Design.md` does not cover a case, ask before inventing a style.

## 4. Protected areas: do not change without explicit permission

- **Paper generator:** prompts, model calls, model settings, question selection, verification, question bank, response formats and generation endpoints.
- **Exam engine:** timer, question palette, submission, anti-cheat, server-held answers.
- **Scoring:** marking schemes, negative marking, percentile and rank estimates.
- **Accounts and data:** sign-in, roles, admin checks, quota limits, Firestore structure, rules and indexes.
- **Student features:** history, analytics, mistake notebook, revision, streaks, XP, leagues and any other live feature.

While doing other backend work, do not edit these "on the way". If your task cannot be done without touching them, explain why, show the exact proposed change, and wait.

If an approved change is needed:

- Keep it as small as possible.
- Keep existing API routes, request and response shapes, and stored data backward compatible.
- Do not delete or migrate data without separate written approval.

## 5. Project constraints

- **Free only.** No paid services, plans or APIs.
- **Vercel functions must stay under 12** (at most 11). Count them before and after. Add routes to an existing router instead of creating new function files.
- **Secrets** (model keys, service account, signing secrets) stay server-side. Never put them in client code, logs, commits or your replies.
- **Never send correct answers to the browser** where the server holds them.
- **Server decides** scores, time, quota and permissions. Never trust the client.
- **Teacher app** is separate and shares the same Firebase project. Do not change shared collections, rules or secrets for one app without checking the other.
- **Dependencies:** do not add or upgrade packages or CDN scripts without asking.

## 6. Testing: required after every change

Run the existing tests and checks first (look in `package.json` and `scripts/`). Then check what your change could affect. For any backend change, check **all** of these:

- [ ] Sign in and sign out
- [ ] Generate a test for JEE, NEET and MHT-CET
- [ ] Take a test: timer, navigation, mark for review, submit
- [ ] Score and marking are correct, including negative marks
- [ ] Quota is counted once and the limit still applies
- [ ] History and dashboard show the result
- [ ] Mistake notebook and other live features still work
- [ ] Admin page works for an admin and is refused for others
- [ ] No console errors, failed requests or server errors
- [ ] Function count is 11 or fewer

For any UI work, also compare **before and after screenshots** of affected pages, in light and dark mode, on phone and desktop. Existing elements must look the same.

Testing rules:

- Use the Firebase emulator, mocks or test accounts. Never run destructive or bulk tests on live data.
- Do not spend real model quota in loops.
- Never edit or delete a test just to make it pass.
- If you could not test something, say so. Do not claim it works.

## 7. Git and deployment

- Work on a new branch. Make small commits with clear messages.
- Do not push to the main branch, deploy, rewrite history or delete branches without permission.
- Before finishing, review your diff and remove any change that was not required.

## 8. Report when done

1. What changed, and why
2. Files touched
3. What you tested and the results
4. What you could not test
5. Any risk, and how to undo the change
