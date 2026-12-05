import { EXAM_LABELS, RATING_LABELS } from "./feedback-validation.js";

const AVATAR_BG_CLASSES = ["bg-jeeblue", "bg-examred", "bg-emerald", "bg-ink"];

export function getInitials(rawName) {
  const cleaned = String(rawName || "Student").trim();
  if (!cleaned) return "ST";
  const parts = cleaned.replace(/[^a-zA-Z0-9\s]/g, " ").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "ST";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function getExamBadgeStyle(examKey) {
  switch (examKey) {
    case "jee_main":
    case "jee":
      return {
        label: EXAM_LABELS.jee_main,
        cls: "border-jeeblue text-jeeblue bg-blue-50",
        topBorder: "border-t-4 border-t-jeeblue",
      };
    case "jee_advanced":
      return {
        label: EXAM_LABELS.jee_advanced,
        cls: "border-jeeblue text-jeeblue bg-blue-50",
        topBorder: "border-t-4 border-t-jeeblue",
      };
    case "neet":
      return {
        label: EXAM_LABELS.neet,
        cls: "border-examred text-examred bg-red-50",
        topBorder: "border-t-4 border-t-examred",
      };
    case "mht_cet":
    case "mhtcet":
      return {
        label: EXAM_LABELS.mht_cet,
        cls: "border-emerald text-emerald bg-emerald-50",
        topBorder: "border-t-4 border-t-emerald",
      };
    default:
      return {
        label: EXAM_LABELS[examKey] || "Student",
        cls: "border-ink text-ink bg-paper",
        topBorder: "border-t-4 border-t-ink",
      };
  }
}

export function renderStarRow(rating, { sizeClass = "text-[16px]" } = {}) {
  const r = Math.max(1, Math.min(5, Math.round(Number(rating) || 5)));
  const wrap = document.createElement("div");
  wrap.className = "inline-flex items-center gap-0.5";
  wrap.setAttribute("aria-label", `${r} out of 5 stars`);

  for (let i = 1; i <= 5; i++) {
    const icon = document.createElement("span");
    icon.className = `material-symbols-outlined ${sizeClass} select-none ${
      i <= r ? "text-amber" : "text-graphite/25"
    }`;
    icon.textContent = "star";
    icon.style.fontVariationSettings = i <= r ? "'FILL' 1, 'wght' 600" : "'FILL' 0, 'wght' 400";
    icon.setAttribute("aria-hidden", "true");
    wrap.appendChild(icon);
  }
  return wrap;
}

export function buildRatingSummaryElement(summary = {}) {
  const count = Math.max(0, Number(summary.count) || 0);
  const average = Number(summary.average) || 0;
  const byRating = summary.byRating || {};

  const card = document.createElement("div");
  card.className =
    "bg-white border-2 border-ink p-lg sm:p-xl paper-card-shadow grid grid-cols-1 md:grid-cols-12 gap-lg items-center";

  const left = document.createElement("div");
  left.className = "md:col-span-5 flex flex-col gap-xs md:border-r md:border-gridline md:pr-lg";

  const avgRow = document.createElement("div");
  avgRow.className = "flex items-baseline gap-sm";

  const avgNum = document.createElement("span");
  avgNum.className = "font-mono text-display-md text-ink font-semibold leading-none";
  avgNum.textContent = average.toFixed(1);

  const outOf = document.createElement("span");
  outOf.className = "font-mono text-body-md text-pencil";
  outOf.textContent = "/ 5.0";

  avgRow.appendChild(avgNum);
  avgRow.appendChild(outOf);
  left.appendChild(avgRow);

  const starsWrap = document.createElement("div");
  starsWrap.className = "pt-1";
  starsWrap.appendChild(renderStarRow(Math.round(average), { sizeClass: "text-[20px]" }));
  left.appendChild(starsWrap);

  const subText = document.createElement("p");
  subText.className = "font-mono text-label-md text-graphite uppercase tracking-wider pt-1";
  subText.textContent = `Based on ${count} student ${count === 1 ? "review" : "reviews"}`;
  left.appendChild(subText);

  const right = document.createElement("div");
  right.className = "md:col-span-7 space-y-2";

  for (let star = 5; star >= 1; star--) {
    const starCount = Math.max(0, Number(byRating[star] ?? byRating[String(star)]) || 0);
    const pct = count > 0 ? Math.round((starCount / count) * 100) : 0;

    const row = document.createElement("div");
    row.className = "flex items-center gap-sm";

    const label = document.createElement("span");
    label.className = "font-mono text-label-md text-ink w-8 shrink-0 text-right";
    label.textContent = `${star}★`;

    const track = document.createElement("div");
    track.className = "flex-1 h-2.5 bg-paper border border-ink overflow-hidden";

    const fill = document.createElement("div");
    fill.className = "h-full bg-amber transition-all duration-300";
    fill.style.width = `${pct}%`;
    track.appendChild(fill);

    const countEl = document.createElement("span");
    countEl.className = "font-mono text-label-md text-pencil w-10 shrink-0 text-right";
    countEl.textContent = String(starCount);

    row.appendChild(label);
    row.appendChild(track);
    row.appendChild(countEl);
    right.appendChild(row);
  }

  card.appendChild(left);
  card.appendChild(right);
  return card;
}

export function buildTestimonialCardElement(testimonial = {}, { colorIndex = 0 } = {}) {
  const examStyle = getExamBadgeStyle(testimonial.exam || "all");
  const avatarBg = AVATAR_BG_CLASSES[Math.abs(colorIndex) % AVATAR_BG_CLASSES.length];

  const card = document.createElement("article");
  card.className = `testimonial-card bg-white border-2 border-ink ${examStyle.topBorder} p-lg paper-card-shadow flex flex-col justify-between gap-md min-w-[290px] max-w-[340px] md:min-w-0 md:max-w-none snap-start shrink-0`;

  const top = document.createElement("div");
  top.className = "space-y-sm";

  const metaRow = document.createElement("div");
  metaRow.className = "flex items-center justify-between gap-sm";
  metaRow.appendChild(renderStarRow(testimonial.rating || 5, { sizeClass: "text-[16px]" }));

  const examBadge = document.createElement("span");
  examBadge.className = `px-2 py-0.5 border font-mono text-[10px] font-semibold uppercase tracking-wider ${examStyle.cls}`;
  examBadge.textContent = examStyle.label;
  metaRow.appendChild(examBadge);
  top.appendChild(metaRow);

  const quoteWrap = document.createElement("div");
  quoteWrap.className = "space-y-1.5";

  const messageText = String(testimonial.message || "").trim();
  const isLong = messageText.length > 165;

  const quoteEl = document.createElement("blockquote");
  quoteEl.className = `font-body text-body-md text-ink leading-relaxed ${
    isLong ? "line-clamp-4" : ""
  }`;
  quoteEl.textContent = `"${messageText}"`;
  quoteWrap.appendChild(quoteEl);

  if (isLong) {
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className =
      "font-label text-label-md text-jeeblue hover:underline uppercase cursor-pointer";
    toggleBtn.textContent = "Read more";
    let expanded = false;
    toggleBtn.addEventListener("click", () => {
      expanded = !expanded;
      if (expanded) {
        quoteEl.classList.remove("line-clamp-4");
        toggleBtn.textContent = "Show less";
      } else {
        quoteEl.classList.add("line-clamp-4");
        toggleBtn.textContent = "Read more";
      }
    });
    quoteWrap.appendChild(toggleBtn);
  }

  top.appendChild(quoteWrap);

  const footer = document.createElement("div");
  footer.className = "pt-sm border-t border-gridline flex items-center gap-sm";

  const avatar = document.createElement("div");
  avatar.className = `w-9 h-9 border-2 border-ink ${avatarBg} text-white font-mono text-label-md font-semibold flex items-center justify-center shrink-0 select-none`;
  avatar.textContent = getInitials(testimonial.name);
  avatar.setAttribute("aria-hidden", "true");

  const info = document.createElement("div");
  info.className = "min-w-0 flex-1";

  const nameEl = document.createElement("p");
  nameEl.className = "font-display text-title-sm text-ink font-semibold truncate";
  nameEl.textContent = String(testimonial.name || "Student");

  const roleLine = document.createElement("p");
  roleLine.className = "font-label text-label-md text-pencil truncate";
  const roleParts = [String(testimonial.role || "Aspirant").trim()];
  if (testimonial.achievement && String(testimonial.achievement).trim()) {
    roleParts.push(String(testimonial.achievement).trim());
  }
  roleLine.textContent = roleParts.join(" · ");

  info.appendChild(nameEl);
  info.appendChild(roleLine);
  footer.appendChild(avatar);
  footer.appendChild(info);

  card.appendChild(top);
  card.appendChild(footer);
  return card;
}

export function getRatingTextLabel(rating) {
  return RATING_LABELS[Number(rating)] || "";
}

export function mountStudentVoices({
  sectionEl,
  summaryHostEl,
  cardsHostEl,
  payload,
  minRatingsForSummary = 5,
}) {
  if (!sectionEl) return false;
  const summary = payload?.summary || { count: 0, average: 0, byRating: {} };
  const testimonials = Array.isArray(payload?.testimonials) ? payload.testimonials : [];

  const showSummary = Number(summary.count) >= minRatingsForSummary;
  const showCards = testimonials.length > 0;

  if (!showSummary && !showCards) {
    sectionEl.classList.add("hidden");
    return false;
  }

  sectionEl.classList.remove("hidden");

  if (summaryHostEl) {
    summaryHostEl.replaceChildren();
    if (showSummary) {
      summaryHostEl.classList.remove("hidden");
      summaryHostEl.appendChild(buildRatingSummaryElement(summary));
    } else {
      summaryHostEl.classList.add("hidden");
    }
  }

  if (cardsHostEl) {
    cardsHostEl.replaceChildren();
    if (showCards) {
      cardsHostEl.classList.remove("hidden");
      const reduceMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;

      testimonials.slice(0, 12).forEach((item, idx) => {
        const card = buildTestimonialCardElement(item, { colorIndex: idx });
        if (!reduceMotion) {
          card.style.opacity = "0";
          card.style.transform = "translateY(10px)";
          card.style.transition = `opacity 280ms ease ${Math.min(idx * 60, 360)}ms, transform 280ms ease ${Math.min(idx * 60, 360)}ms`;
        }
        cardsHostEl.appendChild(card);
      });

      if (!reduceMotion && typeof IntersectionObserver !== "undefined") {
        const observer = new IntersectionObserver(
          (entries, obs) => {
            for (const entry of entries) {
              if (entry.isIntersecting) {
                entry.target.style.opacity = "1";
                entry.target.style.transform = "translateY(0)";
                obs.unobserve(entry.target);
              }
            }
          },
          { threshold: 0.1 }
        );
        cardsHostEl.querySelectorAll(".testimonial-card").forEach((el) => observer.observe(el));
      } else if (!reduceMotion) {
        cardsHostEl.querySelectorAll(".testimonial-card").forEach((el) => {
          el.style.opacity = "1";
          el.style.transform = "translateY(0)";
        });
      }
    } else {
      cardsHostEl.classList.add("hidden");
    }
  }

  return true;
}
