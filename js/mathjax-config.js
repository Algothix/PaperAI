// External MathJax 3 configuration for Paper AI Admin Question Bank preview.
// Loaded as an external script (no inline <script>) to preserve strict CSP.
window.MathJax = {
  loader: {
    load: ["[tex]/ams", "[tex]/mhchem", "[tex]/textmacros"],
  },
  tex: {
    inlineMath: [
      ["$", "$"],
      ["\\(", "\\)"],
    ],
    displayMath: [
      ["$$", "$$"],
      ["\\[", "\\]"],
    ],
    processEscapes: true,
    processEnvironments: true,
    packages: {
      "[+]": ["ams", "mhchem", "textmacros"],
    },
  },
  svg: {
    fontCache: "global",
  },
  options: {
    skipHtmlTags: ["script", "noscript", "style", "textarea", "pre", "code"],
  },
  startup: {
    typeset: false,
  },
};
