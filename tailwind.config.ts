import { Config } from 'tailwindcss';

import customColors from './src/utils/colors';

// Network-conditional branding: driven by MIDEN_NETWORK env variable (default: testnet)
const isDevnet = process.env.MIDEN_NETWORK === 'devnet';

// The brand ramp reads CSS variables (main.css) so testnet can turn it blue at runtime; a devnet build keeps its fixed slate.
const brand = (devnet: string, name: string) => (isDevnet ? devnet : `var(--${name})`);

const primaryPalette = {
  50: brand('#EEF1F4', 'primary-50'),
  500: brand('#7286A0', 'primary-500'),
  600: brand('#5A6B80', 'primary-600')
};

const successGreen = '#90BA89';

export default {
  darkMode: 'class',
  content: ['./public/**/*.{html,js,mjs}', './src/**/*.{js,jsx,ts,tsx}'],
  theme: {
    // Custom colors (overrides Tailwind defaults)
    colors: (() => {
      const baseColors = {
        transparent: 'transparent',
        current: 'currentColor',
        black: 'var(--color-text-primary)',
        white: 'var(--color-surface)',
        'pure-black': '#000000',
        'pure-white': '#FFFFFF',
        'surface-solid': 'var(--color-surface-solid)',
        'input-bg': 'var(--color-input-bg)',
        'border-light': 'var(--color-border-light)',
        'text-muted': 'var(--color-text-muted)',
        'border-subtle': 'var(--color-border-subtle)',
        gray: {
          DEFAULT: 'var(--text-gray)',
          100: 'var(--color-hover-bg)',
          200: '#59657C',
          250: '#484848',
          300: '#E0D9D6',
          400: '#737373',
          500: '#818181',
          600: '#CBCBCB',
          700: '#E9EBEF',
          800: '#818898',
          900: '#F8F9FA'
        },
        yellow: {
          100: '#fffff0',
          200: '#fefcbf',
          300: '#faf089',
          400: '#f6e05e',
          500: '#FFEFD2',
          600: '#d69e2e',
          700: '#b7791f',
          800: '#975a16',
          900: '#744210'
        },
        blue: {
          100: '#E2E7FD',
          200: '#BFCBFF',
          300: '#ECF5FF',
          400: primaryPalette[500],
          500: '#4299e1',
          600: '#3182ce',
          700: primaryPalette[600],
          800: '#2c5282',
          900: '#2a4365'
        },
        orange: isDevnet
          ? {
              50: '#EEF1F4',
              100: '#DDE4EB',
              200: '#C5D0DC',
              300: '#ADBCCD',
              400: '#96A8BE',
              500: '#7F95AD',
              600: '#6B809A',
              700: '#576B82',
              800: '#44566A',
              900: '#3A4857',
              950: '#7286A0'
            }
          : {
              // Testnet ramp regenerated around app brand #E77537.
              50: '#FFF3EC',
              100: '#FCE3D6',
              200: '#F7C8B1',
              300: '#F1A47E',
              400: '#EC8754',
              500: '#E77537',
              600: '#C95A21',
              700: '#9F4518',
              800: '#7D3616',
              900: '#652D15',
              950: '#381508'
            },
        logoOrange: isDevnet
          ? {
              200: '#8A9DB5',
              300: '#C5D0DC',
              400: '#7F95AD',
              500: '#7286A0',
              700: '#4E5F73'
            }
          : {
              200: '#F1A47E',
              300: '#F7C8B1',
              400: '#E77537',
              500: '#E77537',
              700: '#9F4518'
            },
        // Brand colors
        'primary-white': '#fcfaf7',
        'primary-orange': brand('#8A9DB5', 'primary-orange'),
        'primary-orange-disabled': brand('#7F95AD', 'primary-orange-disabled'),
        // Disabled primary button: the brand color at 40% over the page
        // background, pre-blended to a solid so it matches the palette's
        // opaque fills (light over #fbfbfb, dark over #191919).
        'primary-disabled': {
          DEFAULT: brand('#C4CCD7', 'primary-disabled'),
          dark: brand('#3D454F', 'primary-disabled-dark')
        },
        'primary-orange-light': brand('#C5D0DC', 'primary-orange-light'),
        'primary-orange-dark': brand('#4E5F73', 'primary-orange-dark'),
        'primary-orange-lighter': brand('#EEF1F4', 'primary-orange-lighter'),
        'primary-orange-darker': brand('#3A4857', 'primary-orange-darker'),
        'primary-gray': '#656565',
        'title-ink': 'var(--ds-title-ink)',
        'scheme-wash-ink': 'var(--scheme-wash-ink)',
        'border-card': 'var(--color-border)',
        'border-faint': '#BABABA33',
        'chip-bg': 'var(--color-chip-bg)',
        'pill-active': isDevnet ? '#6878A0' : '#E77537',
        'accent-orange': isDevnet ? '#5E7090' : '#E77537',
        'app-bg': 'var(--color-app-bg)',
        'send-blue': '#024073',
        'receive-green': successGreen,
        // Design system tokens (Foundations + Typography) — semantic namespace.
        // Light/dark values resolve from CSS vars in src/main.css.
        'accent-primary': 'var(--accent-primary)',
        'accent-primary-hover': 'var(--accent-primary-hover)',
        'action-overview': 'var(--action-overview)',
        'action-send': 'var(--action-send)',
        'action-send-tint': 'var(--action-send-tint)',
        'action-send-ink': 'var(--action-send-ink)',
        'action-receive': 'var(--action-receive)',
        'action-receive-tint': 'var(--action-receive-tint)',
        'action-receive-ink': 'var(--action-receive-ink)',
        'action-earn': 'var(--action-earn)',
        'action-earn-tint': 'var(--action-earn-tint)',
        'action-earn-ink': 'var(--action-earn-ink)',
        'action-swap': 'var(--action-swap)',
        'action-swap-tint': 'var(--action-swap-tint)',
        'action-swap-ink': 'var(--action-swap-ink)',
        'action-perps': 'var(--action-perps)',
        'action-perps-tint': 'var(--action-perps-tint)',
        'action-perps-ink': 'var(--action-perps-ink)',
        'action-predictions': 'var(--action-predictions)',
        'action-predictions-tint': 'var(--action-predictions-tint)',
        'action-predictions-ink': 'var(--action-predictions-ink)',
        'action-packet': 'var(--action-packet)',
        'action-packet-tint': 'var(--action-packet-tint)',
        'action-packet-ink': 'var(--action-packet-ink)',
        'action-borrow': 'var(--action-borrow)',
        'action-borrow-tint': 'var(--action-borrow-tint)',
        'action-borrow-ink': 'var(--action-borrow-ink)',
        'accent-send': 'var(--accent-send)',
        'accent-send-tint': 'var(--accent-send-tint)',
        'accent-send-ink': 'var(--accent-send-ink)',
        'accent-receive': 'var(--accent-receive)',
        'accent-receive-tint': 'var(--accent-receive-tint)',
        'accent-receive-ink': 'var(--accent-receive-ink)',
        'accent-earn': 'var(--accent-earn)',
        'accent-earn-tint': 'var(--accent-earn-tint)',
        'accent-earn-ink': 'var(--accent-earn-ink)',
        'accent-swap': 'var(--accent-swap)',
        'accent-swap-tint': 'var(--accent-swap-tint)',
        'accent-swap-ink': 'var(--accent-swap-ink)',
        'accent-perps': 'var(--accent-perps)',
        'accent-perps-tint': 'var(--accent-perps-tint)',
        'accent-perps-ink': 'var(--accent-perps-ink)',
        'accent-predictions': 'var(--accent-predictions)',
        'accent-predictions-tint': 'var(--accent-predictions-tint)',
        'accent-predictions-ink': 'var(--accent-predictions-ink)',
        'accent-packet': 'var(--accent-packet)',
        'accent-packet-tint': 'var(--accent-packet-tint)',
        'accent-packet-ink': 'var(--accent-packet-ink)',
        'accent-borrow': 'var(--accent-borrow)',
        'accent-borrow-tint': 'var(--accent-borrow-tint)',
        'accent-borrow-ink': 'var(--accent-borrow-ink)',
        'accent-borrow-on': 'var(--accent-borrow-on)',
        'tx-borrow': 'var(--tx-borrow)',
        'accent-brand-on': 'var(--accent-brand-on)',
        'accent-send-on': 'var(--accent-send-on)',
        'accent-receive-on': 'var(--accent-receive-on)',
        'accent-earn-on': 'var(--accent-earn-on)',
        'accent-swap-on': 'var(--accent-swap-on)',
        'accent-perps-on': 'var(--accent-perps-on)',
        'accent-predictions-on': 'var(--accent-predictions-on)',
        'accent-packet-on': 'var(--accent-packet-on)',
        'packet-paper-ink': 'var(--packet-paper-ink)',
        'tx-packet': 'var(--tx-packet)',
        'predictions-yes-bg': 'var(--predictions-yes-bg)',
        'predictions-yes-on': 'var(--predictions-yes-on)',
        'predictions-no-bg': 'var(--predictions-no-bg)',
        'predictions-no-on': 'var(--predictions-no-on)',
        'network-miden-tint': 'var(--network-miden-tint)',
        'network-miden-border': 'var(--network-miden-border)',
        'network-miden-text': 'var(--network-miden-text)',
        'network-ethereum-tint': 'var(--network-ethereum-tint)',
        'network-ethereum-border': 'var(--network-ethereum-border)',
        'network-ethereum-text': 'var(--network-ethereum-text)',
        'text-primary-token': 'var(--text-primary)',
        'text-secondary-token': 'var(--text-secondary)',
        'text-tertiary-token': 'var(--text-tertiary)',
        'text-on-accent': 'var(--text-on-accent)',
        'surface-page': 'var(--surface-page)',
        'surface-inactive': 'var(--surface-inactive)',
        'gray-secondary': 'var(--text-gray-secondary)',
        'placeholder-gray': 'var(--text-placeholder)',
        'status-positive': `var(--status-positive, ${successGreen})`,
        'status-pending': 'var(--status-pending)',
        'status-negative': 'var(--status-negative)',
        'tx-received': 'var(--tx-received)',
        'tx-sent': 'var(--tx-sent)',
        'tx-swap': 'var(--tx-swap)',
        'tx-earn': 'var(--tx-earn)',
        'tx-perps': 'var(--tx-perps)',
        'tx-predictions': 'var(--tx-predictions)',
        'tx-faucet': 'var(--tx-faucet)',
        'tx-other': 'var(--tx-other)',
        'tx-bridge': 'var(--tx-bridge)',
        'rule-default': 'var(--rule-default)',
        'rule-strong': 'var(--rule-strong)',
        // Design system, direction B. See skills/miden-wallet-frontend/references/design-system.md.
        page: 'var(--ds-page)',
        'launcher-fill': 'var(--ds-launcher-fill)',
        'launcher-ink': 'var(--ds-launcher-ink)',
        /* The dim behind a sheet or an overlay — one value in both themes, no blur. */
        scrim: 'var(--ds-scrim)',
        fill: 'var(--ds-fill)',
        'fill-pressed': 'var(--ds-fill-pressed)',
        // The top action bar's strip, a hair off `page` so the bar reads as its own band.
        'action-bar': 'var(--ds-action-bar)',
        // The figures' boxes on a token's page, quieter than `fill`.
        metric: 'var(--ds-metric)',
        hairline: 'var(--ds-hairline)',
        // The outline of a key that stands on a ledge.
        'ledge-edge': 'var(--ds-ledge-edge)',
        raised: 'var(--ds-raised)',
        // The Bread button's face, the app icon's background.
        'bread-face': 'var(--ds-bread-face)',
        well: 'var(--ds-well)',
        'lens-raised': 'var(--ds-lens-raised)',
        'lens-muted': 'var(--ds-lens-muted)',
        ink: 'var(--ds-ink)',
        'back-glyph': 'var(--ds-back-glyph)',
        muted: 'var(--ds-muted)',
        'accent-tint': 'var(--ds-accent-tint)',
        'accent-tint-ink': 'var(--ds-accent-tint-ink)',
        'positive-ink': 'var(--ds-positive-ink)',
        'pending-ink': 'var(--ds-pending-ink)',
        'negative-ink': 'var(--ds-negative-ink)',
        'positive-tint': 'var(--ds-positive-tint)',
        'pending-tint': 'var(--ds-pending-tint)',
        'negative-tint': 'var(--ds-negative-tint)',
        'positive-tint-ink': 'var(--ds-positive-tint-ink)',
        'pending-tint-ink': 'var(--ds-pending-tint-ink)',
        'negative-tint-ink': 'var(--ds-negative-tint-ink)',
        notification: 'var(--ds-notification)',
        'tier-starter-tint': 'var(--tier-starter-tint)',
        'tier-starter-ink': 'var(--tier-starter-ink)',
        'tier-starter-accent': 'var(--tier-starter-accent)',
        'tier-bronze-tint': 'var(--tier-bronze-tint)',
        'tier-bronze-ink': 'var(--tier-bronze-ink)',
        'tier-bronze-accent': 'var(--tier-bronze-accent)',
        'tier-silver-tint': 'var(--tier-silver-tint)',
        'tier-silver-ink': 'var(--tier-silver-ink)',
        'tier-silver-accent': 'var(--tier-silver-accent)',
        'tier-gold-tint': 'var(--tier-gold-tint)',
        'tier-gold-ink': 'var(--tier-gold-ink)',
        'tier-gold-accent': 'var(--tier-gold-accent)',
        'tier-obsidian-tint': 'var(--tier-obsidian-tint)',
        'tier-obsidian-ink': 'var(--tier-obsidian-ink)',
        'tier-obsidian-accent': 'var(--tier-obsidian-accent)',
        'rewards-streak-tint': 'var(--rewards-streak-tint)',
        'rewards-streak-ink': 'var(--rewards-streak-ink)',
        'border-button': 'var(--color-border-button)',
        // Balance card surface — signature royal blue, distinct from system surfaces.
        'surface-balance': 'var(--surface-balance)',
        'surface-balance-fg': 'var(--surface-balance-fg)',
        'surface-balance-positive': 'var(--surface-balance-positive)',
        'surface-balance-handle': 'var(--surface-balance-handle)',
        'surface-balance-pill': 'var(--surface-balance-pill)',
        'surface-balance-footer': 'var(--surface-balance-footer)',
        // Balance-card color options (AccountsDrawer picker swatches).
        'card-slate': 'var(--card-slate)',
        'card-orange': 'var(--card-orange)',
        'card-blue': 'var(--card-blue)',
        'card-green': 'var(--card-green)',
        'card-purple': 'var(--card-purple)',
        ...customColors,
        // Override primary from customColors with network-conditional values
        primary: primaryPalette
      };
      return baseColors;
    })(),

    fontFamily: {
      // The whole app is set in Allo; Nunito covers the scripts Allo lacks, Inter last.
      sans: ['Allo', 'Nunito', 'Inter'],
      serif: ['Allo', 'Nunito', 'Inter'],
      mono: ['Allo', 'Nunito', 'Inter'],
      inter: ['Allo', 'Nunito', 'Inter']
    },

    extend: {
      // Custom shadows
      backgroundImage: {
        // The balance card's top-left light, over the card's own color.
        'balance-glow': 'var(--surface-balance-glow)',
        'balance-etch': 'var(--surface-balance-etch)',
        'balance-sheen': 'var(--surface-balance-sheen)',
        'balance-brushed': 'var(--surface-balance-brushed)',
        'balance-frost': 'var(--surface-balance-frost)',
        'balance-grain': 'var(--surface-balance-grain)',
        // The chunky key's gloss, over its page color.
        'chunky-gloss': 'var(--ds-chunky-gloss)'
      },
      boxShadow: {
        'xs-white': '0 0 0 1px rgba(255, 255, 255, 0.05)',
        'top-light': '0 -1px 2px 0 rgba(0, 0, 0, 0.1)',
        // Design system elevation: a raised, clicky bubble (the tab bars' active pill) and its pressed
        // state; theme-aware through the CSS vars.
        raised: 'var(--ds-shadow-raised)',
        'raised-pressed': 'var(--ds-shadow-raised-pressed)',
        // A soft white button with rounded sides, for what floats over the page, and its pressed state.
        soft: 'var(--ds-shadow-soft)',
        'soft-pressed': 'var(--ds-shadow-soft-pressed)',
        // A white key on a 2px ledge, and the same key pressed down onto it.
        ledge: 'var(--ds-shadow-ledge)',
        'ledge-pressed': 'var(--ds-shadow-ledge-pressed)',
        // A chunky key that stands on a solid edge and sinks onto it when pressed.
        chunky: 'var(--ds-shadow-chunky)',
        'chunky-pressed': 'var(--ds-shadow-chunky-pressed)',
        'chunky-accent': 'var(--ds-shadow-chunky-accent)',
        'chunky-accent-pressed': 'var(--ds-shadow-chunky-accent-pressed)',
        // The balance card: lifted off the page, and the outline and ledge drawn over its colour.
        balance: 'var(--ds-shadow-balance)',
        'balance-ledge': 'var(--ds-shadow-balance-ledge)',
        well: 'var(--ds-shadow-well)',
        lens: 'var(--ds-shadow-lens)',
        'lens-pressed': 'var(--ds-shadow-lens-pressed)',
        outline: isDevnet ? '0 0 0 3px rgba(114, 134, 160, 0.5)' : '0 0 0 3px rgba(231, 117, 55, 0.5)'
      },
      // Custom border radius
      borderRadius: {
        // Only the tilted Explore art uses it; cards are 16px (`rounded-2xl`) and controls full pills.
        '4xl': '2rem',
        // Design system semantic radii (Foundations · Radius)
        'sm-token': 'var(--radius-sm)',
        'md-token': 'var(--radius-md-token)',
        'lg-token': 'var(--radius-lg-token)'
      },
      // Custom stroke color
      stroke: {
        orange: '#ED8936'
      },
      transitionTimingFunction: {
        hover: 'cubic-bezier(0.25, 0.1, 0.25, 1)' // CSS `ease` — hover/color feedback
      },
      // Custom animation
      animation: {
        'gradient-wave': 'gradient-wave 2s ease-in-out infinite'
      },
      keyframes: {
        'gradient-wave': {
          '0%': { backgroundPosition: '-200% 0' },
          '100%': { backgroundPosition: '200% 0' }
        }
      }
    }
  },
  plugins: []
} satisfies Config;
