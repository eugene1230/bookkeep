// Five switchable colour themes. Lavender Dusk is the default.
export const DEFAULT_THEME = 'lavender';

export const THEMES = {
  lavender: {
    id: 'lavender', name: '柔和薰衣草', en: 'Lavender Dusk', scheme: 'dark',
    colors: {
      bg: '#161622', panel: '#222234', panel2: '#2E2E45', border: '#3E3E59',
      text: '#F5F5F7', muted: '#A9A9BA', accent: '#A78BFA', accentFg: '#141124',
      income: '#60A5FA', expense: '#F472B6', tabbar: '#1B1B2B',
    },
  },
  ocean: {
    id: 'ocean', name: '極簡深海藍', en: 'Midnight Ocean', scheme: 'dark',
    colors: {
      bg: '#0F172A', panel: '#1E293B', panel2: '#2B3B52', border: '#334155',
      text: '#F8FAFC', muted: '#94A3B8', accent: '#38BDF8', accentFg: '#0B1220',
      income: '#34D399', expense: '#FB7185', tabbar: '#141E33',
    },
  },
  sage: {
    id: 'sage', name: '溫潤森林綠', en: 'Nordic Sage', scheme: 'dark',
    colors: {
      bg: '#101916', panel: '#192622', panel2: '#243630', border: '#2E453D',
      text: '#F1F5F3', muted: '#97ACA4', accent: '#52C48A', accentFg: '#0C1712',
      income: '#60A5FA', expense: '#F87171', tabbar: '#131F1B',
    },
  },
  obsidian: {
    id: 'obsidian', name: '暖金黑曜石', en: 'Obsidian Gold', scheme: 'dark',
    colors: {
      bg: '#111113', panel: '#1C1C20', panel2: '#27262C', border: '#34333B',
      text: '#F5F5F4', muted: '#A1A1AA', accent: '#E5B869', accentFg: '#14110A',
      income: '#6EE7B7', expense: '#F87171', tabbar: '#161619',
    },
  },
  oat: {
    id: 'oat', name: '奶茶晨光淺色', en: 'Warm Oat Light', scheme: 'light',
    colors: {
      bg: '#F6F4EF', panel: '#FFFFFF', panel2: '#ECE8DF', border: '#E2DDD2',
      text: '#1F2328', muted: '#6E6A61', accent: '#2F7D63', accentFg: '#FFFFFF',
      income: '#2563EB', expense: '#D94854', tabbar: '#FDFCF9',
    },
  },
};

export const THEME_ORDER = ['lavender', 'ocean', 'sage', 'obsidian', 'oat'];

const VAR_NAMES = {
  bg: '--bg', panel: '--panel', panel2: '--panel2', border: '--border', text: '--text',
  muted: '--muted', accent: '--accent', accentFg: '--accent-fg', income: '--income',
  expense: '--expense', tabbar: '--tabbar',
};

export function resolveTheme(themeId) {
  return THEMES[themeId] || THEMES[DEFAULT_THEME];
}

/** Apply a theme to :root custom properties and the iOS theme-color meta. Returns the applied id. */
export function applyTheme(themeId) {
  const theme = resolveTheme(themeId);
  if (typeof document === 'undefined') return theme.id;
  const root = document.documentElement;
  for (const [key, cssVar] of Object.entries(VAR_NAMES)) {
    root.style.setProperty(cssVar, theme.colors[key]);
  }
  root.style.setProperty('color-scheme', theme.scheme);
  root.dataset.theme = theme.id;
  root.dataset.scheme = theme.scheme;
  let meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    document.head.appendChild(meta);
  }
  meta.setAttribute('content', theme.colors.bg);
  const status = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (status) status.setAttribute('content', theme.scheme === 'light' ? 'default' : 'black-translucent');
  return theme.id;
}
