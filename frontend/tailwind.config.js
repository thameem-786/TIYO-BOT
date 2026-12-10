/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx,ts,tsx,html}'],
  darkMode: 'class',
  safelist: [
    'bg-emotion-happy', 'bg-emotion-sad', 'bg-emotion-angry', 'bg-emotion-neutral', 'bg-emotion-love',
    'text-dark-on-primary', 'text-emotion-happy', 'text-emotion-angry',
    'bg-dark-surface-container-lowest',
  ],
  theme: {
    extend: {
      colors: {
        'emotion-happy': '#10B981',
        'emotion-sad': '#60A5FA',
        'emotion-angry': '#EF4444',
        'emotion-neutral': '#94A3B8',
        'emotion-love': '#EC4899',
        'dark-primary': '#89CEFF',
        'dark-on-primary': '#00344D',
        'dark-surface-container-lowest': '#0A0F13',
      },
      fontFamily: {
        display: ['"Space Grotesk"', 'sans-serif'],
        headline: ['"Space Grotesk"', 'sans-serif'],
        body: ['"Ubuntu"', 'sans-serif'],
        mono: ['"Space Mono"', 'monospace'],
        pixel: ['"Press Start 2P"', 'monospace'],
      },
    },
  },
  plugins: [],
};
