@"
module.exports = {
  content: ["./*.html", "./js/**/*.js"],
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
        emerald: { DEFAULT: "#059669", 50: "#ECFDF5", 100: "#D1FAE5", 500: "#10B981", 600: "#059669", 700: "#047857" },
        "emerald-tint": "#ECFDF5",
        amber: { DEFAULT: "#F59E0B", 50: "#FFFBEB", 400: "#FBBF24", 500: "#F59E0B", 600: "#D97706", 700: "#B45309" },
        white: "#FFFFFF",
      },
      borderRadius: { none: "0px", DEFAULT: "0px", full: "9999px" },
      spacing: {
        xs: "4px", sm: "8px", md: "12px", lg: "16px",
        xl: "20px", "2xl": "24px", "3xl": "32px", "grid-step": "28px",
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
    },
  },
};
"@ | Set-Content tailwind.config.js
