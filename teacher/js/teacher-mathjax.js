/**
 * External MathJax configuration for Teacher Platform pages (strict CSP: zero inline scripts).
 */
window.MathJax = {
  tex: {
    inlineMath: [["$", "$"], ["\\(", "\\)"]],
    displayMath: [["$$", "$$"], ["\\[", "\\]"]],
  },
  svg: {
    fontCache: "global",
  },
};
