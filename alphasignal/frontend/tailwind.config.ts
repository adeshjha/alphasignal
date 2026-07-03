import type { Config } from 'tailwindcss';

// Design system: trading-desk aesthetic — dense, dark, monospace numerics.
// See README "Design system" section for the rationale.
const config: Config = {
  content: ['./app/**/*.{ts,tsx}', './components/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        background: '#0A0E12',
        surface: '#12181F',
        surfaceHover: '#1A222B',
        border: '#232C36',
        buy: '#00D68F',
        sell: '#FF4757',
        accent: '#4C9EFF',
        textPrimary: '#E6EAF0',
        textMuted: '#7A8794',
      },
      fontFamily: {
        mono: ['"JetBrains Mono"', '"IBM Plex Mono"', 'monospace'],
        sans: ['Inter', 'sans-serif'],
      },
    },
  },
  plugins: [],
};

export default config;
