/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './display.html', './src/**/*.ts'],
  theme: { extend: {
    colors: { canvas: 'var(--canvas)', ink: 'var(--ink)' },
  } },
  plugins: [],
};
