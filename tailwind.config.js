/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: ['./src/**/*.html', './assets/js/**/*.js', './scripts/**/*.js'],
  theme: {
    extend: {
      fontFamily: {
        sans: [
          'ui-sans-serif',
          'system-ui',
          '-apple-system',
          'Segoe UI',
          'Roboto',
          'Noto Sans',
          'Noto Sans Devanagari',
          'Noto Sans Arabic',
          'Segoe UI Arabic',
          'Helvetica Neue',
          'Arial',
          'sans-serif',
        ],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      colors: {
        /* The product accent. Teal is chosen against the subject matter: the
           UI draws selection handles directly over photographs of people, so
           the accent must not be confusable with skin tones (which rules out
           amber and orange), with a black redaction bar, or with the
           checkerboard grey. Teal is far from all three and reads as
           "protected" rather than "warning". */
        veil: {
          50: '#effcfa',
          100: '#c9f7ef',
          200: '#94eee0',
          300: '#57ddcd',
          400: '#2cc4b5',
          500: '#13a79b',
          600: '#0c867e',
          700: '#0e6b66',
          800: '#105553',
          900: '#114745',
          950: '#032a2a',
        },
        ink: {
          50: '#f6f7f9',
          100: '#eceef2',
          200: '#d5d9e2',
          300: '#b0b8c9',
          400: '#8591a9',
          500: '#66738e',
          600: '#515c75',
          700: '#424a5e',
          800: '#394050',
          900: '#242936',
          950: '#171a22',
        },
      },
      maxWidth: {
        content: '84rem',
      },
    },
  },
  plugins: [],
};
