/**
 * Tactile Stitch micro-interactions: count-up, SVG ring fill, bar fill, stamp slam & star burst.
 * Automatically degrades cleanly when prefers-reduced-motion is enabled.
 */

export function prefersReducedMotion() {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function animateCountUp(
  el,
  target,
  { durationMs = 700, prefix = "", suffix = "", formatter = null } = {}
) {
  if (!el) return;
  const endVal = Number(target) || 0;
  const format = (v) =>
    typeof formatter === "function"
      ? formatter(v)
      : `${prefix}${Math.round(v).toLocaleString()}${suffix}`;

  if (prefersReducedMotion() || typeof requestAnimationFrame === "undefined" || endVal === 0) {
    el.textContent = format(endVal);
    return;
  }

  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / durationMs);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = format(eased * endVal);
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

export function animateRingFill(circleEl, pct, { circumference = 125.66 } = {}) {
  if (!circleEl) return;
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const targetOffset = circumference * (1 - clamped / 100);
  if (prefersReducedMotion()) {
    circleEl.style.strokeDasharray = String(circumference);
    circleEl.style.strokeDashoffset = targetOffset.toFixed(2);
    return;
  }
  circleEl.style.strokeDasharray = String(circumference);
  circleEl.style.strokeDashoffset = String(circumference);
  requestAnimationFrame(() => {
    circleEl.style.transition = "stroke-dashoffset 650ms cubic-bezier(0.2, 0, 0, 1)";
    circleEl.style.strokeDashoffset = targetOffset.toFixed(2);
  });
}

export function triggerStampSlam(el) {
  if (!el || prefersReducedMotion()) return;
  el.classList.remove("motion-stamp-slam");
  void el.offsetWidth;
  el.classList.add("motion-stamp-slam");
}
