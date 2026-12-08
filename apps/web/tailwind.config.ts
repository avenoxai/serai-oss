import type { Config } from "tailwindcss";
import tailwindcssAnimate from "tailwindcss-animate";
import typography from "@tailwindcss/typography";

const config: Config = {
  darkMode: ["class"],
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./lib/**/*.{ts,tsx}"
  ],
  theme: {
    container: {
      center: true,
      padding: "2rem",
      screens: {
        "2xl": "1400px"
      }
    },
    extend: {
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))"
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))"
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))"
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))"
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))"
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))"
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))"
        },
        status: {
          live: "hsl(var(--status-live))",
          idle: "hsl(var(--status-idle))",
          healthy: "hsl(var(--status-healthy))",
          pending: "hsl(var(--status-pending))",
          committed: "hsl(var(--status-committed))"
        },
        risk: {
          read: "hsl(var(--risk-read))",
          write: "hsl(var(--risk-write))",
          external: "hsl(var(--risk-external))",
          destructive: "hsl(var(--risk-destructive))"
        },
        ink: "hsl(var(--foreground))",
        line: "hsl(var(--border))",
        paper: "hsl(var(--background))",
        // Serai brand palette — the caravanserai. Used by the marketing surface (always dark).
        // "a command center lit by caravanserai firelight."
        night: {
          DEFAULT: "#000000",
          raised: "#0A0908",
          deep: "#000000"
        },
        ember: {
          DEFAULT: "#D6852F",
          soft: "#E6A14E",
          deep: "#A85E1E",
          ghost: "#3A1B12"
        },
        parchment: "#EDE6D6",
        sand: "#A89B86",
        ash: "#6E7378",
        oxblood: "#3A1B12",
        stone: "#1A1714"
      },
      fontFamily: {
        sans: ["var(--font-sans)", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "SFMono-Regular", "monospace"],
        serif: ["var(--font-serif)", "Fraunces", "Georgia", "ui-serif", "serif"]
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)"
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" }
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" }
        },
        "pulse-dot": {
          "0%, 100%": { opacity: "1" },
          "50%": { opacity: "0.4" }
        },
        "ember-flicker": {
          "0%, 100%": { opacity: "0.85", transform: "scale(1)" },
          "45%": { opacity: "1", transform: "scale(1.04)" },
          "70%": { opacity: "0.7", transform: "scale(0.99)" }
        },
        marquee: {
          from: { transform: "translateX(0)" },
          to: { transform: "translateX(-50%)" }
        },
        "fade-up": {
          from: { opacity: "0", transform: "translateY(12px)" },
          to: { opacity: "1", transform: "translateY(0)" }
        },
        // Architecture map: dashes marching along the active spine-flow wire. Only ever applied
        // behind `motion-safe:`, so reduced-motion visitors get a still wire.
        "wire-flow": {
          to: { "stroke-dashoffset": "-32" }
        }
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        "pulse-dot": "pulse-dot 2s ease-in-out infinite",
        "ember-flicker": "ember-flicker 4.5s ease-in-out infinite",
        marquee: "marquee 38s linear infinite",
        "fade-up": "fade-up 0.7s cubic-bezier(0.22,1,0.36,1) both",
        "wire-flow": "wire-flow 1.1s linear infinite"
      }
    }
  },
  plugins: [tailwindcssAnimate, typography]
};

export default config;
