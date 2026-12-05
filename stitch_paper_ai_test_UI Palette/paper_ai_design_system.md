---
name: "Paper AI"
description: "Printed exam-paper on graph-paper design system for Indian competitive exam preparation (JEE, NEET, MHT-CET)."
---

## Overview

Paper AI is a free, AI-powered practice test platform for Indian students (Class 11 and 12, age 16–19) preparing for JEE Main, JEE Advanced, NEET UG, and MHT-CET. The visual language is a printed exam sheet on 28px graph paper, modernised and playful: square corners, thick Ink-coloured outlines, hard offset shadows like paper cut-outs and stamps, monospaced micro labels, and rubber-stamp badges.

The interface feels motivating, fun, and easy to use while staying calm and trustworthy for high-stakes exam preparation. Energy comes through tactile motion and rewards (XP, streaks, level progress, stamp badges), never through loud colours or gradients.

## Colors

Strict palette—use only these colours consistently on every screen, with no extra accent colours or gradients. Exam colours are fixed: JEE = JEE Blue (`#1E4C8A`), NEET = Exam Red (`#B23327`), MHT-CET = Emerald (`#059669`). Amber (`#F59E0B`) is reserved strictly for rewards (XP stars, badge highlights, level-up glow) and the small marked-for-review dot.

- **Ink (`#0B1D33`):** Primary text, 2px borders, hard offset shadows, primary button fill.
- **Paper (`#F7F4EC`):** Page background and text on dark buttons.
- **Graphite (`#2B2B2B`):** Secondary dark text.
- **Pencil (`#5B6472`):** Muted text, helper copy, and micro labels.
- **Gridline (`#DCE6F0`):** 28px graph-paper lines, light borders, and dividers.
- **Exam Red (`#B23327`):** Accent, streak flame, warnings, wrong answers, NEET, and primary button hover/press.
- **JEE Blue (`#1E4C8A`):** JEE accent and concept-related items.
- **Emerald (`#059669` / `#ECFDF5`):** Correct answers, success, XP gain, MHT-CET, and verified badges.
- **Amber (`#F59E0B`):** Rewards (XP stars, badge highlights, level-up glow) and marked-for-review dot only.
- **White (`#FFFFFF`):** Card surfaces in light mode.

```yaml
colors:
  ink: "#0B1D33"
  paper: "#F7F4EC"
  graphite: "#2B2B2B"
  pencil: "#5B6472"
  gridline: "#DCE6F0"
  examred: "#B23327"
  jeeblue: "#1E4C8A"
  emerald: "#059669"
  emerald-tint: "#ECFDF5"
  amber: "#F59E0B"
  white: "#FFFFFF"
  light:
    primary: "#0B1D33"
    on-primary: "#F7F4EC"
    background: "#F7F4EC"
    surface: "#FFFFFF"
    on-surface: "#0B1D33"
    on-surface-muted: "#5B6472"
    border: "#0B1D33"
    grid: "#DCE6F0"
  dark:
    primary: "#E2E8F0"
    on-primary: "#0B131E"
    background: "#0B131E"
    surface: "#121E2D"
    on-surface: "#E2E8F0"
    on-surface-muted: "#94A3B8"
    border: "#1E2D40"
    grid: "#1E2D40"
```

## Typography

Three Google Fonts are used across every screen: **Space Grotesk** (500, 700) for headings, buttons, and navigation; **Source Serif 4** (400, 600) for body text, question text, and explanations (minimum 16px body text); and **IBM Plex Mono** (400, 600) for micro labels, chips, numbers, timers, and stats. Micro labels are uppercase mono with wide letter spacing.

```yaml
typography:
  display-lg:
    fontFamily: "Space Grotesk"
    fontSize: 36px
    fontWeight: 700
    lineHeight: 42px
    letterSpacing: -0.5px
  display-lg-mobile:
    fontFamily: "Space Grotesk"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 34px
    letterSpacing: -0.5px
  headline-lg:
    fontFamily: "Space Grotesk"
    fontSize: 24px
    fontWeight: 700
    lineHeight: 30px
    letterSpacing: -0.25px
  headline-md:
    fontFamily: "Space Grotesk"
    fontSize: 20px
    fontWeight: 700
    lineHeight: 26px
    letterSpacing: -0.2px
  title-md:
    fontFamily: "Space Grotesk"
    fontSize: 16px
    fontWeight: 700
    lineHeight: 22px
    letterSpacing: 0px
  body-lg:
    fontFamily: "Source Serif 4"
    fontSize: 18px
    fontWeight: 400
    lineHeight: 28px
    letterSpacing: 0px
  body-md:
    fontFamily: "Source Serif 4"
    fontSize: 16px
    fontWeight: 400
    lineHeight: 24px
    letterSpacing: 0px
  label-lg:
    fontFamily: "Space Grotesk"
    fontSize: 14px
    fontWeight: 700
    lineHeight: 20px
    letterSpacing: 0.5px
  label-md:
    fontFamily: "IBM Plex Mono"
    fontSize: 12px
    fontWeight: 600
    lineHeight: 16px
    letterSpacing: 0.8px
  label-sm:
    fontFamily: "IBM Plex Mono"
    fontSize: 11px
    fontWeight: 600
    lineHeight: 14px
    letterSpacing: 1.2px
```

## Layout & Spacing

Mobile-first at 390 x 844 with single-column flow, generous breathing room, and zero horizontal overflow. The background uses Paper (`#F7F4EC`) with a 28px graph-paper grid in Gridline (`#DCE6F0`). Touch targets are at least 44px–48px high. Navigation uses a sticky top header (logo, streak chip, XP chip, avatar) and a 5-item bottom tab bar (`Home`, `Practice`, `Revise`, `Progress`, `Profile`), with the active tab filled in Ink and a small Exam Red dot on `Revise` when questions are due.

```yaml
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 20px
  2xl: 24px
  3xl: 32px
  grid-step: 28px
```

## Elevation & Depth

Tactile paper cut-out and rubber-stamp depth without soft blur shadows. Cards sit on White (`#FFFFFF`) with a 2px solid Ink (`#0B1D33`) border and a hard offset shadow (`4px 4px 0 #0B1D33`). Primary buttons share the 2px Ink border and hard shadow; on hover or press they turn Exam Red (`#B23327`) and shift 2px toward their shadow while the shadow shrinks (`2px 2px 0 #0B1D33`) for a physical pressed-in feel.

## Shapes

Square corners (`0px`) everywhere—cards, buttons, chips, inputs, and badges. Round shapes (`9999px`) are used strictly for user avatars, progress rings, and small status dots. The Paper logo is a 32px square with a bold "P", 2px Ink border, rotated `-3deg`, paired with the "Paper" wordmark.

```yaml
rounded:
  none: 0px
  DEFAULT: 0px
  full: 9999px
```

## Motion & Micro-interaction

UI feedback runs at 150–300ms with ease-out; celebrations run at 600–1200ms with slight overshoot easing. No celebration animation or gamification clutter inside the exam screen. Always honour `prefers-reduced-motion`.

```yaml
motion:
  button-press:
    duration: 150ms
    delay: 0ms
    timingFunction: ease-out
  card-enter:
    duration: 240ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  reward-stamp:
    duration: 450ms
    delay: 0ms
    timingFunction: cubic-bezier(0.34, 1.56, 0.64, 1)
  banner-slide:
    duration: 240ms
    delay: 0ms
    timingFunction: ease-out
```

## Voice & Content Strategy

Clear, short, encouraging, and trustworthy. Never shame the student for missing a day; use streak freezes and calm encouragement ("Nice streak. 5 days strong.", "Nothing due today. You are all caught up."). Labels are uppercase mono; everything else uses sentence case. Colour never carries meaning alone—always pair status with an icon or text label. Estimated ranks and percentiles always carry the disclaimer: "Estimated, based on previous-year trends. Not an official prediction."

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Card** → `@components/card.html` — `card-elevated`, `card-action`, `card-interactive`, `card-interactive-2`
- **Chip** → `@components/chip.html` — `chip-action`, `chip-input`, `chip-with-icon`
- **Typography** → `@components/typography.html` — `typography-display`, `typography-body`, `typography-label`

## Do's and Don'ts

| Do | Don't |
|---|---|
| Square corners, 2px Ink borders, hard offset shadows (`4px 4px 0 #0B1D33`) | Rounded cards, soft blur shadows, or gradients |
| Strict palette only (Ink, Paper, Graphite, Pencil, Gridline, Exam Red, JEE Blue, Emerald, Amber for rewards/review dot) | Any unapproved accent colours or gradients |
| Space Grotesk, Source Serif 4 (min 16px body), IBM Plex Mono | Generic sans fonts or mono for long paragraphs |
| Pair every colour status with an icon or text label | Colour-only status indicators |
| Round shapes only for avatars, progress rings, and status dots | Rounded buttons, chips, or cards |
