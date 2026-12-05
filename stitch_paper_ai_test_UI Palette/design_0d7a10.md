# Paper AI: Design System

This document describes the visual and interaction language already used across Paper AI and extends it for the v2 features. **Consistency beats novelty:** any new page or component must look like it was always part of the app.

## 1. Design principles

1. **Exam paper, not app chrome.** The look is a printed exam sheet on graph paper: square corners, ink-coloured borders, mono labels.
2. **Calm under pressure.** Students use this before high-stakes exams. No playful animation, no clutter, one clear action per screen region.
3. **Honest data.** Estimates are labelled as estimates. Colour never carries meaning alone.
4. **Mobile first.** Most students are on phones (360 px and up). Everything works one-handed and without horizontal scroll.
5. **One system.** Same tokens, fonts and components on every page, light and dark.

## 2. Colour tokens

Defined in the Tailwind config (the same block must appear on every page; move to a shared file during the refactor).

| Token | Hex | Use |
|---|---|---|
| `ink` | `#0B1D33` | Primary text, borders, primary buttons |
| `paper` | `#F7F4EC` | Page background, button text on ink |
| `graphite` | `#2B2B2B` | Secondary dark text |
| `pencil` | `#5B6472` | Muted text, labels, helper copy |
| `gridline` | `#DCE6F0` | Graph-paper lines, light borders, dividers |
| `examred` | `#B23327` | Accent, hover on primary buttons, warnings, NEET, errors |
| `jeeblue` | `#1E4C8A` | JEE accent |
| emerald (`emerald-600/700/50`) | Tailwind | MHT-CET accent, success, verified |
| white | `#FFFFFF` | Card surface |

**Dark mode tokens**

| Token | Hex | Use |
|---|---|---|
| `dark-bg` | `#0B131E` | Page background |
| `dark-card` | `#121E2D` | Card surface |
| `dark-border` | `#1E2D40` | Borders and dividers |
| `dark-text` | `#E2E8F0` | Primary text (headings use `#F1F5F9`) |
| `dark-muted` | `#94A3B8` | Muted text |

**Exam colours (badges, bars, chips)**

- JEE: `text-jeeblue border-jeeblue bg-jeeblue/5`
- NEET: `text-examred border-examred bg-examred/5`
- MHT-CET: `text-emerald-700 border-emerald-600 bg-emerald-50`
- Neutral: `text-pencil border-gridline`

**Semantic usage:** correct = emerald, wrong = examred, skipped = pencil, marked for review = amber (small dot only). Always pair with an icon or text label.

**Do not** add new accent colours. For the new mistake tags use the existing palette (see section 6).

## 3. Typography

| Role | Font | Notes |
|---|---|---|
| Headings, buttons, nav | Space Grotesk (500, 700) | `font-display`, tight tracking |
| Body, question text, explanations | Source Serif 4 (400, 600) | `font-serif`, comfortable line height |
| Labels, chips, numbers, timers, data | IBM Plex Mono (400, 600) | `font-mono` |

Scale (Tailwind): page title `text-3xl sm:text-4xl` bold; section title `text-xl` bold; card title `text-base` bold; body `text-sm sm:text-base`; micro-label `text-[10px]` or `text-xs`, mono, uppercase, `tracking-widest`.

**Micro-label pattern:** `font-mono text-xs text-pencil uppercase tracking-widest` above a heading (for example, "WHO WE ARE" above the page title).

Question text uses the serif body size and must leave room for MathJax; never truncate maths.

## 4. Layout and surfaces

- **Background:** graph paper, 28 px grid.
  ```css
  body {
    background-color: #F7F4EC;
    background-image:
      linear-gradient(#DCE6F0 1px, transparent 1px),
      linear-gradient(90deg, #DCE6F0 1px, transparent 1px);
    background-size: 28px 28px;
  }
  ```
- **Container:** `max-w-4xl mx-auto px-5` for content pages; wider (`max-w-6xl`) for the dashboard and admin.
- **Cards:** `bg-white border-2 border-ink p-5 sm:p-8`. Square corners. Light borders (`border-gridline`) for nested or secondary cards.
- **Spacing:** multiples of 4; sections separated by `space-y-6` to `space-y-8`.
- **Header:** sticky, `bg-paper/90 backdrop-blur border-b border-ink/10`, logo left, navigation and avatar right.
- **Footer:** `border-t border-ink/10 py-6 text-center font-mono text-xs text-pencil`.
- **Logo:** 32 px square, `border-2 border-ink`, bold "P", rotated `-3deg`, followed by the "Paper" wordmark.
- **Avatars:** round (`rounded-full`), `border-2 border-ink`; initials fallback.
- Rounded corners are used only for avatars and small status dots. Everything else is square.

## 5. Core components

### Buttons

| Type | Style |
|---|---|
| Primary | `font-display font-bold text-xs tracking-wider border-2 border-ink bg-ink text-paper py-3 px-5`; hover `bg-examred border-examred` |
| Secondary | `border-2 border-ink bg-transparent text-ink`; hover `bg-ink text-paper` |
| Danger | `border-2 border-examred text-examred`; hover `bg-examred text-paper` |
| Ghost / link | `font-mono text-xs text-pencil hover:text-ink` (for example "Back to Dashboard") |

Minimum touch target 44 px height on mobile. Disabled: 50 percent opacity, `cursor-not-allowed`. Loading: replace label with a short mono status ("Verifying...") and disable.

### Chips and tags

`font-mono text-[10px] uppercase tracking-wider border px-2 py-0.5`, coloured as in section 2. Used for exam badges, difficulty, question type (MCQ / MCQ multi / Numerical) and mistake tags.

### Stat cards

White card, 2 px ink border, mono micro-label on top, large display number below, small pencil helper line. Used in dashboard, results and notebook summary strip.

### Modals

Full-viewport overlay (`fixed inset-0 bg-ink/80 backdrop-blur-sm`), centred white card with 2 px ink border, scrollable on small screens. Existing start and caution modals are the reference.

### Toasts and inline errors

Inline errors: `border-l-2 border-examred pl-4 text-xs font-mono`. Toasts bottom-centre on mobile, auto-dismiss in about 4 seconds, same border and font rules.

### Progress stepper (new)

Used for generation: **Selecting, Generating, Verifying, Ready.** Horizontal row of four mono labels, each with a small square marker; current step in `ink`, completed in emerald with a check, upcoming in `pencil`. Below it, one line of mono status text (for example "Verifying 10 of 30 questions"). On failure, show the error inline with a "Try again" secondary button.

### Empty states and skeletons

Empty state: centred mono label, one serif sentence, one primary action. Skeletons: `bg-ink/10` bars (as used on the landing preview), no shimmer needed.

### Verified badge (new)

Tiny emerald chip with a check icon and the text "Verified", placed at the top-right of the question header. Tooltip text: "Passed automated answer check."

## 6. New feature patterns

### Results screen (negative marking, rank and percentile)

Order from top: score card (marks over maximum, large display font), counts row (correct, wrong, skipped, negative marks lost), accuracy, estimated percentile and rank, per-subject marks, time analysis, question review.

The estimate block always carries this caption in mono `text-xs text-pencil`: **"Estimated, based on previous-year trends. Not an official prediction."** Never show a rank or percentile without it.

### Time analysis

- **Chart:** bar per question, height = seconds, colour = result (emerald correct, examred wrong, pencil skipped). Dashed horizontal line = exam benchmark time per question. Use Chart.js with the site palette and mono axis labels.
- **Classification legend:** quick-correct, slow-correct, rushed-wrong, slow-wrong, skipped, shown as chips with icons so colour is not the only cue.
- **Insights:** up to four short sentences in serif body inside a left-bordered note (`border-l-2 border-ink pl-4`).

### Mistake notebook (`notebook.html`, tab 1)

- Page header with micro-label "MISTAKE NOTEBOOK".
- Summary strip: four stat cards, one per tag, plus a "top weak topics" list.
- Filters: exam, subject, topic, tag as compact selects; sticky on scroll.
- Each mistake is a card: exam chip, subject and topic in mono, question (serif), correct answer and explanation collapsed by default, tag chip (tappable to change), wrong count, note field, "Mark resolved".
- **Tag styling** (palette only, always with icon and label):

| Tag | Style | Icon idea |
|---|---|---|
| Concept error | `text-jeeblue border-jeeblue bg-jeeblue/5` | lightbulb / book |
| Calculation error | `text-examred border-examred bg-examred/5` | calculator / sigma |
| Silly mistake | `text-pencil border-pencil bg-ink/5` | warning triangle |
| Not attempted | `text-pencil border-gridline` | dash / circle |

### Revision queue (`notebook.html`, tab 2)

- Tab label shows due count: "Revise (7)".
- One question at a time in a centred white card, same question renderer as the exam, so options and numerical input look identical to a real test.
- After submit: result banner (emerald or examred left border), answer, explanation, then a primary "Next" button. Show the card's new box and next due date in mono text.
- End screen: session summary (reviewed, correct, next due date) and links to the notebook and a weak-topic test.
- Empty state: "Nothing due today." with a link to start a test.

### Weak-topic entry points

- Dashboard: card titled "Turn your weak areas into strengths" (existing copy direction) with the primary button "Practise my weak topics" and a list of the top three weak topics.
- Generator pages: a secondary button above the topic selector. It preselects topics; the student can edit before generating. If there is too little data, show an inline note, not a blocking modal.

### Generation progress

Use the stepper above. Replace the existing spinner-only state. Keep the page usable: no full-screen blocker while generating.

## 7. Dark mode

- Toggle in the header; preference stored in `localStorage` key `paper_theme` (`dark` or light).
- Currently implemented as `body.dark` overrides on top of Tailwind `darkMode: 'class'`. In the refactor, consolidate into CSS variables in the shared stylesheet so new components do not need per-page overrides.
- Cards switch to `dark-card`, borders to `dark-border`, graph-paper lines to a low-contrast variant, text to `dark-text` and `dark-muted`.
- Exam and result colours stay recognisable in dark mode; check contrast for each chip and chart series.
- Every new page and component must be reviewed in both themes before release.

## 8. Responsive behaviour

- Breakpoints follow Tailwind (`sm` 640, `md` 768, `lg` 1024).
- At 360 px: single column, no horizontal scroll, charts scroll inside their own container if needed, filters collapse behind a "Filters" button.
- Exam screen: question palette collapses into a drawer or bottom sheet on small screens; timer and submit stay reachable.
- Tables become stacked cards on mobile.

## 9. Accessibility

- Text contrast at least 4.5:1 in both themes (verify `pencil` on paper and `dark-muted` on `dark-card`).
- Visible focus ring on all interactive elements (2 px ink outline with offset; light outline in dark mode).
- All controls reachable by keyboard; modals trap focus and close with Escape (except the exam caution modal, which requires a choice).
- Charts have a text summary or table alternative.
- Never rely on colour alone: tags, results and chart series carry icons or text labels.
- Maths: MathJax output must keep screen-reader support enabled where available.

## 10. Motion

Minimal. Smooth scroll on landing, 150-200 ms colour transitions on hover, simple fade for modals and toasts. No bouncing, confetti or looping animation inside the exam flow. Respect `prefers-reduced-motion`.

## 11. Content and voice

- Tone: clear, calm, encouraging, never childish. Short sentences.
- Labels in mono uppercase for categories; sentence case for everything else.
- Be honest about uncertainty: "Estimated", "Passed automated check", "Generated 28 of 30 questions".
- Error messages say what happened and what to do next ("The server is busy. Please try again in a minute.").
- Always keep the independence disclaimer on the About page: Paper AI is not affiliated with NTA, CBSE or state bodies.

## 12. Implementation notes

- Create `/css/paper.css` for the graph-paper background, shared component classes and dark-mode variables.
- Create `/js/ui.js` exporting the header, footer, theme toggle, avatar, modal, toast and stepper helpers; every page imports it.
- Keep one Tailwind config block in a shared script so tokens cannot drift between pages.
- New pages start from `about.html` (simplest structure) and reuse the shared header and footer.

## 13. Do and don't

| Do | Don't |
|---|---|
| Square corners, 2 px ink borders | Rounded cards, soft shadows |
| Ink, paper, pencil, examred, jeeblue, emerald | New accent colours or gradients |
| Mono for labels, numbers and chips | Mono for long paragraphs |
| Label estimates and AI-derived results | Present estimates as official |
| Pair colour with icon or text | Colour-only status |
| Test both themes and 360 px | Ship a page checked only on desktop light mode |

## 14. Page inventory

| Page | Purpose | Status |
|---|---|---|
| `index.html` | Landing and dashboard (stats, mastery, weak topics, due revisions) | Exists, extend |
| `jee-generator.html` | JEE Main and Advanced tests | Exists, refactor |
| `neet-generator.html` | NEET UG tests | Exists, refactor |
| `mht-cet-generator.html` | MHT-CET tests | Exists, refactor |
| `history.html` | Past attempts, now with time analysis and tags | Exists, extend |
| `notebook.html` | Mistake notebook and revision queue | New |
| `admin.html` | Admin portal (add bank and verification metrics) | Exists, extend |
| `about.html` | About and disclaimer | Exists, update copy |
