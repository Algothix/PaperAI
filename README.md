<div align="center">

<img src="/banner.svg" alt="Paper AI: AI-powered test generator for JEE, NEET and MHT-CET" width="100%" />

<br/>

**Free AI-powered mock tests and an online exam platform for JEE Main, JEE Advanced, NEET UG and MHT-CET.**

<br/>

[![Live Demo](https://img.shields.io/badge/LIVE%20DEMO-paper--ai.vercel.app-0B1D33?style=for-the-badge&labelColor=0B1D33)](https://paper-ai.vercel.app/)
[![Powered by Gemini](https://img.shields.io/badge/POWERED%20BY-Google%20Gemini-1E4C8A?style=for-the-badge)](https://ai.google.dev/)
[![Firebase](https://img.shields.io/badge/BACKEND-Firebase-B23327?style=for-the-badge)](https://firebase.google.com/)
[![Hosted on Vercel](https://img.shields.io/badge/HOSTED%20ON-Vercel-059669?style=for-the-badge)](https://vercel.com/)

`GENERATE.` &nbsp; `PRACTISE.` &nbsp; `EVALUATE.` &nbsp; `IMPROVE.`

</div>

---

## What is Paper AI?

Paper AI turns exam preparation into a simple loop. A student picks an exam, class, subjects, topics and difficulty. Paper AI asks **Google Gemini** to write an exam-style paper, serves it in a **timed online exam interface**, scores it instantly, and keeps the results so the student can see what to fix next.

It runs entirely in the browser (static pages plus Firebase), so there is nothing to install and it works well on a phone.

<table>
<tr>
<td width="25%" align="center"><b>Generate</b><br/><sub>AI builds a fresh paper for your chapters and difficulty</sub></td>
<td width="25%" align="center"><b>Practise</b><br/><sub>Timed, full-screen exam with a question palette</sub></td>
<td width="25%" align="center"><b>Evaluate</b><br/><sub>Instant scoring with solutions for every question</sub></td>
<td width="25%" align="center"><b>Improve</b><br/><sub>History, mastery and weak-topic insights</sub></td>
</tr>
</table>

## Supported exams

| Exam | Accent | Coverage |
| --- | --- | --- |
| ![JEE](https://img.shields.io/badge/JEE-Main%20%26%20Advanced-1E4C8A?style=flat-square) | JEE Blue | Physics, Chemistry, Mathematics, Class 11 and 12 |
| ![NEET](https://img.shields.io/badge/NEET-UG-B23327?style=flat-square) | Exam Red | Physics, Chemistry, Biology, Class 11 and 12 |
| ![MHT-CET](https://img.shields.io/badge/MHT--CET-PCM%20%2F%20PCB-059669?style=flat-square) | Emerald | Maharashtra CET papers, Class 11 and 12 |

## Features

- **AI question generation** with Google Gemini, tailored to exam pattern, class, subject, topic, difficulty and question count.
- **Online exam interface** with a countdown timer, question palette, mark for review and full-screen exam mode.
- **Rich rendering** for maths and science: LaTeX equations (MathJax), chemical structures (SMILES) and physics diagrams (SVG).
- **Automatic evaluation** with a score, per-question result and solution.
- **Dashboard and analytics**: tests taken, accuracy, subject mastery and topic-wise strengths and weaknesses.
- **Test history** to revisit past papers and results.
- **Print and PDF export** for offline practice.
- **Dark mode** for comfortable late-night study.
- **Admin portal** to monitor usage and test generation.
- **Fair-use limit** on test generation to keep the free service sustainable.

## How it works

```mermaid
flowchart LR
    A([Sign in with Google]) --> B[Choose exam, class,<br/>topics and difficulty]
    B --> C[Gemini generates<br/>the paper]
    C --> D[Take the timed<br/>online exam]
    D --> E[Instant scoring<br/>and solutions]
    E --> F[(History and<br/>topic analytics)]
    F -.->|practise what is weak| B

    classDef ink fill:#0B1D33,stroke:#0B1D33,color:#F7F4EC;
    classDef paper fill:#F7F4EC,stroke:#0B1D33,color:#0B1D33;
    classDef jee fill:#FFFFFF,stroke:#1E4C8A,color:#1E4C8A;
    classDef ok fill:#ECFDF5,stroke:#059669,color:#059669;
    class A ink;
    class B,D paper;
    class C jee;
    class E,F ok;
```

## Design system

Paper AI looks like a printed exam sheet on graph paper: square cards, thick ink borders, hard offset shadows and mono-spaced labels. The look is consistent on every page and has a dark mode.

**Colour palette**

| Token | Hex | Used for |
| --- | --- | --- |
| ![ink](https://img.shields.io/badge/ink-0B1D33-0B1D33?style=flat-square) | `#0B1D33` | Text, borders, primary buttons |
| ![paper](https://img.shields.io/badge/paper-F7F4EC-F7F4EC?style=flat-square&labelColor=F7F4EC&color=F7F4EC) | `#F7F4EC` | Page background |
| ![graphite](https://img.shields.io/badge/graphite-2B2B2B-2B2B2B?style=flat-square) | `#2B2B2B` | Secondary dark text |
| ![pencil](https://img.shields.io/badge/pencil-5B6472-5B6472?style=flat-square) | `#5B6472` | Muted text and labels |
| ![gridline](https://img.shields.io/badge/gridline-DCE6F0-DCE6F0?style=flat-square&labelColor=DCE6F0&color=DCE6F0) | `#DCE6F0` | Graph-paper lines, light borders |
| ![examred](https://img.shields.io/badge/examred-B23327-B23327?style=flat-square) | `#B23327` | NEET, wrong answers, warnings, hover |
| ![jeeblue](https://img.shields.io/badge/jeeblue-1E4C8A-1E4C8A?style=flat-square) | `#1E4C8A` | JEE accent |
| ![emerald](https://img.shields.io/badge/emerald-059669-059669?style=flat-square) | `#059669` | MHT-CET, correct answers, success |

**Typography**

| Role | Font |
| --- | --- |
| Headings, buttons | Space Grotesk |
| Body and question text | Source Serif 4 |
| Labels, numbers, timers | IBM Plex Mono |

**UI rules**

- Square corners, 2px ink borders, hard offset shadows (no soft blur).
- Graph-paper background with a 28px grid.
- Round shapes only for avatars and status dots.
- Colour never carries meaning alone: pair it with text or an icon.
- Full light and dark mode support.

## Tech stack

| Layer | Technology |
| --- | --- |
| Front end | HTML, Tailwind CSS (CDN), vanilla JavaScript |
| AI | Google Gemini API |
| Auth and data | Firebase Authentication (Google sign-in), Cloud Firestore |
| Maths and science rendering | MathJax, SMILES Drawer, inline SVG |
| Charts | Chart.js (admin) |
| Hosting | Vercel (Hobby plan — non-commercial use) |

## Project structure

```
paper-ai/
├── index.html               Landing page and student dashboard
├── jee-generator.html       JEE Main and Advanced test generator and exam
├── neet-generator.html      NEET UG test generator and exam
├── mht-cet-generator.html   MHT-CET test generator and exam
├── history.html             Past tests and results
├── admin.html               Admin portal
├── about.html               About the project
└── assets/
    └── banner.svg           README banner
```

## Getting started

**1. Clone the repository**

```bash
git clone https://github.com/YOUR-USERNAME/paper-ai.git
cd paper-ai
```

**2. Create a Firebase project**

1. Create a project in the [Firebase console](https://console.firebase.google.com/).
2. Enable **Authentication**, then the **Google** sign-in provider.
3. Create a **Cloud Firestore** database.
4. Copy your web app config into the Firebase config block in the HTML files.
5. Add your site domain (and `localhost`) to the authorised domains.

**3. Get a Gemini API key**

Create a key in [Google AI Studio](https://aistudio.google.com/) and add it where the generator pages define the key constant.

> [!WARNING]
> Never commit a real API key to a public repository. Keys placed in front-end code are visible to anyone who opens the page. For a public deployment, keep the key on a server and call Gemini through a small backend function.

**4. Set the admin email**

Add your Google account email to the admin list in `admin.html` to open the admin portal.

**5. Run locally**

```bash
npx serve .
```

Open the printed local address in your browser.

**6. Deploy to Vercel**

Import the repository into [Vercel](https://vercel.com/new) (Framework Preset: `Other`, Root Directory `.`, Output Directory `.`), set the environment variables listed in [SETUP.md](SETUP.md), and deploy. Check [RUNBOOK.md](RUNBOOK.md) for rollbacks and key rotation.

## Usage

1. Open the site and sign in with Google.
2. Pick an exam: **JEE**, **NEET** or **MHT-CET**.
3. Choose class, subjects, topics, difficulty and number of questions.
4. Click generate and take the test in the timed exam screen.
5. Submit to see your score, solutions and updated dashboard.
6. Use **History** to review past tests and focus on weak topics.

## Roadmap

- [ ] Answer verification: a second AI pass that checks each question before students see it
- [ ] Question bank built from verified generations
- [ ] Weak-topic tests chosen from your own analytics
- [ ] Per-question time analysis
- [ ] Mistake notebook with automatic tags (concept, calculation, silly mistake)
- [ ] Spaced-repetition revision of wrong questions
- [ ] Exam-accurate negative marking with estimated percentile and rank
- [ ] Gamified, mobile-first redesign: XP, streaks, badges and weekly leagues
- [ ] Open mistakes in Gemini Notebook
- [ ] Student feedback page and testimonials
- [ ] Teacher and institute mode, Hindi and Marathi support

## Contributing

Contributions are welcome.

1. Fork the repository and create a branch: `git checkout -b feature/your-feature`
2. Keep to the design system above (palette, fonts, square cards, hard shadows, light and dark mode).
3. Test on a phone-sized screen as well as desktop.
4. Open a pull request describing what changed and why.

## Disclaimer

Paper AI is an independent educational project. It is not affiliated with, endorsed by or sponsored by the National Testing Agency, CBSE, the Maharashtra State CET Cell or any other examination body. Questions are generated by AI and may contain errors, so always cross-check important concepts with your textbooks and teachers.

## License

Add your license here, for example MIT, and include a `LICENSE` file in the repository.

<div align="center">

<br/>

**Generate. Practise. Evaluate. Improve.**

Made for students preparing for JEE, NEET and MHT-CET.

</div>
