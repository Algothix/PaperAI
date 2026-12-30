// Shared UI utilities (theme, avatars, formatting, math/SMILES/SVG rendering, toasts).

export function getInitialsAvatar(name) {
  const initial = (name || "U").charAt(0).toUpperCase();
  return `data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" fill="%230B1D33"/><text x="50%" y="55%" dominant-baseline="central" text-anchor="middle" font-family="sans-serif" font-weight="bold" font-size="28" fill="%23F7F4EC">${initial}</text></svg>`;
}

export function setupAvatar(imgElement, photoURL, displayName) {
  if (!imgElement) return;
  const fallbackURL = getInitialsAvatar(displayName);
  imgElement.setAttribute("referrerpolicy", "no-referrer");
  imgElement.onerror = () => {
    imgElement.onerror = null;
    imgElement.src = fallbackURL;
  };
  imgElement.src = photoURL || fallbackURL;
}

export function initTheme(toggleBtn) {
  const el = typeof toggleBtn === "string" ? document.getElementById(toggleBtn) : toggleBtn;
  const apply = (isDark) => {
    document.body.classList.toggle("dark", isDark);
    document.documentElement.classList.toggle("dark", isDark);
    if (el) el.textContent = isDark ? "☀️ LIGHT" : "🌙 DARK";
  };
  apply(localStorage.getItem("paper_theme") === "dark");

  if (el && typeof el.addEventListener === "function" && !el.dataset?.themeBound) {
    if (el.dataset) el.dataset.themeBound = "1";
    el.addEventListener("click", () => {
      const nextDark = !document.body.classList.contains("dark");
      localStorage.setItem("paper_theme", nextDark ? "dark" : "light");
      apply(nextDark);
    });
  }
}

export function startClock(clockEl) {
  const el = typeof clockEl === "string" ? document.getElementById(clockEl) : clockEl;
  if (!el) return null;
  const tick = () => {
    el.textContent = new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  };
  tick();
  return setInterval(tick, 1000);
}

export function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return "—";
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return m === 0 ? `${s}s` : `${m}m ${s}s`;
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function showToast(message, type = "info", durationMs = 4000) {
  if (typeof document === "undefined") return;
  const existing = document.getElementById("paper-toast");
  if (existing) existing.remove();

  const borderColor =
    type === "error"
      ? "border-examred"
      : type === "success"
      ? "border-emerald-600"
      : "border-ink";

  const toast = document.createElement("div");
  toast.id = "paper-toast";
  const isError = type === "error";
  toast.setAttribute("role", isError ? "alert" : "status");
  toast.setAttribute("aria-live", isError ? "assertive" : "polite");
  toast.className = `fixed bottom-20 left-1/2 -translate-x-1/2 z-50 bg-white border-2 ${borderColor} px-4 py-3 font-mono text-xs text-ink shadow-[4px_4px_0_#0B1D33] max-w-sm w-[calc(100%-2rem)] text-center`;
  toast.textContent = message;
  document.body.appendChild(toast);

  setTimeout(() => {
    if (toast.parentNode) toast.remove();
  }, durationMs);
}

const ALLOWED_SVG_TAGS = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "text", "tspan", "defs", "marker", "pattern", "clippath", "lineargradient", "radialgradient",
  "stop", "title", "desc",
]);

const FORBIDDEN_SVG_BLOCKS = new Set([
  "script", "foreignobject", "iframe", "object", "embed", "applet", "style", "animate", "set", "use",
]);

const SAFE_SVG_ATTRS = new Set([
  "viewbox", "xmlns", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
  "cx", "cy", "r", "rx", "ry", "d", "points", "fill", "fill-opacity", "fill-rule",
  "stroke", "stroke-width", "stroke-dasharray", "stroke-linecap", "stroke-linejoin", "stroke-opacity",
  "opacity", "transform", "text-anchor", "dominant-baseline", "font-size", "font-family", "font-weight",
  "dx", "dy", "id", "class", "marker-end", "marker-start", "markerwidth", "markerheight",
  "refx", "refy", "orient", "offset", "stop-color", "stop-opacity", "preserveaspectratio",
  "gradientunits", "patternunits", "aria-hidden",
]);

function findTagCloseIndex(str, ltIdx) {
  let quote = "";
  for (let i = ltIdx + 1; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function sanitizeSvgAttrString(rawAttrs) {
  const s = String(rawAttrs || "");
  let i = 0;
  const kept = [];
  let selfClosing = false;

  while (i < s.length) {
    while (i < s.length && (s[i] <= " " || s[i] === "/")) {
      if (s[i] === "/" && s.slice(i).trim() === "/") selfClosing = true;
      i++;
    }
    if (i >= s.length) break;

    const nameStart = i;
    while (i < s.length && s[i] > " " && s[i] !== "=" && s[i] !== "/" && s[i] !== ">") {
      i++;
    }
    const rawName = s.slice(nameStart, i);
    const nameLower = rawName.toLowerCase();

    while (i < s.length && s[i] <= " ") i++;

    let val = "";
    let hasValue = false;
    if (i < s.length && s[i] === "=") {
      hasValue = true;
      i++;
      while (i < s.length && s[i] <= " ") i++;
      if (i < s.length && (s[i] === '"' || s[i] === "'")) {
        const q = s[i++];
        const valStart = i;
        while (i < s.length && s[i] !== q) i++;
        val = s.slice(valStart, i);
        if (i < s.length && s[i] === q) i++;
      } else {
        const valStart = i;
        while (i < s.length && s[i] > " " && s[i] !== ">") i++;
        val = s.slice(valStart, i);
      }
    }

    if (!rawName || nameLower.startsWith("on") || !SAFE_SVG_ATTRS.has(nameLower)) {
      continue;
    }
    if (hasValue) {
      const compactVal = val.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
      if (
        compactVal.includes("javascript:") ||
        compactVal.includes("vbscript:") ||
        compactVal.includes("data:") ||
        compactVal.includes("expression(")
      ) {
        continue;
      }
      kept.push(`${rawName}="${escapeHtml(val)}"`);
    }
  }

  return {
    attrStr: kept.length > 0 ? " " + kept.join(" ") : "",
    selfClosing: selfClosing || /\/\s*$/.test(s),
  };
}

/**
 * Strip executable elements/attributes from AI-generated inline SVGs using DOMPurify (when loaded)
 * plus a quote-aware, slash-safe linear attribute-allowlisted tokenizer.
 */
export function sanitizeSvgMarkup(rawSvg) {
  if (!rawSvg || typeof rawSvg !== "string") return "";
  let s = rawSvg.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
  if (s.length > 64000) s = s.slice(0, 64000);

  if (typeof globalThis !== "undefined" && typeof globalThis.DOMPurify?.sanitize === "function") {
    s = globalThis.DOMPurify.sanitize(s, {
      USE_PROFILES: { svg: true, svgFilters: false },
      FORBID_TAGS: ["script", "foreignObject", "iframe", "object", "embed", "applet", "style", "animate", "set", "use"],
      FORBID_ATTR: ["style"],
    });
  }

  const out = [];
  let i = 0;
  let skipUntilTag = "";

  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt === -1) {
      if (!skipUntilTag) out.push(escapeHtml(s.slice(i)));
      break;
    }
    if (lt > i && !skipUntilTag) {
      out.push(escapeHtml(s.slice(i, lt)));
    }
    const gt = findTagCloseIndex(s, lt);
    if (gt === -1) break;

    const inner = s.slice(lt + 1, gt);
    const m = inner.match(/^\s*(\/?)\s*([a-zA-Z0-9:-]+)([\s\S]*)$/);
    i = gt + 1;
    if (!m) continue;

    const isClose = Boolean(m[1]);
    const rawTag = m[2];
    const tagLower = rawTag.toLowerCase();
    const rawAttrs = m[3] || "";

    if (skipUntilTag) {
      if (isClose && tagLower === skipUntilTag) {
        skipUntilTag = "";
      }
      continue;
    }

    if (FORBIDDEN_SVG_BLOCKS.has(tagLower)) {
      if (!isClose && !/\/\s*$/.test(rawAttrs)) {
        skipUntilTag = tagLower;
      }
      continue;
    }

    if (!ALLOWED_SVG_TAGS.has(tagLower)) {
      continue;
    }

    if (isClose) {
      out.push(`</${rawTag}>`);
      continue;
    }

    const { attrStr, selfClosing } = sanitizeSvgAttrString(rawAttrs);
    out.push(`<${rawTag}${attrStr}${selfClosing ? " /" : ""}>`);
  }

  let res = out.join("");
  if (!/<svg[\s>]/i.test(res) || !/<\/svg>/i.test(res)) return "";
  if (!/viewBox=/i.test(res)) res = res.replace(/<svg/i, '<svg viewBox="0 0 400 160"');
  if (!/xmlns=/i.test(res)) res = res.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  return res;
}

export function replaceSvgTagBlocksLinear(input, replacer) {
  const s = String(input || "");
  const sLower = s.toLowerCase();
  const out = [];
  let cursor = 0;
  while (cursor < s.length) {
    const idx = sLower.indexOf("[svg:", cursor);
    if (idx === -1) {
      out.push(s.slice(cursor));
      break;
    }
    if (idx > cursor) out.push(s.slice(cursor, idx));
    const svgOpen = sLower.indexOf("<svg", idx + 5);
    const svgClose = svgOpen >= 0 ? sLower.indexOf("</svg>", svgOpen + 4) : -1;
    const bracketClose = svgClose >= 0 ? sLower.indexOf("]", svgClose + 6) : -1;
    if (svgOpen === -1 || svgClose === -1 || bracketClose === -1) {
      out.push(s.slice(idx));
      break;
    }
    const svgRaw = s.slice(svgOpen, svgClose + 6);
    out.push(replacer(s.slice(idx, bracketClose + 1), svgRaw));
    cursor = bracketClose + 1;
  }
  return out.join("");
}

export function sanitizeSmiles(smiles) {
  if (!smiles) return "";
  let s = String(smiles).trim();
  if (/^\[SMILES:/i.test(s)) {
    s = s.replace(/^\[SMILES:\s*/i, "").replace(/\]$/, "");
  }
  return s
    .replace(/["'`]/g, "")
    .replace(/[−–—]/g, "-")
    .replace(/═/g, "=")
    .replace(/≡/g, "#")
    .replace(/\s+/g, "")
    .trim();
}

/**
 * Repair common condensed-formula mistakes LLMs emit inside [SMILES: ...] tags
 * (e.g. CH#CCH(C=C)CC -> C#CC(C=C)CC, CH3-COOH -> C-C(=O)O, C6H5-OH -> c1ccccc1-O),
 * while preserving valid bracketed SMILES tokens ([NH4+], [O-], [C@H], etc.) untouched.
 */
export function repairCondensedSmiles(smiles) {
  const cleaned = sanitizeSmiles(smiles);
  if (!cleaned) return "";

  const segments = cleaned.split(/(\[[^\]]*\])/g);
  const fixedSegments = segments.map((seg, idx) => {
    // Odd indices are inside square brackets [...] — preserve exact valid SMILES atom specs
    if (idx % 2 === 1) return seg;

    let out = seg;
    // Condensed phenyl / benzene formulas
    out = out.replace(/C6H6/g, "c1ccccc1");
    out = out.replace(/C6H5/g, "c1ccccc1");
    // Common condensed functional groups outside brackets
    out = out.replace(/HOOC(?=$|[A-Za-z0-9()=\-#])/g, "OC(=O)");
    out = out.replace(/COOH(?=$|[)\]=#-])/g, "C(=O)O");
    out = out.replace(/NO2(?=$|[)\]=#-A-Za-z0-9])/g, "[N+](=O)[O-]");
    out = out.replace(/SO3H(?=$|[)\]=#-])/g, "S(=O)(=O)O");
    // Terminal/branch aldehyde condensed -CHO (avoid rewriting O=CH-C in the middle of chains)
    out = out.replace(/(?<=^|[A-Za-z0-9()=\-#])CHO(?=$|[)\]])/g, "C=O");
    // Leading condensed H (e.g. HO-CH2-CH3 -> O-C-C)
    out = out.replace(/^H[0-9]*(?=[CNOSPcnosp(=#-])/g, "");
    // Explicit hydrogens attached to organic-subset atoms outside brackets (never Cl/Br)
    out = out.replace(/([CNOSPcnosp])H[0-9]*/g, "$1");
    // Handle reversed condensed H like H3C- or H2N- at chain/branch boundaries
    out = out.replace(/(^|[(=#\-])H[0-9]*([CNOSPcnosp])/g, "$1$2");
    return out;
  });

  return fixedSegments.join("");
}

export function hasBareChargeToken(smiles) {
  return /\[(?:[+-]\d*|\d+[+-])\]/.test(String(smiles || ""));
}

/**
 * Repair standalone bare-charge tokens LLMs emit inside SMILES (e.g. CC[+]CC -> C[CH+]CC,
 * CCC[+] -> CC[CH2+], C[+] -> [CH3+], CC(C)(C)[+] -> C[C+](C)(C), CC(=O)O[-] -> CC(=O)[O-]),
 * while leaving valid bracketed ions ([CH3+], CC[NH3+], [N+](=O)[O-]) untouched.
 */
export function repairSmiles(raw) {
  let s = String(raw || "").trim();
  if (!s) return s;

  // Unwrap parenthesized bare charges like CC([+])C(C)C -> CC[+]C(C)C
  s = s.replace(/\(\s*\[([+-]\d*|\d+[+-])\]\s*\)/g, "[$1]");

  const chargeRe = /\[([+-]\d*|\d+[+-])\]/;
  const commonTwoLetter = new Set([
    "Cl", "Br", "Si", "Se", "As", "Na", "Mg", "Al", "Fe", "Cu",
    "Zn", "Ag", "Ca", "Ba", "Pb", "Sn", "Li", "Be",
  ]);
  const targetValenceMap = {
    "C:1": 3, "C:-1": 3,
    "O:1": 3, "O:-1": 1,
    "N:1": 4, "N:-1": 2,
  };

  const normalizeCharge = (tok) => {
    const startsWithSign = tok[0] === "+" || tok[0] === "-";
    const sign = startsWithSign ? tok[0] : tok[tok.length - 1];
    const magStr = startsWithSign ? tok.slice(1) : tok.slice(0, -1);
    const mag = magStr ? parseInt(magStr, 10) : 1;
    return {
      chargeStr: mag === 1 ? sign : `${sign}${mag}`,
      signedCharge: sign === "+" ? mag : -mag,
    };
  };

  const findTargetAtom = (prefix) => {
    let i = prefix.length - 1;
    // Walk backward past (...) branches and ring closures belonging to the owning atom
    while (i >= 0 && prefix[i] === ")") {
      let depth = 1;
      i -= 1;
      while (i >= 0 && depth > 0) {
        if (prefix[i] === ")") depth += 1;
        else if (prefix[i] === "(") depth -= 1;
        i -= 1;
      }
      while (i >= 0 && "0123456789%".includes(prefix[i])) i -= 1;
    }
    while (i >= 0 && "0123456789%".includes(prefix[i])) i -= 1;
    if (i < 0) return null;

    if (prefix[i] === "]") {
      const start = prefix.lastIndexOf("[", i);
      if (start === -1) return null;
      return { start, end: i + 1, atom: prefix.slice(start + 1, i), isBracket: true };
    }
    if (i >= 1 && commonTwoLetter.has(prefix.slice(i - 1, i + 1))) {
      return { start: i - 1, end: i + 1, atom: prefix.slice(i - 1, i + 1), isBracket: false };
    }
    if ("BCNOPSFIbcnops".includes(prefix[i])) {
      return { start: i, end: i + 1, atom: prefix[i], isBracket: false };
    }
    return null;
  };

  const countNeighborBondOrder = (beforeAtom, afterAtom) => {
    let bonds = 0;

    // 1. Bond to left / enclosing parent atom (skipping closed branches and open parens)
    let b = beforeAtom.length - 1;
    while (b >= 0 && beforeAtom[b] === " ") b -= 1;
    let explicitOrder = 0;
    if (b >= 0 && (beforeAtom[b] === "=" || beforeAtom[b] === "#")) {
      explicitOrder = beforeAtom[b] === "=" ? 2 : 3;
      b -= 1;
    } else if (b >= 0 && (beforeAtom[b] === "-" || beforeAtom[b] === "/" || beforeAtom[b] === "\\")) {
      explicitOrder = 1;
      b -= 1;
    }
    while (b >= 0) {
      if (beforeAtom[b] === ")") {
        let depth = 1;
        b -= 1;
        while (b >= 0 && depth > 0) {
          if (beforeAtom[b] === ")") depth += 1;
          else if (beforeAtom[b] === "(") depth -= 1;
          b -= 1;
        }
        continue;
      }
      if (beforeAtom[b] === "(") {
        b -= 1;
        continue;
      }
      break;
    }
    if (explicitOrder > 0) {
      bonds += explicitOrder;
    } else if (b >= 0 && beforeAtom[b] !== ".") {
      bonds += 1;
    }

    // 2. Ring closures, (...) branches, and continuing chain right after the atom
    let j = 0;
    while (j < afterAtom.length && (/[0-9]/.test(afterAtom[j]) || afterAtom[j] === "%")) {
      j += afterAtom[j] === "%" ? 3 : 1;
      bonds += 1;
    }
    while (j < afterAtom.length && afterAtom[j] === "(") {
      let depth = 1;
      let k = j + 1;
      const first = afterAtom[k] || "";
      while (k < afterAtom.length && depth > 0) {
        if (afterAtom[k] === "(") depth += 1;
        else if (afterAtom[k] === ")") depth -= 1;
        k += 1;
      }
      bonds += first === "=" ? 2 : first === "#" ? 3 : 1;
      j = k;
    }
    while (j < afterAtom.length && (/[0-9]/.test(afterAtom[j]) || afterAtom[j] === "%")) {
      j += afterAtom[j] === "%" ? 3 : 1;
      bonds += 1;
    }
    if (j < afterAtom.length && afterAtom[j] !== ")" && afterAtom[j] !== ".") {
      const ch = afterAtom[j];
      bonds += ch === "=" ? 2 : ch === "#" ? 3 : 1;
    }
    return bonds;
  };

  let searchFrom = 0;
  for (let pass = 0; pass < 16; pass++) {
    const m = chargeRe.exec(s.slice(searchFrom));
    if (!m) break;

    const matchIdx = searchFrom + m.index;
    const prefix = s.slice(0, matchIdx);
    const suffix = s.slice(matchIdx + m[0].length);
    const target = findTargetAtom(prefix);
    if (!target) {
      searchFrom = matchIdx + m[0].length;
      continue;
    }

    const { chargeStr, signedCharge } = normalizeCharge(m[1]);
    const between = prefix.slice(target.end);
    const beforeAtom = prefix.slice(0, target.start);
    const afterAtom = between + suffix;

    let wrapped;
    if (target.isBracket) {
      wrapped = /[+-]/.test(target.atom) ? `[${target.atom}]` : `[${target.atom}${chargeStr}]`;
    } else {
      const isAromatic = target.atom.length === 1 && "bcnops".includes(target.atom);
      const targetVal = isAromatic ? undefined : targetValenceMap[`${target.atom}:${signedCharge}`];
      if (targetVal !== undefined) {
        const h = Math.max(0, targetVal - countNeighborBondOrder(beforeAtom, afterAtom));
        const hPart = h === 0 ? "" : h === 1 ? "H" : `H${h}`;
        wrapped = `[${target.atom}${hPart}${chargeStr}]`;
      } else {
        wrapped = `[${target.atom}${chargeStr}]`;
      }
    }
    s = beforeAtom + wrapped + between + suffix;
    searchFrom = beforeAtom.length + wrapped.length + between.length;
  }

  return s;
}

export function buildSmilesCandidates(rawSmiles) {
  const base = sanitizeSmiles(rawSmiles);
  if (!base) return [];
  const candidates = [];
  const pushUnique = (val) => {
    if (val && !candidates.includes(val)) candidates.push(val);
  };

  if (!hasBareChargeToken(base)) {
    pushUnique(base);
  } else {
    pushUnique(repairSmiles(base));
  }

  const repaired = repairCondensedSmiles(base);
  if (repaired) {
    pushUnique(hasBareChargeToken(repaired) ? repairSmiles(repaired) : repaired);
  }

  // If repaired still left stray bare 'H' outside brackets (e.g. CHCH edge cases), strip remaining bare H
  const stripped = repaired
    .split(/(\[[^\]]*\])/g)
    .map((seg, idx) => (idx % 2 === 1 ? seg : seg.replace(/H[0-9]*/g, "")))
    .join("");
  if (stripped) {
    pushUnique(hasBareChargeToken(stripped) ? repairSmiles(stripped) : stripped);
  }

  if (candidates.length === 0) {
    pushUnique(base);
  }
  return candidates;
}

/**
 * Extract [SMILES: ...] tags supporting balanced nested brackets (e.g. [N+](=O)[O-], [CH], [NH4+]).
 */
function replaceBalancedSmilesTags(input, replacer) {
  const src = String(input || "");
  const tagRe = /\[SMILES:\s*/gi;
  let out = "";
  let cursor = 0;
  let match;

  while ((match = tagRe.exec(src)) !== null) {
    const startIdx = match.index;
    const contentStart = startIdx + match[0].length;
    let depth = 1;
    let i = contentStart;
    while (i < src.length && depth > 0 && i - contentStart < 400) {
      const ch = src[i];
      if (ch === "\n" || ch === "\r") break;
      if (ch === "[") depth += 1;
      else if (ch === "]") depth -= 1;
      if (depth === 0) break;
      i += 1;
    }

    if (depth === 0) {
      out += src.slice(cursor, startIdx);
      const inner = src.slice(contentStart, i);
      out += replacer(inner);
      cursor = i + 1;
      tagRe.lastIndex = cursor;
    }
  }

  out += src.slice(cursor);
  return out;
}

/**
 * Single-pass balanced scanner that wraps bare LaTeX commands (outside existing $...$)
 * in $...$ exactly once — never double-wrapping nested braces or splitting \left...\right.
 */
function wrapBareLatexSegment(seg) {
  if (!seg || !seg.includes("\\")) return seg;
  const hasBareCmd = /\\[a-zA-Z]+/.test(seg);
  if (!hasBareCmd) return seg;

  // If the entire segment is pure math (no placeholders, no 4+ letter English prose words outside commands),
  // wrap the whole segment in a single $...$ pair.
  if (!seg.includes("@@PH")) {
    const withoutCmds = seg.replace(/\\[a-zA-Z]+/g, " ");
    if (!/[A-Za-z]{4,}/.test(withoutCmds)) {
      const m = seg.match(/^(\s*)([\s\S]*?)(\s*)$/);
      return m ? `${m[1]}$${m[2]}$${m[3]}` : `$${seg}$`;
    }
  }

  const n = seg.length;
  const TWO_ARG_CMDS = new Set(["frac", "dfrac", "tfrac", "cfrac", "binom", "overset", "underset", "stackrel"]);
  const ONE_ARG_CMDS = new Set([
    "sqrt", "vec", "hat", "bar", "dot", "ddot", "tilde", "overline", "underline",
    "mathrm", "mathbf", "mathit", "mathcal", "mathbb", "text", "textbf", "textit", "textrm", "operatorname",
  ]);
  const BINARY_MATH_CMDS = new Set(["times", "cdot", "pm", "mp", "div"]);

  const isAlpha = (ch) => (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
  const isAlnum = (ch) => isAlpha(ch) || (ch >= "0" && ch <= "9");

  const readCmdName = (pos) => {
    let j = pos + 1;
    while (j < n && isAlpha(seg[j])) j += 1;
    return { cmd: seg.slice(pos + 1, j), end: j };
  };

  const readBalanced = (pos, openCh, closeCh) => {
    let depth = 1;
    let j = pos + 1;
    while (j < n && depth > 0) {
      if (seg[j] === "\\" && j + 1 < n) {
        j += 2;
        continue;
      }
      if (seg[j] === openCh) depth += 1;
      else if (seg[j] === closeCh) depth -= 1;
      j += 1;
    }
    return depth === 0 ? j : -1;
  };

  const consumeScriptsAndGlued = (pos) => {
    let j = pos;
    while (j < n) {
      let k = j;
      while (k < n && (seg[k] === " " || seg[k] === "\t")) k += 1;
      if (k < n && (seg[k] === "_" || seg[k] === "^")) {
        k += 1;
        while (k < n && (seg[k] === " " || seg[k] === "\t")) k += 1;
        if (k < n && seg[k] === "{") {
          const end = readBalanced(k, "{", "}");
          if (end !== -1) {
            j = end;
            continue;
          }
          return k;
        }
        if (k < n && seg[k] === "\\") {
          j = readCmdName(k).end;
          continue;
        }
        if (k < n && !/\s/.test(seg[k])) {
          j = k + 1;
          continue;
        }
        return j;
      }
      if (j < n && seg[j] === "{") {
        const end = readBalanced(j, "{", "}");
        if (end !== -1) {
          j = end;
          continue;
        }
      }
      if (j < n && seg[j] === "[") {
        const end = readBalanced(j, "[", "]");
        if (end !== -1) {
          j = end;
          continue;
        }
      }
      if (j < n && isAlnum(seg[j])) {
        let m = j;
        while (m < n && isAlnum(seg[m])) m += 1;
        if (m - j <= 3) {
          j = m;
          continue;
        }
      }
      break;
    }
    return j;
  };

  const consumeLatexExpr = (start) => {
    const { cmd, end: cmdEnd } = readCmdName(start);
    if (!cmd) return start + 1;

    // Keep \left ... \right (including nested pairs) inside one math span
    if (cmd === "left") {
      let depth = 1;
      let p = cmdEnd;
      while (p < n && depth > 0) {
        if (seg[p] === "\\") {
          const { cmd: sub, end: subEnd } = readCmdName(p);
          if (sub === "left") {
            depth += 1;
            p = subEnd;
            continue;
          }
          if (sub === "right") {
            depth -= 1;
            p = subEnd;
            if (depth === 0) {
              while (p < n && (seg[p] === " " || seg[p] === "\t")) p += 1;
              if (p < n && seg[p] === "\\") {
                const { cmd: sub2, end: sub2End } = readCmdName(p);
                p = sub2 ? sub2End : p + 2;
              } else if (p < n) {
                p += 1;
              }
              return consumeScriptsAndGlued(p);
            }
            continue;
          }
          p = sub ? subEnd : p + 2;
          continue;
        }
        p += 1;
      }
      return n;
    }

    // Keep \begin{env} ... \end{env} inside one math span
    if (cmd === "begin") {
      let p = cmdEnd;
      while (p < n && (seg[p] === " " || seg[p] === "\t")) p += 1;
      if (p < n && seg[p] === "{") {
        const envEnd = readBalanced(p, "{", "}");
        if (envEnd !== -1) {
          const envName = seg.slice(p + 1, envEnd - 1).trim();
          const closeTag = `\\end{${envName}}`;
          const idx = seg.indexOf(closeTag, envEnd);
          if (idx !== -1) return consumeScriptsAndGlued(idx + closeTag.length);
        }
      }
    }

    const neededArgs = TWO_ARG_CMDS.has(cmd) ? 2 : ONE_ARG_CMDS.has(cmd) ? 1 : 0;
    let gotArgs = 0;
    let p = cmdEnd;

    if (cmd === "sqrt") {
      let k = p;
      while (k < n && (seg[k] === " " || seg[k] === "\t")) k += 1;
      if (k < n && seg[k] === "[") {
        const end = readBalanced(k, "[", "]");
        if (end !== -1) p = end;
      }
    }

    while (p < n) {
      let k = p;
      while (k < n && (seg[k] === " " || seg[k] === "\t")) k += 1;
      if (k < n && seg[k] === "{") {
        const end = readBalanced(k, "{", "}");
        if (end !== -1) {
          p = end;
          gotArgs += 1;
          continue;
        }
      }
      if (gotArgs < neededArgs) {
        if (k < n && seg[k] === "\\") {
          p = consumeLatexExpr(k);
          gotArgs += 1;
          continue;
        }
        if (k < n && isAlnum(seg[k])) {
          p = k + 1;
          gotArgs += 1;
          continue;
        }
      }
      break;
    }

    p = consumeScriptsAndGlued(p);

    // If a bare binary operator like \times or \cdot precedes a number with ^/_ (e.g. 5 \times 10^{-3}), absorb the RHS
    if (BINARY_MATH_CMDS.has(cmd)) {
      let k = p;
      while (k < n && (seg[k] === " " || seg[k] === "\t")) k += 1;
      if (k < n && /[0-9]/.test(seg[k])) {
        let m = k;
        while (m < n && /[0-9.]/.test(seg[m])) m += 1;
        const afterRhs = consumeScriptsAndGlued(m);
        if (afterRhs > m && (seg.slice(m, afterRhs).includes("^") || seg.slice(m, afterRhs).includes("_"))) {
          p = afterRhs;
        }
      }
    }

    return p;
  };

  let out = "";
  let i = 0;
  let lastWrappedEnd = -1;
  while (i < n) {
    if (seg[i] === "\\" && i + 1 < n && isAlpha(seg[i + 1])) {
      let end = consumeLatexExpr(i);
      // Coalesce immediately adjacent LaTeX expressions (e.g. \frac{1}{2}\left(x+1\right))
      // into ONE $...$ span so we never emit "$$" between them.
      while (end < n && seg[end] === "\\" && end + 1 < n && isAlpha(seg[end + 1])) {
        end = consumeLatexExpr(end);
      }
      if (i === lastWrappedEnd && out.endsWith("$")) {
        out = out.slice(0, -1) + seg.slice(i, end) + "$";
      } else {
        out += `$${seg.slice(i, end)}$`;
      }
      lastWrappedEnd = end;
      i = end;
    } else {
      out += seg[i];
      i += 1;
    }
  }
  return out;
}

export function formatMathText(str) {
  if (!str) return "";
  // Repair LaTeX commands corrupted by single-backslash JSON escape sequences (\t -> tab, \f -> formfeed, etc.)
  let formatted = String(str)
    .replace(/\t(?=(?:ext|extbf|extit|extrm|imes|o|heta|au|an|riangle|op)\b)/g, "\\t")
    .replace(/\f(?=(?:rac|orall|lat)\b)/g, "\\f")
    .replace(/\r(?=(?:ight|ho|angle)\b)/g, "\\r")
    .replace(/\x08(?=(?:eta|ar|inom|ig|ullet)\b)/g, "\\b")
    .replace(/\n(?=eq\b)/g, "\\n")
    .trim();

  const placeholders = [];
  const pushPH = (html) => {
    const key = `@@PH${placeholders.length}@@`;
    placeholders.push(html);
    return key;
  };

  formatted = formatted
    .replace(/ℝ/g, "\\mathbb{R}")
    .replace(/ℕ/g, "\\mathbb{N}")
    .replace(/ℤ/g, "\\mathbb{Z}")
    .replace(/ℚ/g, "\\mathbb{Q}")
    .replace(/ℂ/g, "\\mathbb{C}")
    .replace(/∈/g, "\\in")
    .replace(/∉/g, "\\notin")
    .replace(/∞/g, "\\infty")
    .replace(/±/g, "\\pm")
    .replace(/≤/g, "\\le")
    .replace(/≥/g, "\\ge")
    .replace(/≠/g, "\\ne")
    .replace(/→/g, "\\to")
    .replace(/⇒/g, "\\Rightarrow")
    .replace(/θ/g, "\\theta")
    .replace(/α/g, "\\alpha")
    .replace(/β/g, "\\beta")
    .replace(/γ/g, "\\gamma")
    .replace(/δ/g, "\\delta")
    .replace(/μ/g, "\\mu")
    .replace(/ε/g, "\\varepsilon")
    .replace(/ϵ/g, "\\epsilon")
    .replace(/π/g, "\\pi")
    .replace(/σ/g, "\\sigma")
    .replace(/ω/g, "\\omega")
    .replace(/Δ/g, "\\Delta")
    .replace(/Σ/g, "\\Sigma")
    .replace(/\\R(?![a-zA-Z])/g, "\\mathbb{R}")
    .replace(/\\N(?![a-zA-Z])/g, "\\mathbb{N}")
    .replace(/\\Z(?![a-zA-Z])/g, "\\mathbb{Z}");

  // Unwrap \text{[SMILES: ...]} and $[SMILES: ...]$ safely even when SMILES contains [...] atom brackets
  formatted = formatted.replace(/\\text\s*\{\s*(\[SMILES:)/gi, "$1");
  formatted = replaceBalancedSmilesTags(formatted, (smilesCode) => {
    const cleanSmiles = repairSmiles(sanitizeSmiles(smilesCode));
    if (!cleanSmiles) {
      return pushPH(`<span class="font-mono text-xs text-pencil bg-paper px-2 py-1 border border-gridline inline-block">[Structure omitted]</span>`);
    }
    return pushPH(
      `<span class="smiles-container my-2 flex justify-center bg-white p-2 border border-gridline">` +
        `<canvas class="smiles-canvas" data-smiles="${escapeHtml(cleanSmiles)}" width="300" height="180"></canvas></span>`
    );
  });
  // Strip wrapping $ or \text{...} closing brace left around a SMILES placeholder
  formatted = formatted.replace(/\$\s*(@@PH\d+@@)\s*\$/g, "$1");
  formatted = formatted.replace(/(@@PH\d+@@)\s*\}/g, "$1");

  formatted = formatted.replace(/\$([^$]*?\[SVG:[\s\S]*?\][^$]*?)\$/gi, "$1");

  formatted = formatted
    .replace(/\[\]\s*\\text\s*\{/gi, "")
    .replace(/\}\s*\\to\s*\\text\s*\{([^}]+)\}\s*\[\/\]/gi, " — $1")
    .replace(/\\\/\s*\]/gi, "");

  formatted = replaceSvgTagBlocksLinear(formatted, (_m, svgCode) => {
    const cleanSvg = sanitizeSvgMarkup(svgCode);
    if (!cleanSvg) {
      return pushPH(`<span class="font-mono text-xs text-pencil bg-paper px-2 py-1 border border-gridline inline-block">[Diagram omitted]</span>`);
    }
    return pushPH(`<div class="physics-svg-container my-2 flex justify-center">${cleanSvg}</div>`);
  });

  // Escape raw HTML outside explicitly verified placeholders (blocks arbitrary XSS tags like <img onerror=...>)
  formatted = escapeHtml(formatted);

  // Convert \[...\], \(...\), and $$...$$ pairs into single-$ inline math safely
  formatted = formatted
    .replace(/\\\[\s*([\s\S]*?)\s*\\\]/g, (_m, inner) => ` $${inner.trim()}$ `)
    .replace(/\\\(\s*([\s\S]*?)\s*\\\)/g, (_m, inner) => ` $${inner.trim()}$ `)
    .replace(/\$\$\s*([\s\S]*?)\s*\$\$/g, (_m, inner) => ` $${inner.trim()}$ `)
    .replace(/\$\$+/g, "");

  // Only strip a trailing '$' when total '$' count is odd (e.g. missing opening '$' on "\frac{1}{2}$")
  if ((formatted.match(/\$/g) || []).length % 2 === 1 && /\$\s*$/.test(formatted)) {
    formatted = formatted.replace(/\$\s*$/, "").trimEnd();
  }

  // Wrap bare LaTeX ONLY in even-index segments (outside existing $...$) via single-pass balanced scanner
  {
    const parts = formatted.split("$");
    for (let i = 0; i < parts.length; i += 2) {
      parts[i] = wrapBareLatexSegment(parts[i]);
    }
    formatted = parts.join("$");
  }

  // Add breathing room between prose letters/digits and math delimiters only where parity is clean
  formatted = formatted
    .replace(/([A-Za-z0-9])\$/g, (m, c, off, s) => {
      const n = (s.slice(0, off).match(/\$/g) || []).length;
      return n % 2 === 0 ? `${c} $` : m;
    })
    .replace(/\$([A-Za-z0-9])/g, (m, c, off, s) => {
      const n = (s.slice(0, off).match(/\$/g) || []).length;
      return n % 2 === 1 ? `$ ${c}` : m;
    });

  {
    const count = (formatted.match(/\$/g) || []).length;
    if (count % 2 === 1) formatted += "$";
  }

  formatted = formatted.trim();

  for (let i = 0; i < placeholders.length; i++) {
    formatted = formatted.split(`@@PH${i}@@`).join(placeholders[i]);
  }

  return formatted;
}

async function waitForSmilesEngine(timeoutMs = 2500) {
  if (typeof window === "undefined") return null;
  const existing = window.SmilesDrawer || window.SmiDrawer;
  if (existing) return existing;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    const found = window.SmilesDrawer || window.SmiDrawer;
    if (found) return found;
  }
  return null;
}

function parseSmilesWithEngine(SmilesEngine, smiles) {
  return new Promise((resolve, reject) => {
    try {
      SmilesEngine.parse(
        smiles,
        (tree) => resolve(tree),
        (err) => reject(err)
      );
    } catch (err) {
      reject(err);
    }
  });
}

function renderSmilesTextBadge(parent, labelSmiles) {
  parent.textContent = "";
  const wrap = document.createElement("span");
  wrap.className = "flex flex-col items-center justify-center p-2";
  const badge = document.createElement("span");
  badge.className = "font-mono text-xs text-pencil bg-paper px-3 py-1.5 border border-gridline inline-block";
  badge.textContent = `Structure: ${labelSmiles}`;
  wrap.appendChild(badge);
  parent.appendChild(wrap);
  parent.dataset.rendered = "true";
}

function renderPubChemFallback(canvas, preferredSmiles, rawSmiles) {
  const parent = canvas.parentElement;
  if (!parent) return;
  const targetSmiles = repairSmiles(preferredSmiles || rawSmiles);
  if (!targetSmiles || hasBareChargeToken(targetSmiles)) {
    renderSmilesTextBadge(parent, targetSmiles || rawSmiles);
    return;
  }
  const encodedSmiles = encodeURIComponent(String(targetSmiles).trim());
  const pubchemUrl = `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/smiles/${encodedSmiles}/PNG?record_type=2d&image_size=300x180`;

  parent.textContent = "";
  const wrap = document.createElement("span");
  wrap.className = "flex flex-col items-center justify-center p-2";
  const img = document.createElement("img");
  img.alt = `Structure: ${targetSmiles}`;
  img.className = "max-h-44 max-w-full object-contain";
  img.src = pubchemUrl;
  img.addEventListener("error", () => {
    renderSmilesTextBadge(parent, targetSmiles);
  });
  wrap.appendChild(img);
  parent.appendChild(wrap);
  parent.dataset.rendered = "true";
}

export async function renderSmilesInContainer(container) {
  if (!container) return;
  const canvases = [...container.querySelectorAll(".smiles-canvas")];
  if (canvases.length === 0) return;

  const SmilesEngine = await waitForSmilesEngine(2500);

  for (const canvas of canvases) {
    const rawSmiles = canvas.getAttribute("data-smiles");
    if (!rawSmiles || canvas.dataset.rendered === "true") continue;

    const candidates = buildSmilesCandidates(rawSmiles);
    const parseCandidates = candidates.filter((c) => !hasBareChargeToken(c));
    let rendered = false;

    if (SmilesEngine && parseCandidates.length > 0) {
      const DrawerClass = SmilesEngine.Drawer || SmilesEngine;
      const drawer = new DrawerClass({
        width: 300,
        height: 180,
        bondThickness: 1.5,
        bondLength: 16,
        shortBondLength: 0.85,
        compactDrawing: false,
      });

      let lastErr = null;
      for (const candidate of parseCandidates) {
        try {
          const tree = await parseSmilesWithEngine(SmilesEngine, candidate);
          const ctx = canvas.getContext ? canvas.getContext("2d") : null;
          if (ctx) {
            ctx.clearRect(0, 0, canvas.width || 300, canvas.height || 180);
          }
          drawer.draw(tree, canvas, "light", false);
          // Prevent SmilesDrawer inline style="width: 300px; height: 180px;" from overflowing narrow containers or squishing aspect ratio
          canvas.style.maxWidth = "100%";
          canvas.style.height = "auto";
          canvas.style.display = "block";
          canvas.dataset.rendered = "true";
          canvas.dataset.resolvedSmiles = candidate;
          rendered = true;
          break;
        } catch (err) {
          lastErr = err;
        }
      }

      if (!rendered && lastErr) {
        console.warn("SmilesDrawer could not parse structure:", rawSmiles, lastErr?.message || lastErr);
      }
    }

    if (!rendered) {
      // Best-effort network PNG using the repaired SMILES string cleanly (skips PubChem on bare [+] / [-])
      const bestCandidate =
        parseCandidates[parseCandidates.length - 1] || candidates[candidates.length - 1] || rawSmiles;
      renderPubChemFallback(canvas, bestCandidate, rawSmiles);
    }
  }
}

export async function renderScienceContentInContainer(container) {
  if (!container) return;
  const smilesPromise = renderSmilesInContainer(container);
  if (window.MathJax && window.MathJax.typesetPromise) {
    try {
      await window.MathJax.typesetPromise([container]);
    } catch (err) {
      console.warn("MathJax rendering warning:", err);
    }
    container.querySelectorAll("mjx-merror").forEach((el) => {
      const raw = el.getAttribute("data-mjx-error") || el.textContent || "";
      if (/math input error/i.test(el.textContent || "")) {
        el.textContent = "[math]";
        el.setAttribute("title", raw || "Invalid or unsupported LaTeX");
      }
    });
  }
  await smilesPromise;
}

/**
 * Primary navigation destinations across the Paper AI app shell.
 * Hrefs point to active pages today and will advance cleanly in U2/U3/U4 & Phase 5.
 */
export const NAV_ITEMS = [
  { id: "home", label: "Home", icon: "home", href: "index.html" },
  { id: "practice", label: "Practice", icon: "edit_document", href: "practice.html" },
  { id: "revise", label: "Revise", icon: "style", href: "notebook.html" },
  { id: "league", label: "League", icon: "emoji_events", href: "league.html" },
  { id: "progress", label: "Progress", icon: "monitoring", href: "progress.html" },
  { id: "profile", label: "Profile", icon: "person", href: "profile.html" },
];

/**
 * Render the Stitch sticky top header into a target element (e.g., <div id="appHeader"></div>).
 * Keeps standard IDs (#loginHeaderBtn, #logoutBtn, #userProfileNav, #userAvatar, #userNameNav, #themeToggleBtn)
 * so auth/theme scripts work identically on every page.
 */
export function renderAppHeader(container, opts = {}) {
  if (!container) return;
  const {
    activeTab = "home",
    maxWidthClass = "max-w-6xl",
    showNav = true,
    showGamification = true,
    showClock = false,
    backHref = "",
    backLabel = "Back to Home",
  } = opts;

  const desktopNavHtml = showNav
    ? `<nav id="headerDesktopNav" aria-label="Desktop navigation" class="hidden lg:flex items-center gap-1 ml-2 lg:ml-4">
        ${NAV_ITEMS.map((item) => {
          const isActive = item.id === activeTab;
          return `<a href="${item.href}" data-nav-tab="${item.id}" ${isActive ? 'aria-current="page"' : ""}
            class="px-2 py-1.5 font-label text-label-md uppercase inline-flex items-center gap-1 border whitespace-nowrap transition-colors ${
              isActive
                ? "bg-ink text-paper border-ink font-semibold"
                : "bg-transparent text-pencil border-transparent hover:border-ink hover:text-ink"
            }">
            <span class="material-symbols-outlined text-[15px]" aria-hidden="true">${item.icon}</span>
            <span>${item.label}</span>
          </a>`;
        }).join("")}
      </nav>`
    : "";

  const gamificationChipsHtml = showGamification
    ? `<div id="headerGamification" class="hidden items-center gap-1 sm:gap-1.5">
        <span id="headerStreakChip" class="px-1.5 sm:px-2 py-1 border border-ink bg-white text-ink font-label text-label-md uppercase inline-flex items-center gap-1 tabular-nums" title="Current weekend streak">
          <span class="material-symbols-outlined text-examred text-[15px]" style="font-variation-settings: 'FILL' 1;" aria-hidden="true">local_fire_department</span>
          <span id="headerStreakValue">0<span class="hidden sm:inline"> weekends</span></span>
        </span>
        <span id="headerXpChip" class="px-1.5 sm:px-2 py-1 border border-ink bg-white text-ink font-label text-label-md uppercase inline-flex items-center gap-1 tabular-nums" title="Total XP">
          <span class="material-symbols-outlined text-amber text-[15px]" style="font-variation-settings: 'FILL' 1;" aria-hidden="true">star</span>
          <span id="headerXpValue">0</span>
        </span>
      </div>`
    : "";

  const backLinkHtml = backHref
    ? `<a href="${backHref}" class="hit-target-24 font-label text-label-md text-pencil hover:text-ink uppercase inline-flex items-center gap-1">
        <span class="material-symbols-outlined text-[16px]" aria-hidden="true">arrow_back</span>
        <span>${escapeHtml(backLabel)}</span>
      </a>`
    : "";

  container.innerHTML = `
    <header class="sticky top-0 z-30 bg-paper/95 backdrop-blur border-b-2 border-ink no-print">
      <div class="${maxWidthClass} mx-auto px-md sm:px-lg py-md flex items-center justify-between gap-2 sm:gap-sm">
        <div class="flex items-center gap-sm min-w-0">
          <a href="index.html" class="flex items-center gap-sm shrink-0">
            <div class="w-8 h-8 bg-white border-2 border-ink logo-tilt flex items-center justify-center paper-stamp-shadow">
              <span class="font-display text-title-md font-bold text-ink">P</span>
            </div>
            <span class="${showGamification ? "hidden sm:inline " : ""}font-headline text-headline-md font-bold tracking-tight text-ink">Paper</span>
          </a>
          <span class="hidden lg:inline font-label text-[10px] text-pencil border border-gridline bg-white px-2 py-0.5 uppercase tracking-wider shrink-0">CLASS 11 &amp; 12</span>
          ${desktopNavHtml}
        </div>

        <div class="flex items-center gap-1.5 sm:gap-sm shrink-0">
          ${backLinkHtml}
          ${gamificationChipsHtml}
          <button id="themeToggleBtn" type="button" class="hit-target-24 border border-ink bg-white px-2.5 py-1 font-label text-[11px] text-ink hover:bg-ink hover:text-paper transition-colors uppercase cursor-pointer">
            🌙 DARK
          </button>
          <div id="authNavContainer" class="flex items-center gap-2">
            <button id="loginHeaderBtn" type="button" class="inline-flex items-center gap-2 border-2 border-ink bg-ink text-paper px-3 py-1.5 font-display font-bold text-xs uppercase tracking-wider paper-stamp-shadow hover:bg-examred transition-colors cursor-pointer">
              <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21.35 11.1h-9.17v2.73h6.51c-.33 3.81-3.5 5.44-6.5 5.44C8.36 19.27 5 16.25 5 12c0-4.1 3.2-7.27 7.2-7.27 3.09 0 4.9 1.97 4.9 1.97L19 4.72S16.56 2 12.1 2C6.42 2 2.03 6.8 2.03 12c0 5.05 4.13 10 10.22 10 5.35 0 9.25-3.67 9.25-9.09 0-1.15-.15-1.81-.15-1.81Z"/></svg>
              <span>Sign In</span>
            </button>
            <div id="userProfileNav" class="hidden items-center gap-2 border-2 border-ink px-2 py-1 bg-white">
              <img id="userAvatar" src="" alt="User profile" class="w-6 h-6 rounded-full border border-ink object-cover" referrerpolicy="no-referrer" />
              <span id="userNameNav" class="font-display font-bold text-xs text-ink hidden sm:inline max-w-[110px] truncate">--</span>
              <button id="logoutBtn" type="button" class="hit-target-24 text-examred font-label hover:underline text-[10px] uppercase cursor-pointer">LOGOUT</button>
            </div>
          </div>
          ${showClock ? '<span id="clock" class="hidden xl:inline font-label text-xs text-pencil tabular-nums border-l border-gridline pl-3">--:--:--</span>' : ""}
        </div>
      </div>
      <div id="paperOfflineBanner" role="status" aria-live="polite" class="hidden bg-examred text-paper font-label text-xs uppercase text-center px-lg py-xs border-t border-ink">
        You are offline &mdash; saved answers stay on this device; reconnect to generate papers or sync progress.
      </div>
    </header>`;

  const syncOnline = () => {
    const b = document.getElementById("paperOfflineBanner");
    if (b && typeof navigator !== "undefined") {
      b.classList.toggle("hidden", navigator.onLine !== false);
    }
  };
  syncOnline();
  if (typeof window !== "undefined" && !window.__paperOfflineListenerBound) {
    window.__paperOfflineListenerBound = true;
    window.addEventListener("offline", syncOnline);
    window.addEventListener("online", syncOnline);
  }
  if (typeof window !== "undefined") {
    import("./ui-states.js").then((m) => m.initVersionAndStatusMonitor?.()).catch(() => {});
  }
}

/**
 * Update header gamification chips and Revise due indicator once user data loads.
 */
export function updateHeaderGamification({ streak = 0, xp = 0, dueCount = 0, quietMode = false, visible = true } = {}) {
  const wrap = document.getElementById("headerGamification");
  if (wrap) {
    wrap.classList.toggle("hidden", !visible || quietMode);
    wrap.classList.toggle("inline-flex", visible && !quietMode);
  }
  const streakEl = document.getElementById("headerStreakValue");
  const xpEl = document.getElementById("headerXpValue");
  const stCount = Math.max(0, Number(streak) || 0);
  if (streakEl) {
    streakEl.innerHTML = `${stCount}<span class="hidden sm:inline"> ${stCount === 1 ? "weekend" : "weekends"}</span>`;
  }
  if (xpEl) xpEl.textContent = Number(xp || 0).toLocaleString();

  const dot = document.getElementById("reviseDueDot");
  if (dot) {
    dot.classList.toggle("hidden", !(Number(dueCount) > 0));
  }
  const sideDot = document.getElementById("sidebarReviseDueDot");
  if (sideDot) {
    sideDot.classList.toggle("hidden", !(Number(dueCount) > 0));
  }

  const sidebar = document.getElementById("appDesktopSidebar");
  if (sidebar) {
    sidebar.classList.toggle("lg:flex", Boolean(visible));
    document.body.classList.toggle("has-desktop-sidebar", Boolean(visible));
  }
}

/**
 * Render the 5-tab Stitch mobile bottom navigation bar AND the >=1024px desktop left sidebar.
 */
export function renderBottomNav(container, { activeTab = "home", dueCount = 0, hidden = false } = {}) {
  if (!container) return;

  const headerDesktopNav = document.getElementById("headerDesktopNav");
  if (headerDesktopNav) {
    headerDesktopNav.classList.add("lg:hidden");
  }

  document.body.classList.toggle("has-desktop-sidebar", !hidden);

  const sidebarLinksHtml = NAV_ITEMS.map((item) => {
    const isActive = item.id === activeTab;
    const dueBadge =
      item.id === "revise"
        ? `<span id="sidebarReviseDueDot" class="${dueCount > 0 ? "" : "hidden "}ml-auto px-1.5 py-0.5 bg-examred text-paper text-[10px] font-bold">DUE</span>`
        : "";
    return `<a href="${item.href}" data-nav-tab="${item.id}" ${isActive ? 'aria-current="page"' : ""}
      class="px-md py-sm border-2 flex items-center gap-sm font-label text-label-md uppercase transition-colors ${
        isActive
          ? "bg-ink text-paper border-ink font-bold paper-stamp-shadow"
          : "bg-white text-ink border-ink hover:bg-paper"
      }">
      <span class="material-symbols-outlined text-[18px]" ${isActive ? 'style="font-variation-settings: \'FILL\' 1;"' : ""} aria-hidden="true">${item.icon}</span>
      <span>${item.label}</span>
      ${dueBadge}
    </a>`;
  }).join("");

  container.innerHTML = `
    <aside id="appDesktopSidebar" aria-label="Sidebar navigation" class="hidden ${hidden ? "" : "lg:flex "}fixed left-0 top-[62px] bottom-0 w-52 bg-paper border-r-2 border-ink flex-col justify-between p-md z-20 no-print">
      <nav class="flex flex-col gap-sm">
        <span class="font-label text-[10px] text-pencil uppercase tracking-widest px-1 pb-1">WORKSPACE</span>
        ${sidebarLinksHtml}
      </nav>
      <div class="border-t border-gridline pt-sm space-y-1 font-label text-[10px] text-pencil">
        <a href="top-questions.html" class="hit-target-24 block hover:text-ink hover:underline uppercase text-examred font-semibold">Most Missed Qs</a>
        <a href="about.html" class="hit-target-24 block hover:text-ink hover:underline uppercase">About Paper AI</a>
        <span>JEE &middot; NEET &middot; MHT-CET</span>
      </div>
    </aside>

    <nav id="appBottomNav" aria-label="Primary navigation" class="${hidden ? "hidden " : ""}lg:hidden fixed bottom-0 left-0 right-0 z-30 bg-white border-t-2 border-ink no-print">
      <div class="max-w-lg mx-auto grid grid-cols-6">
        ${NAV_ITEMS.map((item, idx) => {
          const isActive = item.id === activeTab;
          const borderRight = idx < NAV_ITEMS.length - 1 ? "border-r border-gridline" : "";
          const dueDot =
            item.id === "revise"
              ? `<span id="reviseDueDot" class="${dueCount > 0 ? "" : "hidden "}absolute top-1.5 right-3.5 w-2 h-2 rounded-full bg-examred" aria-label="Revision due"></span>`
              : "";
          return `<a href="${item.href}" data-nav-tab="${item.id}" ${isActive ? 'aria-current="page"' : ""}
            class="relative min-h-14 py-xs px-0.5 flex flex-col items-center justify-center gap-0.5 ${borderRight} ${
              isActive ? "bg-ink text-paper" : "bg-white text-ink hover:bg-paper"
            }">
            ${dueDot}
            <span class="material-symbols-outlined text-[20px]" ${isActive ? 'style="font-variation-settings: \'FILL\' 1;"' : ""} aria-hidden="true">${item.icon}</span>
            <span class="font-label text-[9px] sm:text-[10px] font-semibold uppercase tracking-normal sm:tracking-wide truncate max-w-full">${item.label}</span>
          </a>`;
        }).join("")}
      </div>
    </nav>`;
}

/**
 * Render the consistent Stitch footer.
 */
export function renderAppFooter(container, { maxWidthClass = "max-w-6xl" } = {}) {
  if (!container) return;
  container.innerHTML = `
    <footer class="border-t-2 border-ink/15 mt-16 bg-paper/90 backdrop-blur no-print">
      <div class="${maxWidthClass} mx-auto px-lg py-2xl flex flex-col sm:flex-row items-center justify-between gap-lg text-xs font-label text-pencil">
        <div class="text-center sm:text-left space-y-1">
          <div class="font-display font-bold text-ink text-sm">Paper — AI Test Generator</div>
          <div>Not affiliated with NTA, CBSE, or State CET Cell. Independent educational practice tool.</div>
        </div>
        <div class="flex flex-col sm:flex-row items-center gap-4 sm:gap-6">
          <div class="flex items-center gap-4 uppercase">
            <a href="about.html" class="hit-target-24 hover:text-ink hover:underline transition-colors">About</a>
            <span>&middot;</span>
            <a href="feedback.html" class="hit-target-24 hover:text-ink hover:underline transition-colors">Feedback</a>
            <span>&middot;</span>
            <a href="privacy.html" class="hit-target-24 hover:text-ink hover:underline transition-colors">Privacy</a>
            <span>&middot;</span>
            <a href="terms.html" class="hit-target-24 hover:text-ink hover:underline transition-colors">Terms</a>
          </div>
          <div class="flex flex-wrap justify-center gap-2 font-label text-[10px] uppercase">
            <span class="border border-jeeblue bg-white px-2 py-0.5 text-jeeblue whitespace-nowrap shrink-0">JEE</span>
            <span class="border border-examred bg-white px-2 py-0.5 text-examred whitespace-nowrap shrink-0">NEET</span>
            <span class="border border-emerald bg-emerald-tint px-2 py-0.5 text-ink whitespace-nowrap shrink-0">MHT-CET</span>
          </div>
        </div>
      </div>
    </footer>`;
}

/**
 * Render the 4-step Stitch generation progress stepper into a container.
 */
export function renderStepper(
  container,
  activeIndex = 0,
  {
    steps = ["Selecting", "Generating", "Verifying", "Ready"],
    statusText = "",
    errorText = "",
    noteText = "",
    progressText = "",
    progressPct = null,
    onRetry = null,
    onCancel = null,
    cancelLabel = "Cancel generation",
  } = {}
) {
  if (!container) return;
  const colsClass =
    steps.length >= 6
      ? "grid-cols-3 sm:grid-cols-7"
      : steps.length === 5
      ? "grid-cols-3 sm:grid-cols-5"
      : steps.length === 3
      ? "grid-cols-3"
      : steps.length === 2
      ? "grid-cols-2"
      : "grid-cols-2 sm:grid-cols-4";

  const colsHtml = steps
    .map((label, idx) => {
      const done = idx < activeIndex;
      const current = idx === activeIndex;
      const badgeClass = done
        ? "bg-emerald-aa text-white border-ink motion-check-pop"
        : current
        ? "bg-ink text-paper border-ink"
        : "bg-paper text-pencil border-control-aa";
      const labelClass = done || current ? "text-ink font-semibold" : "text-pencil";
      const wrapClass = current ? "border-b-2 border-ink pb-xs" : "";
      const marker = done
        ? `<span class="material-symbols-outlined text-label-md" aria-hidden="true">check</span>`
        : `<span class="font-label text-label-md">${idx + 1}</span>`;
      return `
        <div class="flex flex-col items-center gap-xs text-center ${wrapClass}">
          <div class="w-6 h-6 border flex items-center justify-center ${badgeClass}">${marker}</div>
          <span class="font-label text-[10px] sm:text-[11px] uppercase leading-tight ${labelClass}">${escapeHtml(label)}</span>
        </div>`;
    })
    .join("");

  const hasPct = typeof progressPct === "number" && Number.isFinite(progressPct);
  const clampedPct = hasPct ? Math.max(0, Math.min(100, Math.round(progressPct))) : 0;
  const barHtml = hasPct
    ? `<div class="space-y-1">
        <div class="flex items-center justify-between font-label text-[11px] text-ink">
          <span>${escapeHtml(progressText || `${clampedPct}% complete`)}</span>
          <span class="tabular-nums">${clampedPct}%</span>
        </div>
        <div class="w-full h-2.5 bg-paper border border-control-aa overflow-hidden" role="progressbar" aria-valuenow="${clampedPct}" aria-valuemin="0" aria-valuemax="100">
          <div class="h-full bg-ink transition-all duration-200" style="width: ${clampedPct}%;"></div>
        </div>
      </div>`
    : "";

  container.innerHTML = `
    <div class="space-y-3" role="status" aria-live="polite">
      <div class="grid ${colsClass} gap-xs bg-white border-2 border-ink p-md paper-card-shadow">
        ${colsHtml}
      </div>
      ${barHtml}
      ${statusText ? `<p class="font-label text-label-md text-pencil text-center">${escapeHtml(statusText)}</p>` : ""}
      ${noteText ? `<p class="font-label text-[11px] text-graphite text-center">${escapeHtml(noteText)}</p>` : ""}
      ${
        typeof onCancel === "function"
          ? `<div class="flex justify-center">
              <button type="button" id="stepperCancelBtn" class="paper-btn-secondary py-1.5 px-4 text-xs min-h-[44px]">${escapeHtml(cancelLabel)}</button>
            </div>`
          : ""
      }
      ${
        errorText
          ? `<div role="alert" class="border-l-2 border-examred bg-white p-md flex flex-wrap items-center justify-between gap-3">
              <p class="font-label text-xs text-examred">${escapeHtml(errorText)}</p>
              ${onRetry ? '<button type="button" id="stepperRetryBtn" class="paper-btn-secondary py-1.5 px-3 text-[11px] min-h-[44px]">Try again</button>' : ""}
            </div>`
          : ""
      }
    </div>`;

  if (onRetry) {
    const retryBtn = container.querySelector("#stepperRetryBtn");
    if (retryBtn) retryBtn.addEventListener("click", onRetry);
  }
  if (typeof onCancel === "function") {
    const cancelBtn = container.querySelector("#stepperCancelBtn");
    if (cancelBtn) cancelBtn.addEventListener("click", onCancel);
  }
}

/**
 * Render the small emerald "Verified" badge chip with check icon and tooltip.
 */
export function renderVerifiedBadge(q) {
  if (!q || !q.verified) return "";
  return `<span title="Passed automated answer check." class="px-2 py-0.5 border border-emerald bg-emerald-tint text-ink font-label text-[10px] uppercase inline-flex items-center gap-1 shrink-0"><span class="material-symbols-outlined text-emerald text-[13px]" aria-hidden="true">verified</span><span>Verified</span></span>`;
}

/**
 * Render the Stitch Time Analysis block (Chart.js per-question pace bar chart + legend + insights + subject split + slowest 5).
 * Automatically falls back to CSS bar columns if Chart.js CDN is unavailable.
 */
export function renderTimeAnalysisSection(container, analysis, { chartIdPrefix = "timeChart" } = {}) {
  if (!container || !analysis) return;

  const {
    benchmarkSecPerQ = 60,
    counts = {},
    subjectSplit = [],
    slowest5 = [],
    insights = [],
    items = [],
  } = analysis;

  if (!items || items.length === 0) {
    container.innerHTML = "";
    return;
  }

  const canvasId = `${chartIdPrefix}_${Math.random().toString(36).slice(2, 7)}`;
  const maxTime = Math.max(benchmarkSecPerQ * 1.3, ...items.map((i) => i.timeSec || 0), 30);

  const legendItems = [
    { label: `Quick & correct (${counts["quick-correct"] || 0})`, icon: "bolt", cls: "border-emerald bg-emerald-tint text-ink", ic: "text-emerald" },
    { label: `Slow & correct (${counts["slow-correct"] || 0})`, icon: "schedule", cls: "border-emerald bg-white text-ink", ic: "text-emerald" },
    { label: `Rushed & wrong (${counts["rushed-wrong"] || 0})`, icon: "warning", cls: "border-examred bg-white text-examred", ic: "text-examred" },
    { label: `Slow & wrong (${counts["slow-wrong"] || 0})`, icon: "hourglass_bottom", cls: "border-examred bg-white text-examred", ic: "text-examred" },
    { label: `Skipped (${counts.skipped || 0})`, icon: "skip_next", cls: "border-gridline bg-paper text-pencil", ic: "text-pencil" },
  ];

  const subjectColors = {
    Physics: "bg-jeeblue",
    Chemistry: "bg-emerald",
    Maths: "bg-examred",
    Botany: "bg-emerald",
    Zoology: "bg-examred",
    Biology: "bg-emerald",
  };

  const splitBarsHtml =
    subjectSplit.length > 0
      ? `<div class="bg-white border-2 border-ink p-4 flex flex-col gap-2">
          <span class="font-label text-[10px] text-pencil uppercase tracking-widest">SUBJECT TIME SPLIT</span>
          <div class="w-full h-4 border-2 border-ink flex overflow-hidden">
            ${subjectSplit
              .map((s) => `<div class="h-full ${subjectColors[s.subject] || "bg-ink"} border-r border-ink last:border-r-0" style="width: ${Math.max(4, s.pct)}%;" title="${escapeHtml(s.subject)}: ${s.pct}%"></div>`)
              .join("")}
          </div>
          <div class="flex flex-wrap justify-between gap-2 font-label text-xs text-ink">
            ${subjectSplit.map((s) => `<span>${escapeHtml(s.subject)} ${s.pct}% (${s.avgSec}s/Q)</span>`).join("")}
          </div>
        </div>`
      : "";

  const slowestHtml =
    slowest5.length > 0
      ? `<div class="flex flex-col gap-2">
          <span class="font-label text-[10px] text-pencil uppercase tracking-widest">SLOWEST ${slowest5.length} QUESTIONS</span>
          <div class="grid sm:grid-cols-2 lg:grid-cols-3 gap-2">
            ${slowest5
              .map(
                (q) => `<a href="#qCard_${q.index}" class="bg-white border-2 border-ink p-3 flex items-center justify-between gap-2 hover:bg-paper transition-colors">
                  <div class="min-w-0">
                    <span class="font-label text-[10px] text-jeeblue uppercase block">Q${q.qNum} &middot; ${escapeHtml(q.subject)}</span>
                    <span class="font-title text-xs text-ink truncate block">${escapeHtml(q.topic)}</span>
                  </div>
                  <span class="font-label text-xs font-bold text-ink tabular-nums shrink-0">${formatDuration(q.timeSec)}</span>
                </a>`
              )
              .join("")}
          </div>
        </div>`
      : "";

  const fallbackBarsHtml = items
    .map((q) => {
      const pct = Math.max(8, Math.min(100, Math.round((q.timeSec / maxTime) * 100)));
      const bg = q.result === "correct" ? "bg-emerald" : q.result === "wrong" ? "bg-examred" : "bg-pencil";
      return `<div class="w-3 shrink-0 ${bg} border border-ink" style="height: ${pct}%;" title="Q${q.qNum}: ${q.timeSec}s (${q.result})"></div>`;
    })
    .join("");

  container.innerHTML = `
    <div class="mt-8 pt-6 border-t-2 border-ink space-y-5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span class="font-label text-[10px] text-jeeblue uppercase tracking-widest">PACING TELEMETRY</span>
          <h4 class="font-display font-bold text-lg text-ink uppercase">Time Analysis</h4>
        </div>
        <span class="font-label text-xs border border-ink bg-paper px-2.5 py-1 text-ink tabular-nums">Benchmark: ${benchmarkSecPerQ}s / Q</span>
      </div>

      <div class="bg-paper border-2 border-ink p-4 space-y-4">
        <div class="overflow-x-auto">
          <div id="${canvasId}_wrap" class="min-w-[320px] h-48 relative">
            <canvas id="${canvasId}"></canvas>
          </div>
        </div>

        <div class="flex flex-wrap gap-1.5">
          ${legendItems
            .map(
              (l) => `<span class="px-2 py-1 border ${l.cls} font-label text-[10px] inline-flex items-center gap-1"><span class="material-symbols-outlined ${l.ic} text-[14px]" aria-hidden="true">${l.icon}</span><span>${escapeHtml(l.label)}</span></span>`
            )
            .join("")}
        </div>
      </div>

      ${
        insights.length > 0
          ? `<div class="space-y-2">
              <span class="font-label text-[10px] text-pencil uppercase tracking-widest">KEY INSIGHTS</span>
              ${insights
                .map(
                  (line) => `<div class="bg-white border-2 border-ink border-l-4 p-3"><p class="font-body text-sm text-ink">${escapeHtml(line)}</p></div>`
                )
                .join("")}
            </div>`
          : ""
      }

      ${splitBarsHtml}
      ${slowestHtml}
    </div>`;

  const canvas = document.getElementById(canvasId);
  if (window.Chart && canvas) {
    const labels = items.map((q) => `Q${q.qNum}`);
    const values = items.map((q) => q.timeSec);
    const barColors = items.map((q) =>
      q.result === "correct" ? "#059669" : q.result === "wrong" ? "#B23327" : "#5B6472"
    );
    const benchLine = items.map(() => benchmarkSecPerQ);

    try {
      new window.Chart(canvas.getContext("2d"), {
        type: "bar",
        data: {
          labels,
          datasets: [
            {
              label: "Time (s)",
              data: values,
              backgroundColor: barColors,
              borderColor: "#0B1D33",
              borderWidth: 1,
            },
            {
              label: `Benchmark (${benchmarkSecPerQ}s)`,
              data: benchLine,
              type: "line",
              borderColor: "#0B1D33",
              borderDash: [5, 4],
              borderWidth: 1.5,
              pointRadius: 0,
              fill: false,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { ticks: { font: { family: "'IBM Plex Mono', monospace", size: 10 }, color: "#5B6472" }, grid: { display: false } },
            y: { beginAtZero: true, ticks: { font: { family: "'IBM Plex Mono', monospace", size: 10 }, color: "#5B6472" }, grid: { color: "#DCE6F0" } },
          },
        },
      });
    } catch {
      const wrap = document.getElementById(`${canvasId}_wrap`);
      if (wrap) {
        wrap.innerHTML = `<div class="h-full flex items-end gap-1.5 px-2 pt-4 pb-1 relative border-b-2 border-ink"><div class="absolute left-0 right-0 border-t-2 border-dashed border-ink pointer-events-none" style="bottom: ${Math.min(95, Math.round((benchmarkSecPerQ / maxTime) * 100))}%;"></div>${fallbackBarsHtml}</div>`;
      }
    }
  } else {
    const wrap = document.getElementById(`${canvasId}_wrap`);
    if (wrap) {
      wrap.innerHTML = `<div class="h-full flex items-end gap-1.5 px-2 pt-4 pb-1 relative border-b-2 border-ink"><div class="absolute left-0 right-0 border-t-2 border-dashed border-ink pointer-events-none" style="bottom: ${Math.min(95, Math.round((benchmarkSecPerQ / maxTime) * 100))}%;"></div>${fallbackBarsHtml}</div>`;
    }
  }
}

/**
 * Render the Stitch Rewards breakdown card (earned XP, newly unlocked badges, level progress bar).
 * Automatically hides when Quiet Mode is enabled or rewards payload is absent.
 */
export function renderRewardsPanel(container, rewards) {
  if (!container) return;
  if (!rewards || rewards.quietMode || !rewards.xpAwarded) {
    container.innerHTML = "";
    container.classList.add("hidden");
    return;
  }

  const level = rewards.levelInfo || {};
  const breakdownItems = Array.isArray(rewards.xpBreakdown?.items) ? rewards.xpBreakdown.items : [];
  const firstNewBadge = Array.isArray(rewards.newBadges) && rewards.newBadges.length > 0
    ? rewards.newBadges[0]
    : null;
  const badgeLabels = {
    first_test: "FIRST TEST",
    speedster: "SPEEDSTER",
    first_revision: "REVISION HERO",
    night_owl: "NIGHT OWL",
    streak_7: "4-WEEKEND STREAK",
    mistake_slayer: "MISTAKE SLAYER",
    weak_conqueror: "WEAK CONQUEROR",
    accuracy_90: "90% CLUB",
  };
  const streakCount = Math.max(0, Number(rewards.streak) || 0);
  const streakLabel = `Weekend streak: ${streakCount}`;

  container.classList.remove("hidden");
  container.innerHTML = `
    <article class="bg-white border-2 border-ink p-lg paper-card-shadow flex flex-col gap-md mt-6">
      <div class="flex flex-wrap items-center justify-between gap-sm">
        <div class="flex items-center gap-xs">
          <span class="material-symbols-outlined text-amber text-headline-md" style="font-variation-settings: 'FILL' 1;" aria-hidden="true">star</span>
          <h3 class="font-display text-headline-md text-ink font-bold tabular-nums">+${Number(rewards.xpAwarded)} XP earned</h3>
        </div>
        <div class="flex items-center gap-xs">
          ${
            firstNewBadge
              ? `<span class="stamp-badge bg-amber text-ink border-2 border-ink px-sm py-xs font-label text-[11px] uppercase font-bold">${escapeHtml(badgeLabels[firstNewBadge] || firstNewBadge.toUpperCase())}</span>`
              : ""
          }
          <span class="px-sm py-xs border border-ink bg-paper text-ink font-label text-[11px] uppercase font-bold inline-flex items-center gap-1">
            <span class="material-symbols-outlined text-examred text-[15px] ${rewards.streakGrew ? "motion-flame" : ""}" style="font-variation-settings: 'FILL' 1;" aria-hidden="true">local_fire_department</span>
            <span>${escapeHtml(streakLabel)}</span>
          </span>
        </div>
      </div>

      ${
        breakdownItems.length
          ? `<div class="flex flex-col gap-xs border-t border-b border-gridline py-sm">
              ${breakdownItems
                .map(
                  (it) => `<div class="flex justify-between font-label text-xs text-graphite">
                    <span>${escapeHtml(it.label)}</span>
                    <span class="tabular-nums font-semibold">+${Number(it.xp) || 0} XP</span>
                  </div>`
                )
                .join("")}
            </div>`
          : ""
      }

      <div class="flex flex-col gap-xs">
        <div class="flex justify-between font-label text-xs text-ink font-semibold">
          <span>Level ${level.level || 1}: ${escapeHtml(level.levelTitle || "First Page")}</span>
          <span class="tabular-nums">${Number(level.xpTotal || 0).toLocaleString()} / ${Number(level.nextLevelXp || 100).toLocaleString()} XP</span>
        </div>
        <div class="w-full h-3 bg-paper border border-ink overflow-hidden">
          <div class="h-full bg-amber border-r border-ink transition-all duration-700" style="width: ${Math.max(4, Math.min(100, Number(level.progressPct) || 0))}%;"></div>
        </div>
      </div>
    </article>`;
}

/**
 * Shared exam runtime helper: adds Last-5-Min urgent banner and floating Question Palette sheet with Submit.
 */
export function createExamRuntimeUI({
  timerDisplayEl,
  submitBtnEl,
  getTotal,
  isAnswered,
  isFlagged,
  onSubmit,
} = {}) {
  if (!timerDisplayEl || !submitBtnEl || typeof document === "undefined") {
    return { updateUrgency() {}, refreshPalette() {}, closePalette() {} };
  }

  const timerBar = timerDisplayEl.closest(".sticky") || timerDisplayEl.parentElement;

  let banner = document.getElementById("examLast5Banner");
  if (!banner && timerBar && timerBar.parentElement) {
    banner = document.createElement("div");
    banner.id = "examLast5Banner";
    banner.className = "hidden no-print mb-4 border-2 border-examred bg-examred text-paper px-4 py-2 font-mono text-xs uppercase font-bold flex items-center justify-between gap-2";
    banner.innerHTML = `<span>LAST 5 MINUTES &mdash; Wrap up &amp; check flagged questions</span><span class="text-[11px]">SUBMIT READY</span>`;
    timerBar.insertAdjacentElement("afterend", banner);
  }

  let paletteBtn = document.getElementById("examPaletteToggleBtn");
  if (!paletteBtn && submitBtnEl.parentElement) {
    paletteBtn = document.createElement("button");
    paletteBtn.id = "examPaletteToggleBtn";
    paletteBtn.type = "button";
    paletteBtn.className = "px-3 py-2 border-2 border-ink bg-paper font-mono text-xs font-bold text-ink hover:bg-ink hover:text-paper transition-colors cursor-pointer";
    paletteBtn.textContent = "PALETTE";
    submitBtnEl.insertAdjacentElement("beforebegin", paletteBtn);
  }

  let sheet = document.getElementById("examPaletteSheet");
  if (!sheet) {
    sheet = document.createElement("div");
    sheet.id = "examPaletteSheet";
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.setAttribute("aria-labelledby", "examPaletteTitle");
    sheet.className = "hidden fixed inset-0 z-50 bg-ink/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 no-print";
    sheet.innerHTML = `
      <div class="bg-paper border-2 border-ink w-full sm:max-w-lg p-5 paper-card-shadow space-y-4 max-h-[85vh] flex flex-col">
        <div class="flex items-center justify-between border-b-2 border-ink pb-3">
          <div>
            <span class="font-mono text-[10px] text-pencil uppercase block">QUESTION NAVIGATOR</span>
            <h3 id="examPaletteTitle" class="font-display text-lg font-bold text-ink">Question Palette</h3>
          </div>
          <button type="button" id="closeExamPaletteBtn" class="hit-target-24 font-mono text-xs font-bold text-examred hover:underline uppercase cursor-pointer">CLOSE [ESC]</button>
        </div>
        <div class="flex flex-wrap gap-3 font-mono text-[11px] text-pencil">
          <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 bg-ink inline-block border border-ink"></span> Answered</span>
          <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 bg-white inline-block border-2 border-amber"></span> Flagged</span>
          <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 bg-white inline-block border border-gridline"></span> Unanswered</span>
        </div>
        <div id="examPaletteGrid" class="grid grid-cols-6 sm:grid-cols-8 gap-2 overflow-y-auto py-1"></div>
        <div class="border-t-2 border-ink pt-3 flex items-center justify-between gap-3">
          <span id="examPaletteCounts" class="font-mono text-xs text-ink font-semibold">0 answered</span>
          <button type="button" id="paletteSubmitBtn" class="px-4 py-2 border-2 border-examred bg-examred text-white font-display font-bold text-xs uppercase cursor-pointer hover:bg-ink hover:border-ink">SUBMIT TEST</button>
        </div>
      </div>`;
    document.body.appendChild(sheet);

    const hidePalette = () => {
      sheet.classList.add("hidden");
      paletteBtn?.focus?.();
    };

    sheet.addEventListener("click", (e) => {
      if (e.target === sheet) hidePalette();
    });
    sheet.querySelector("#closeExamPaletteBtn")?.addEventListener("click", hidePalette);
    sheet.querySelector("#paletteSubmitBtn")?.addEventListener("click", () => {
      sheet.classList.add("hidden");
      if (typeof onSubmit === "function") onSubmit();
    });

    if (!document.body.dataset.examKeyNavBound) {
      document.body.dataset.examKeyNavBound = "1";
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !sheet.classList.contains("hidden")) {
          e.preventDefault();
          hidePalette();
          return;
        }
        const tag = (document.activeElement?.tagName || "").toLowerCase();
        const isTyping = tag === "input" || tag === "textarea" || tag === "select";
        if (!isTyping && (e.key === "p" || e.key === "P") && paletteBtn && !paletteBtn.closest(".hidden")) {
          const paperVisible = !document.getElementById("outputSection")?.classList.contains("hidden");
          if (paperVisible) {
            e.preventDefault();
            if (sheet.classList.contains("hidden")) paletteBtn.click();
            else hidePalette();
          }
        }
      });
    }
  }

  const refreshPalette = () => {
    const total = Number(getTotal?.()) || 0;
    let answeredCount = 0;
    const grid = sheet.querySelector("#examPaletteGrid");
    if (!grid) return;

    const tiles = [];
    for (let i = 0; i < total; i++) {
      const ans = Boolean(isAnswered?.(i));
      const flag = Boolean(isFlagged?.(i));
      if (ans) answeredCount += 1;

      const cls = ans
        ? "bg-ink text-paper border-ink"
        : "bg-white text-ink border-control-aa hover:border-ink";
      const flagDot = flag
        ? '<span class="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber border border-ink"></span>'
        : "";
      tiles.push(
        `<button type="button" data-jump-idx="${i}" class="relative h-10 border-2 ${flag ? "border-amber" : ""} ${cls} font-mono text-xs font-bold flex items-center justify-center cursor-pointer">${i + 1}${flagDot}</button>`
      );
    }
    grid.innerHTML = tiles.join("");
    grid.querySelectorAll("button[data-jump-idx]").forEach((b) => {
      b.addEventListener("click", () => {
        const idx = Number(b.dataset.jumpIdx);
        sheet.classList.add("hidden");
        const card = document.getElementById(`qCard_${idx}`);
        card?.scrollIntoView({ behavior: "smooth", block: "center" });
        card?.querySelector("input, button, [tabindex]")?.focus?.({ preventScroll: true });
      });
    });

    const countsEl = sheet.querySelector("#examPaletteCounts");
    if (countsEl) countsEl.textContent = `${answeredCount} / ${total} answered`;
    if (paletteBtn) paletteBtn.textContent = `PALETTE (${answeredCount}/${total})`;
  };

  if (paletteBtn && !paletteBtn.dataset.bound) {
    paletteBtn.dataset.bound = "1";
    paletteBtn.addEventListener("click", () => {
      refreshPalette();
      sheet.classList.remove("hidden");
      const firstFocus = sheet.querySelector("#closeExamPaletteBtn") || sheet.querySelector("button");
      firstFocus?.focus?.();
    });
  }

  if (!sheet.dataset.focusTrapBound) {
    sheet.dataset.focusTrapBound = "1";
    sheet.addEventListener("keydown", (e) => {
      if (e.key !== "Tab" || sheet.classList.contains("hidden")) return;
      const focusables = [...sheet.querySelectorAll('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')];
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
  }

  return {
    refreshPalette,
    closePalette() {
      sheet.classList.add("hidden");
    },
    updateUrgency(secLeft, active) {
      const urgent = Boolean(active) && Number(secLeft) > 0 && Number(secLeft) <= 300;
      timerDisplayEl.classList.toggle("timer-warning", urgent);
      if (banner) banner.classList.toggle("hidden", !urgent);
    },
  };
}

/**
 * Wall-clock anchored exam countdown timer (immune to background-tab setInterval throttling).
 */
export function createWallClockTimer({ onTick = () => {}, onExpire = () => {}, nowFn = Date.now } = {}) {
  let intervalId = null;
  let endAtMs = 0;
  let pausedRemainingSec = 0;
  let running = false;

  const computeRemaining = () => {
    if (!running) return pausedRemainingSec;
    return Math.max(0, Math.ceil((endAtMs - nowFn()) / 1000));
  };

  const step = () => {
    const rem = computeRemaining();
    onTick(rem);
    if (rem <= 0 && running) {
      stop();
      onExpire();
    }
  };

  const stop = () => {
    if (intervalId) clearInterval(intervalId);
    intervalId = null;
    running = false;
  };

  const start = (seconds) => {
    stop();
    const clean = Math.max(0, Math.round(Number(seconds) || 0));
    pausedRemainingSec = clean;
    endAtMs = nowFn() + clean * 1000;
    running = true;
    onTick(clean);
    intervalId = setInterval(step, 500);
  };

  const pause = () => {
    if (!running) return pausedRemainingSec;
    pausedRemainingSec = computeRemaining();
    stop();
    return pausedRemainingSec;
  };

  const resume = () => {
    if (running || pausedRemainingSec <= 0) return;
    endAtMs = nowFn() + pausedRemainingSec * 1000;
    running = true;
    intervalId = setInterval(step, 500);
    step();
  };

  return {
    start,
    pause,
    resume,
    stop,
    getRemainingSec: computeRemaining,
  };
}

export function saveExamDraft(storageKey, draft) {
  try {
    if (typeof sessionStorage !== "undefined" && storageKey && draft) {
      sessionStorage.setItem(storageKey, JSON.stringify(draft));
    }
  } catch {}
}

export function clearExamDraft(storageKey) {
  try {
    if (typeof sessionStorage !== "undefined" && storageKey) {
      sessionStorage.removeItem(storageKey);
    }
  } catch {}
}

const RESULT_PROCESSING_MODAL_ID = "paperResultProcessingModal";
let resultProcessingState = null;

/**
 * Show a non-dismissible, accessible "Processing Your Result" modal while submission/grading runs.
 * Uses only pre-compiled Tailwind classes + css/paper.css dark mode rules and a solid ink scrim (no backdrop-blur).
 */
export function showResultProcessingModal({
  kicker = "EVALUATING PAPER",
  title = "Processing Your Result",
  statusText = "Please wait while we check your answers and prepare your scorecard.",
  noteText = "Do not close or refresh this tab.",
} = {}) {
  if (typeof document === "undefined") {
    return {
      update() {},
      close() {},
      getElapsedMs: () => 0,
    };
  }

  if (resultProcessingState && document.contains(resultProcessingState.overlay)) {
    updateResultProcessingModal(statusText);
    return {
      update: updateResultProcessingModal,
      close: hideResultProcessingModal,
      getElapsedMs: () => Date.now() - resultProcessingState.startedAtMs,
    };
  }

  document.getElementById(RESULT_PROCESSING_MODAL_ID)?.remove();

  const overlay = document.createElement("div");
  overlay.id = RESULT_PROCESSING_MODAL_ID;
  overlay.className = "fixed inset-0 z-[70] bg-ink/80 flex items-center justify-center p-lg";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", `${RESULT_PROCESSING_MODAL_ID}Title`);
  overlay.setAttribute("aria-describedby", `${RESULT_PROCESSING_MODAL_ID}Desc`);

  overlay.innerHTML = `
    <div id="${RESULT_PROCESSING_MODAL_ID}Card" tabindex="-1" class="bg-paper border-2 border-ink paper-card-shadow max-w-sm w-full p-6 sm:p-8 text-center space-y-4 text-ink">
      <div class="flex justify-center">
        <span class="inline-flex items-center gap-2 font-label text-[10px] font-bold uppercase tracking-widest px-2 py-0.5 border border-ink bg-white text-ink">
          <span class="material-symbols-outlined text-[14px]" aria-hidden="true">hourglass_bottom</span>
          <span>${escapeHtml(kicker)}</span>
        </span>
      </div>
      <div class="flex items-center justify-center text-ink" aria-hidden="true">
        <span class="inline-block w-10 h-10 border-4 border-current border-t-transparent rounded-full animate-spin"></span>
      </div>
      <div class="space-y-2">
        <h2 id="${RESULT_PROCESSING_MODAL_ID}Title" class="font-display font-bold text-2xl text-ink">${escapeHtml(title)}</h2>
        <p id="${RESULT_PROCESSING_MODAL_ID}Desc" aria-live="polite" class="font-body text-sm text-graphite leading-relaxed">${escapeHtml(statusText)}</p>
      </div>
      <p class="font-label text-[11px] text-pencil border-t border-gridline pt-3">${escapeHtml(noteText)}</p>
    </div>`;

  const card = overlay.querySelector(`#${RESULT_PROCESSING_MODAL_ID}Card`);
  const descEl = overlay.querySelector(`#${RESULT_PROCESSING_MODAL_ID}Desc`);

  const prevBodyOverflow = document.body ? document.body.style.overflow : "";
  const prevHtmlOverflow = document.documentElement ? document.documentElement.style.overflow : "";
  if (document.body) document.body.style.overflow = "hidden";
  if (document.documentElement) document.documentElement.style.overflow = "hidden";

  const onKeyDown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      card?.focus?.({ preventScroll: true });
    }
  };

  const onBackdropClick = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };

  document.addEventListener("keydown", onKeyDown, true);
  overlay.addEventListener("click", onBackdropClick);
  document.body.appendChild(overlay);

  const startedAtMs = Date.now();
  resultProcessingState = {
    overlay,
    descEl,
    prevBodyOverflow,
    prevHtmlOverflow,
    onKeyDown,
    onBackdropClick,
    startedAtMs,
  };

  card?.focus?.({ preventScroll: true });

  return {
    update: updateResultProcessingModal,
    close: hideResultProcessingModal,
    getElapsedMs: () => Date.now() - startedAtMs,
  };
}

/**
 * Update the live status line inside the currently open Result Processing modal.
 */
export function updateResultProcessingModal(text) {
  if (!resultProcessingState?.descEl || typeof text !== "string") return;
  resultProcessingState.descEl.textContent = text;
}

/**
 * Close and remove the Result Processing modal and reliably restore background scroll.
 */
export function hideResultProcessingModal() {
  if (typeof document === "undefined") return;
  const st = resultProcessingState;
  resultProcessingState = null;

  if (st) {
    document.removeEventListener("keydown", st.onKeyDown, true);
    st.overlay.removeEventListener("click", st.onBackdropClick);
    if (document.body) document.body.style.overflow = st.prevBodyOverflow;
    if (document.documentElement) document.documentElement.style.overflow = st.prevHtmlOverflow;
    st.overlay.remove();
  } else {
    const stray = document.getElementById(RESULT_PROCESSING_MODAL_ID);
    if (stray) stray.remove();
  }
}
