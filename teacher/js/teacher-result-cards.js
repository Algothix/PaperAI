/**
 * Browser Canvas 2D PNG Result Card Generator (always rendered in Light Paper AI Stitch style).
 * Generates (a) Individual Student Result Card and (b) Class Summary / Top Performers Card.
 */

const PAPER_BG = "#FAF7F2";
const WHITE = "#FFFFFF";
const INK = "#0B1D33";
const GRAPHITE = "#475569";
const GRIDLINE = "#E2DDD3";
const EMERALD = "#047857";
const JEEBLUE = "#1D4ED8";

export function formatStudentCardModel({
  testTitle = "Paper AI Assessment",
  dateLabel = "",
  student = {},
  includeRank = true,
  includeName = true,
} = {}) {
  const displayName = includeName ? String(student?.name || "Student").slice(0, 60) : "Candidate";
  const rankBadge = includeRank && student?.rank ? `Rank #${student.rank} (${student.percentile || 0}%ile)` : "";
  const subjects = Object.entries(student?.subjectMarks || {}).map(([name, s]) => ({
    name,
    marks: `${s.marks ?? 0} / ${s.maxMarks ?? 0}`,
    detail: `${s.correct ?? 0} Right · ${s.wrong ?? 0} Wrong`,
  }));

  return {
    headerTag: "PAPER AI · STUDENT SCORECARD",
    title: String(testTitle || "Paper AI Assessment").slice(0, 80),
    dateLabel: String(dateLabel || ""),
    displayName,
    rankBadge,
    scoreText: `${student?.score ?? 0} / ${student?.maxMarks ?? 0}`,
    accuracyText: `${student?.accuracy ?? 0}% Accuracy`,
    breakdownText: `${student?.correct ?? 0} Right · ${student?.wrong ?? 0} Wrong · ${student?.unattempted ?? 0} Skip`,
    subjects,
  };
}

export function formatClassCardModel({
  testTitle = "Paper AI Assessment",
  dateLabel = "",
  overview = {},
  topPerformers = [],
  includeRank = true,
  includeName = true,
} = {}) {
  return {
    headerTag: "PAPER AI · CLASS PERFORMANCE SUMMARY",
    title: String(testTitle || "Paper AI Assessment").slice(0, 80),
    dateLabel: String(dateLabel || ""),
    kpis: [
      { label: "ATTEMPTS", value: String(overview?.attempts ?? 0) },
      { label: "AVG SCORE", value: overview?.averageScore !== null && overview?.averageScore !== undefined ? `${overview.averageScore}` : "—" },
      { label: "HIGHEST", value: overview?.highestScore !== null && overview?.highestScore !== undefined ? `${overview.highestScore}` : "—" },
      { label: "MAX MARKS", value: String(overview?.maxMarks ?? 0) },
    ],
    rows: (Array.isArray(topPerformers) ? topPerformers : []).slice(0, 5).map((st, i) => ({
      rankLabel: includeRank ? `#${st.rank || i + 1}` : `#${i + 1}`,
      name: includeName ? String(st.name || "Student").slice(0, 36) : `Top Performer ${i + 1}`,
      scoreLabel: `${st.score ?? 0} / ${st.maxMarks ?? overview?.maxMarks ?? 0}`,
      accLabel: `${st.accuracy ?? 0}%`,
    })),
  };
}

function drawPaperFrame(ctx, W, H, headerTag, title, dateLabel) {
  // Paper background
  ctx.fillStyle = PAPER_BG;
  ctx.fillRect(0, 0, W, H);

  // Graph-paper grid
  ctx.strokeStyle = GRIDLINE;
  ctx.lineWidth = 1;
  for (let x = 0; x <= W; x += 28) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, H);
    ctx.stroke();
  }
  for (let y = 0; y <= H; y += 28) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
    ctx.stroke();
  }

  // Hard shadow + Card
  const pad = 36;
  const cardW = W - pad * 2 - 8;
  const cardH = H - pad * 2 - 8;
  ctx.fillStyle = INK;
  ctx.fillRect(pad + 8, pad + 8, cardW, cardH);

  ctx.fillStyle = WHITE;
  ctx.fillRect(pad, pad, cardW, cardH);
  ctx.strokeStyle = INK;
  ctx.lineWidth = 3;
  ctx.strokeRect(pad, pad, cardW, cardH);

  // Small Paper AI stamp logo
  ctx.fillStyle = WHITE;
  ctx.fillRect(pad + 28, pad + 26, 36, 36);
  ctx.strokeStyle = INK;
  ctx.lineWidth = 2.5;
  ctx.strokeRect(pad + 28, pad + 26, 36, 36);
  ctx.fillStyle = INK;
  ctx.font = 'bold 22px "Space Grotesk", sans-serif';
  ctx.fillText("P", pad + 39, pad + 52);

  ctx.fillStyle = JEEBLUE;
  ctx.font = 'bold 13px "IBM Plex Mono", monospace';
  ctx.fillText(headerTag, pad + 78, pad + 44);

  ctx.fillStyle = GRAPHITE;
  ctx.font = '12px "IBM Plex Mono", monospace';
  ctx.fillText(dateLabel, pad + 78, pad + 62);

  // Test title
  ctx.fillStyle = INK;
  ctx.font = 'bold 26px "Space Grotesk", sans-serif';
  ctx.fillText(title, pad + 28, pad + 108, cardW - 56);

  // Divider
  ctx.strokeStyle = GRIDLINE;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(pad + 28, pad + 126);
  ctx.lineTo(pad + cardW - 28, pad + 126);
  ctx.stroke();

  // Footer mark
  ctx.fillStyle = GRAPHITE;
  ctx.font = '11px "IBM Plex Mono", monospace';
  ctx.fillText("Verified Result Summary · Paper AI", pad + 28, pad + cardH - 22);

  return { pad, cardW, cardH };
}

export async function renderStudentResultCardPng(opts = {}) {
  await document.fonts?.ready?.catch(() => {});
  const model = formatStudentCardModel(opts);
  const W = 900;
  const H = Math.max(540, 380 + model.subjects.length * 56);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  const { pad, cardW } = drawPaperFrame(ctx, W, H, model.headerTag, model.title, model.dateLabel);

  // Student name & Rank pill
  ctx.fillStyle = INK;
  ctx.font = 'bold 28px "Space Grotesk", sans-serif';
  ctx.fillText(model.displayName, pad + 28, pad + 174, cardW - 320);

  if (model.rankBadge) {
    ctx.fillStyle = INK;
    ctx.fillRect(pad + cardW - 270, pad + 146, 242, 36);
    ctx.fillStyle = WHITE;
    ctx.font = 'bold 13px "IBM Plex Mono", monospace';
    ctx.fillText(model.rankBadge, pad + cardW - 256, pad + 169);
  }

  // Score Strip
  ctx.fillStyle = PAPER_BG;
  ctx.fillRect(pad + 28, pad + 198, cardW - 56, 86);
  ctx.strokeStyle = INK;
  ctx.lineWidth = 2;
  ctx.strokeRect(pad + 28, pad + 198, cardW - 56, 86);

  ctx.fillStyle = INK;
  ctx.font = 'bold 34px "Space Grotesk", sans-serif';
  ctx.fillText(model.scoreText, pad + 48, pad + 246);

  ctx.fillStyle = EMERALD;
  ctx.font = 'bold 15px "IBM Plex Mono", monospace';
  ctx.fillText(model.accuracyText, pad + 320, pad + 234);

  ctx.fillStyle = GRAPHITE;
  ctx.font = '14px "IBM Plex Mono", monospace';
  ctx.fillText(model.breakdownText, pad + 320, pad + 262);

  // Subject rows
  let curY = pad + 320;
  for (const s of model.subjects) {
    ctx.fillStyle = WHITE;
    ctx.fillRect(pad + 28, curY, cardW - 56, 44);
    ctx.strokeStyle = GRIDLINE;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(pad + 28, curY, cardW - 56, 44);

    ctx.fillStyle = INK;
    ctx.font = 'bold 15px "Space Grotesk", sans-serif';
    ctx.fillText(s.name, pad + 44, curY + 27);

    ctx.fillStyle = JEEBLUE;
    ctx.font = 'bold 15px "IBM Plex Mono", monospace';
    ctx.fillText(s.marks, pad + 300, curY + 27);

    ctx.fillStyle = GRAPHITE;
    ctx.font = '13px "IBM Plex Mono", monospace';
    ctx.fillText(s.detail, pad + 520, curY + 27);

    curY += 54;
  }

  return canvas.toDataURL("image/png");
}

export async function renderClassSummaryCardPng(opts = {}) {
  await document.fonts?.ready?.catch(() => {});
  const model = formatClassCardModel(opts);
  const W = 900;
  const H = 620;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  const { pad, cardW } = drawPaperFrame(ctx, W, H, model.headerTag, model.title, model.dateLabel);

  // 4 KPI tiles
  const tileW = (cardW - 56 - 36) / 4;
  model.kpis.forEach((k, idx) => {
    const x = pad + 28 + idx * (tileW + 12);
    const y = pad + 148;
    ctx.fillStyle = PAPER_BG;
    ctx.fillRect(x, y, tileW, 78);
    ctx.strokeStyle = INK;
    ctx.lineWidth = 2;
    ctx.strokeRect(x, y, tileW, 78);

    ctx.fillStyle = GRAPHITE;
    ctx.font = 'bold 11px "IBM Plex Mono", monospace';
    ctx.fillText(k.label, x + 14, y + 26);

    ctx.fillStyle = INK;
    ctx.font = 'bold 26px "Space Grotesk", sans-serif';
    ctx.fillText(k.value, x + 14, y + 60);
  });

  // Top performers list
  ctx.fillStyle = INK;
  ctx.font = 'bold 16px "Space Grotesk", sans-serif';
  ctx.fillText("TOP PERFORMERS", pad + 28, pad + 262);

  let y = pad + 280;
  if (model.rows.length === 0) {
    ctx.fillStyle = GRAPHITE;
    ctx.font = '14px "IBM Plex Mono", monospace';
    ctx.fillText("No submissions recorded yet.", pad + 28, y + 24);
  } else {
    for (const r of model.rows) {
      ctx.fillStyle = PAPER_BG;
      ctx.fillRect(pad + 28, y, cardW - 56, 42);
      ctx.strokeStyle = GRIDLINE;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(pad + 28, y, cardW - 56, 42);

      ctx.fillStyle = JEEBLUE;
      ctx.font = 'bold 14px "IBM Plex Mono", monospace';
      ctx.fillText(r.rankLabel, pad + 44, y + 26);

      ctx.fillStyle = INK;
      ctx.font = 'bold 15px "Space Grotesk", sans-serif';
      ctx.fillText(r.name, pad + 120, y + 26);

      ctx.fillStyle = INK;
      ctx.font = 'bold 15px "IBM Plex Mono", monospace';
      ctx.fillText(r.scoreLabel, pad + 520, y + 26);

      ctx.fillStyle = EMERALD;
      ctx.font = 'bold 13px "IBM Plex Mono", monospace';
      ctx.fillText(r.accLabel, pad + 700, y + 26);

      y += 50;
    }
  }

  return canvas.toDataURL("image/png");
}

function pngDataUrlToBlob(dataUrl) {
  const b64 = String(dataUrl || "").split(",")[1] || "";
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: "image/png" });
}

export async function shareOrDownloadResultPng(dataUrl, { title = "Paper AI Result", text = "", filename = "paper-ai-result.png", mode = "download" } = {}) {
  if (mode === "share" && navigator.share && navigator.canShare) {
    try {
      const blob = pngDataUrlToBlob(dataUrl);
      const file = new File([blob], filename, { type: "image/png" });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ title, text, files: [file] });
        return true;
      }
    } catch {
      // fallback to download cleanly
    }
  }

  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = filename;
  a.click();
  return false;
}
