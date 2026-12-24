/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './display.html', './src/**/*.ts'],
  theme: { extend: {
    colors: { canvas: 'var(--canvas)', panel: 'var(--panel)', inset: 'var(--inset)', ink: 'var(--ink)', muted: 'var(--muted)', line: 'var(--line)', accent: 'var(--accent)' },
  } },
  plugins: [],
};
