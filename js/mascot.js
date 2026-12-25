/**
 * Geometric Pencil Mascot SVG generator for Paper AI.
 * Follows Stitch's flat Ink/Paper/ExamRed/Gridline mascot design.
 */

const VALID_STATES = new Set(["waving", "writing", "thinking", "celebrating", "encouraging", "idle"]);
const STATE_ALIASES = {
  celebrate: "celebrating",
  happy: "encouraging",
};

/**
 * Return an SVG string for the Paper AI Pencil Mascot.
 * @param {"waving"|"writing"|"thinking"|"celebrating"|"celebrate"|"encouraging"|"happy"|"idle"} state
 * @param {{ width?: number, height?: number, size?: number, label?: string, className?: string }} opts
 */
export function getMascotSvg(state = "waving", opts = {}) {
  const normalized = STATE_ALIASES[state] || state;
  const safeState = VALID_STATES.has(normalized) ? normalized : "waving";
  const width =
    opts.width ||
    opts.size ||
    (safeState === "writing" || safeState === "thinking" ? 200 : safeState === "celebrating" ? 96 : 68);
  const height =
    opts.height ||
    opts.size ||
    (safeState === "writing" || safeState === "thinking" ? 148 : safeState === "celebrating" ? 96 : 84);
  const aria = opts.label
    ? `role="img" aria-label="${String(opts.label).replace(/"/g, "&quot;")}"`
    : `aria-hidden="true"`;
  const cls = opts.className ? ` class="${opts.className}"` : "";

  if (safeState === "writing" || safeState === "thinking") {
    return `
      <svg width="${width}" height="${height}" viewBox="0 0 200 148" fill="none" xmlns="http://www.w3.org/2000/svg"${cls} ${aria}>
        <rect x="24" y="18" width="124" height="114" fill="#F7F4EC" stroke="#0B1D33" stroke-width="2.5"></rect>
        <line x1="40" y1="38" x2="112" y2="38" stroke="#0B1D33" stroke-width="2.5"></line>
        <line x1="40" y1="54" x2="128" y2="54" stroke="#5B6472" stroke-width="2"></line>
        <line x1="40" y1="70" x2="120" y2="70" stroke="#5B6472" stroke-width="2"></line>
        <line x1="40" y1="86" x2="104" y2="86" stroke="#059669" stroke-width="2.5"></line>
        <line x1="40" y1="102" x2="90" y2="102" stroke="#DCE6F0" stroke-width="2"></line>
        <rect x="40" y="112" width="12" height="12" fill="#ECFDF5" stroke="#059669" stroke-width="2"></rect>
        <path d="M43 118 L46 121 L50 115" stroke="#059669" stroke-width="2" fill="none"></path>
        <g transform="translate(128, 34) rotate(18)">
          <rect x="0" y="20" width="28" height="44" fill="#FFFFFF" stroke="#0B1D33" stroke-width="2.5"></rect>
          <rect x="0" y="56" width="28" height="8" fill="#DCE6F0" stroke="#0B1D33" stroke-width="2.5"></rect>
          <polygon points="0,20 14,2 28,20" fill="#B23327" stroke="#0B1D33" stroke-width="2.5"></polygon>
          <polygon points="10,7 14,2 18,7" fill="#0B1D33"></polygon>
          <rect x="6" y="32" width="4" height="4" fill="#0B1D33" class="mascot-eye"></rect>
          <rect x="18" y="32" width="4" height="4" fill="#0B1D33" class="mascot-eye"></rect>
          <path d="M9 42 Q14 46 19 42" stroke="#0B1D33" stroke-width="2" fill="none"></path>
        </g>
      </svg>`.trim();
  }

  if (safeState === "celebrating") {
    return `
      <svg width="${width}" height="${height}" viewBox="0 0 96 96" fill="none" xmlns="http://www.w3.org/2000/svg"${cls} ${aria}>
        <path d="M18 24L12 18M78 24L84 18M48 12V5" stroke="#B23327" stroke-width="2.5" stroke-linecap="square"></path>
        <path d="M30 50L16 36" stroke="#0B1D33" stroke-width="3" stroke-linecap="square"></path>
        <path d="M66 50L80 36" stroke="#0B1D33" stroke-width="3" stroke-linecap="square"></path>
        <rect x="36" y="18" width="24" height="10" fill="#B23327" stroke="#0B1D33" stroke-width="2.5"></rect>
        <rect x="36" y="28" width="24" height="6" fill="#DCE6F0" stroke="#0B1D33" stroke-width="2.5"></rect>
        <rect x="36" y="34" width="24" height="36" fill="#F7F4EC" stroke="#0B1D33" stroke-width="2.5"></rect>
        <path d="M41 47C42.5 45 44.5 45 46 47" stroke="#0B1D33" stroke-width="2.5" stroke-linecap="round"></path>
        <path d="M50 47C51.5 45 53.5 45 55 47" stroke="#0B1D33" stroke-width="2.5" stroke-linecap="round"></path>
        <path d="M44 54C46.5 57.5 49.5 57.5 52 54" stroke="#0B1D33" stroke-width="2.5" stroke-linecap="round"></path>
        <polygon points="36,70 60,70 48,86" fill="#FFFFFF" stroke="#0B1D33" stroke-width="2.5" stroke-linejoin="miter"></polygon>
        <polygon points="43,79 53,79 48,86" fill="#B23327" stroke="#0B1D33" stroke-width="2"></polygon>
      </svg>`.trim();
  }

  if (safeState === "encouraging" || safeState === "idle") {
    const mouthPath =
      safeState === "encouraging"
        ? `<path d="M27 46 Q34 50 41 46" stroke="#0B1D33" stroke-width="2.5" fill="none" stroke-linecap="square"></path>`
        : `<line x1="28" y1="47" x2="40" y2="47" stroke="#0B1D33" stroke-width="2.5" stroke-linecap="square"></line>`;
    return `
      <svg width="${width}" height="${height}" viewBox="0 0 68 84" fill="none" xmlns="http://www.w3.org/2000/svg"${cls} ${aria}>
        <rect x="18" y="22" width="32" height="44" fill="#FFFFFF" stroke="#0B1D33" stroke-width="2.5"></rect>
        <rect x="18" y="58" width="32" height="8" fill="#DCE6F0" stroke="#0B1D33" stroke-width="2.5"></rect>
        <polygon points="18,22 34,4 50,22" fill="#B23327" stroke="#0B1D33" stroke-width="2.5" stroke-linejoin="miter"></polygon>
        <polygon points="30,9 34,4 38,9" fill="#0B1D33"></polygon>
        <rect x="25" y="34" width="4" height="5" fill="#0B1D33" class="mascot-eye"></rect>
        <rect x="39" y="34" width="4" height="5" fill="#0B1D33" class="mascot-eye"></rect>
        ${mouthPath}
        <line x1="26" y1="66" x2="26" y2="76" stroke="#0B1D33" stroke-width="2.5"></line>
        <line x1="42" y1="66" x2="42" y2="76" stroke="#0B1D33" stroke-width="2.5"></line>
      </svg>`.trim();
  }

  // Default: "waving"
  return `
    <svg width="${width}" height="${height}" viewBox="0 0 68 84" fill="none" xmlns="http://www.w3.org/2000/svg"${cls} ${aria}>
      <path d="M14 44 L4 32" stroke="#0B1D33" stroke-width="2.5" stroke-linecap="square"></path>
      <rect x="1" y="28" width="6" height="6" fill="#F7F4EC" stroke="#0B1D33" stroke-width="2"></rect>
      <rect x="18" y="22" width="32" height="44" fill="#FFFFFF" stroke="#0B1D33" stroke-width="2.5"></rect>
      <rect x="18" y="58" width="32" height="8" fill="#DCE6F0" stroke="#0B1D33" stroke-width="2.5"></rect>
      <polygon points="18,22 34,4 50,22" fill="#B23327" stroke="#0B1D33" stroke-width="2.5" stroke-linejoin="miter"></polygon>
      <polygon points="30,9 34,4 38,9" fill="#0B1D33"></polygon>
      <rect x="25" y="34" width="4" height="5" fill="#0B1D33" class="mascot-eye"></rect>
      <rect x="39" y="34" width="4" height="5" fill="#0B1D33" class="mascot-eye"></rect>
      <path d="M27 45 Q34 51 41 45" stroke="#0B1D33" stroke-width="2.5" fill="none" stroke-linecap="square"></path>
      <line x1="26" y1="66" x2="26" y2="76" stroke="#0B1D33" stroke-width="2.5"></line>
      <line x1="42" y1="66" x2="42" y2="76" stroke="#0B1D33" stroke-width="2.5"></line>
    </svg>`.trim();
}

/**
 * Render the Paper AI mascot either into a DOM container (`renderMascot(el, state, opts)`)
 * or return the SVG string directly (`renderMascot(state, opts)`).
 */
export function renderMascot(targetOrState, stateOrOpts = "waving", opts = {}) {
  if (typeof targetOrState === "string") {
    const resolvedOpts = stateOrOpts && typeof stateOrOpts === "object" ? stateOrOpts : opts;
    return getMascotSvg(targetOrState, resolvedOpts);
  }
  if (!targetOrState) return "";
  const state = typeof stateOrOpts === "string" ? stateOrOpts : "waving";
  const svg = getMascotSvg(state, opts);
  targetOrState.innerHTML = svg;
  return svg;
}
