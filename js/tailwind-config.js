/**
 * Shared Tailwind CDN configuration implementing the Paper AI Stitch design tokens.
 * Loaded before or right after https://cdn.tailwindcss.com on every page.
 */
globalThis.tailwind = globalThis.tailwind || {};
globalThis.tailwind.config = {
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        ink: "#0B1D33",
        paper: "#F7F4EC",
        graphite: "#2B2B2B",
        pencil: "#5B6472",
        gridline: "#DCE6F0",
        examred: "#B23327",
        jeeblue: "#1E4C8A",
        emerald: {
          DEFAULT: "#059669",
          50: "#ECFDF5",
          100: "#D1FAE5",
          500: "#10B981",
          600: "#059669",
          700: "#047857",
        },
        "emerald-tint": "#ECFDF5",
        amber: {
          DEFAULT: "#F59E0B",
          50: "#FFFBEB",
          400: "#FBBF24",
          500: "#F59E0B",
          600: "#D97706",
          700: "#B45309",
        },
        white: "#FFFFFF",
        // Semantic aliases from Stitch tokens
        "light-primary": "#0B1D33",
        "light-on-primary": "#F7F4EC",
        "light-background": "#F7F4EC",
        "light-surface": "#FFFFFF",
        "light-on-surface": "#0B1D33",
        "light-on-surface-muted": "#5B6472",
        "light-border": "#0B1D33",
        "light-grid": "#DCE6F0",
        // Dark mode tokens
        "dark-bg": "#0B131E",
        "dark-card": "#121E2D",
        "dark-border": "#1E2D40",
        "dark-text": "#E2E8F0",
        "dark-muted": "#94A3B8",
        "dark-primary": "#E2E8F0",
        "dark-on-primary": "#0B131E",
        "dark-background": "#0B131E",
        "dark-surface": "#121E2D",
        "dark-on-surface": "#E2E8F0",
        "dark-on-surface-muted": "#94A3B8",
        "dark-grid": "#1E2D40",
      },
      borderRadius: {
        none: "0px",
        DEFAULT: "0px",
        full: "9999px",
      },
      spacing: {
        xs: "4px",
        sm: "8px",
        md: "12px",
        lg: "16px",
        xl: "20px",
        "2xl": "24px",
        "3xl": "32px",
        "grid-step": "28px",
      },
      fontFamily: {
        display: ['"Space Grotesk"', "sans-serif"],
        headline: ['"Space Grotesk"', "sans-serif"],
        title: ['"Space Grotesk"', "sans-serif"],
        serif: ['"Source Serif 4"', "serif"],
        body: ['"Source Serif 4"', "serif"],
        mono: ['"IBM Plex Mono"', "monospace"],
        label: ['"IBM Plex Mono"', "monospace"],
      },
      fontSize: {
        "display-lg": ["36px", { lineHeight: "42px", letterSpacing: "-0.5px", fontWeight: "700" }],
        "display-lg-mobile": ["28px", { lineHeight: "34px", letterSpacing: "-0.5px", fontWeight: "700" }],
        "headline-lg": ["24px", { lineHeight: "30px", letterSpacing: "-0.25px", fontWeight: "700" }],
        "headline-md": ["20px", { lineHeight: "26px", letterSpacing: "-0.2px", fontWeight: "700" }],
        "title-md": ["16px", { lineHeight: "22px", letterSpacing: "0px", fontWeight: "700" }],
        "body-lg": ["18px", { lineHeight: "28px", letterSpacing: "0px", fontWeight: "400" }],
        "body-md": ["16px", { lineHeight: "24px", letterSpacing: "0px", fontWeight: "400" }],
        "label-lg": ["14px", { lineHeight: "20px", letterSpacing: "0.5px", fontWeight: "700" }],
        "label-md": ["12px", { lineHeight: "16px", letterSpacing: "0.8px", fontWeight: "600" }],
        "label-sm": ["11px", { lineHeight: "14px", letterSpacing: "1.2px", fontWeight: "600" }],
      },
      transitionDuration: {
        "button-press": "150ms",
        "card-enter": "240ms",
        "reward-stamp": "450ms",
        "banner-slide": "240ms",
      },
      transitionTimingFunction: {
        "button-press": "ease-out",
        "card-enter": "cubic-bezier(0.2, 0, 0, 1)",
        "reward-stamp": "cubic-bezier(0.34, 1.56, 0.64, 1)",
        "banner-slide": "ease-out",
      },
    },
  },
};

if (typeof module !== "undefined") {
  module.exports = globalThis.tailwind.config;
}
