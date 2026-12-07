import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./src/**/*.{js,ts,jsx,tsx,mdx}'],
  theme: {
    extend: {
      colors: {
        canvas: 'var(--bg-canvas)',
        surface: 'var(--bg-surface)',
        elevated: 'var(--bg-elevated)',
        hairline: 'var(--border-hairline)',
        strongborder: 'var(--border-strong)',
        ink: 'var(--text-primary)',
        inksecondary: 'var(--text-secondary)',
        inkmuted: 'var(--text-muted)',
        teal: 'var(--accent-teal)',
        amber: 'var(--accent-amber)',
        crimson: 'var(--accent-crimson)',
        cobalt: 'var(--accent-cobalt)'
      },
      fontFamily: {
        sans: ['var(--font-sans)', 'system-ui', 'sans-serif'],
        mono: ['var(--font-mono)', 'ui-monospace', 'monospace']
      }
    }
  },
  plugins: []
};

export default config;
