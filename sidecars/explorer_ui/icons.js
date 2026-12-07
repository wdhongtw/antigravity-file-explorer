/**
 * @fileoverview Shared theme-adaptive 16x16 SVG icon registry for File Explorer.
 *
 * Every icon uses `currentColor` so inline `<svg>` elements automatically inherit
 * parent CSS color tokens across dark/light themes and hover/disabled/danger states.
 */
(() => {
  const ICON_PATHS = Object.freeze({
    'arrow-left': '<path d="M12.5 8h-9M7.25 4.25 3.5 8l3.75 3.75"/>',
    'arrow-right': '<path d="M3.5 8h9M8.75 4.25 12.5 8l-3.75 3.75"/>',
    'arrow-up': '<path d="M8 12.5v-9M4.25 7.25 8 3.5l3.75 3.75"/>',
    home: '<path d="M2.5 7.25 8 2.5l5.5 4.75"/><path d="M4 6.25V13a.75.75 0 0 0 .75.75h2.25v-3.5h2v3.5h2.25A.75.75 0 0 0 12 13V6.25"/>',
    refresh: '<path d="M13 8a5 5 0 1 1-1.35-3.42L13 6"/><path d="M13 2.75V6H9.75"/>',
    'chevron-right': '<path d="M6 3.75 10.25 8 6 12.25"/>',
    'chevron-down': '<path d="M3.75 6 8 10.25 12.25 6"/>',
    'chevron-up': '<path d="M3.75 10 8 5.75 12.25 10"/>',
    star: '<path d="M8 2.25 9.75 5.8l3.9.57-2.82 2.75.67 3.88L8 11.16 4.5 13l.67-3.88-2.82-2.75 3.9-.57L8 2.25Z"/>',
    'star-filled': '<path d="M8 2.25 9.75 5.8l3.9.57-2.82 2.75.67 3.88L8 11.16 4.5 13l.67-3.88-2.82-2.75 3.9-.57L8 2.25Z" fill="currentColor"/>',
    'grip-vertical': '<circle cx="5.75" cy="4" r="1" fill="currentColor" stroke="none"/><circle cx="10.25" cy="4" r="1" fill="currentColor" stroke="none"/><circle cx="5.75" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="10.25" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="5.75" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="10.25" cy="12" r="1" fill="currentColor" stroke="none"/>',
    x: '<path d="M4.25 4.25 11.75 11.75M11.75 4.25 4.25 11.75"/>',
    plus: '<path d="M8 3.25v9.5M3.25 8h9.5"/>',
    'file-plus': '<path d="M9 2.25H4.25a1 1 0 0 0-1 1v9.5a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1V6L9 2.25Z"/><path d="M9 2.25V6h3.75M8 7.75v3.5M6.25 9.5h3.5"/>',
    'folder-plus': '<path d="M2 4.25a1 1 0 0 1 1-1h3.1l1.2 1.25H13a1 1 0 0 1 1 1v6.25a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.25Z"/><path d="M8 6.75v3.5M6.25 8.5h3.5"/>',
    upload: '<path d="M8 10.25v-7M5 6.25 8 3.25l3 3"/><path d="M2.75 10.5v1.75a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1V10.5"/>',
    'folder-up': '<path d="M2 4.25a1 1 0 0 1 1-1h3.1l1.2 1.25H13a1 1 0 0 1 1 1v6.25a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.25Z"/><path d="M8 10.5V6.75M6.25 8.5 8 6.75l1.75 1.75"/>',
    download: '<path d="M8 2.75v7M5 6.75 8 9.75l3-3"/><path d="M2.75 10.5v1.75a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1V10.5"/>',
    'open-file': '<path d="M9.5 2.75h3.75V6.5M13.25 2.75 7.5 8.5"/><path d="M12.25 9.25v3a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-7.5a1 1 0 0 1 1-1h3"/>',
    copy: '<rect x="5.5" y="5.5" width="7.75" height="7.75" rx="1.25"/><path d="M10.5 5.5V3.75a1 1 0 0 0-1-1H3.75a1 1 0 0 0-1 1V9.5a1 1 0 0 0 1 1H5.5"/>',
    cut: '<circle cx="4.5" cy="4.75" r="1.75"/><circle cx="4.5" cy="11.25" r="1.75"/><path d="M6 5.75 13 11.25M6 10.25 13 4.75"/>',
    paste: '<path d="M6 2.75h4a.75.75 0 0 1 .75.75v1a.75.75 0 0 1-.75.75H6a.75.75 0 0 1-.75-.75v-1A.75.75 0 0 1 6 2.75Z"/><path d="M5.25 3.75H4a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1.25"/>',
    pencil: '<path d="M10.8 2.95a1.25 1.25 0 0 1 1.77 0l.48.48a1.25 1.25 0 0 1 0 1.77L6.1 12.15 3 13l.85-3.1 6.95-6.95Z"/><path d="m9.5 4.25 2.25 2.25"/>',
    trash: '<path d="M2.75 4.25h10.5M6 4.25V3a.75.75 0 0 1 .75-.75h2.5A.75.75 0 0 1 10 3v1.25"/><path d="M4.25 4.25 4.9 12.8a1 1 0 0 0 1 .95h4.2a1 1 0 0 0 1-.95l.65-8.55"/><path d="M6.75 7v4M9.25 7v4"/>',
    duplicate: '<path d="M5.75 5.25h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-6.5a1 1 0 0 1 1-1Z"/><path d="M10.75 5.25V3.5a1 1 0 0 0-1-1H3.75a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h1.75"/><path d="M9 7.75v3.5M7.25 9.5h3.5"/>',
    archive: '<rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.5"/><path d="M8 2.75v10.5M6.5 5.25h3M6.5 7.75h3M6.5 10.25h3"/>',
    'archive-extract': '<path d="M2.5 7.75v4.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-4.5"/><path d="M2 7.75h12M8 9.25V2.75M5.5 5.25 8 2.75l2.5 2.5"/>',
    reveal: '<circle cx="8" cy="8" r="4.25"/><circle cx="8" cy="8" r="1.25" fill="currentColor" stroke="none"/><path d="M8 2v1.75M8 12.25V14M2 8h1.75M12.25 8H14"/>',
    'collapse-all': '<path d="M4.5 3.25 8 6.75l3.5-3.5M4.5 12.75 8 9.25l3.5 3.5"/>',
    search: '<circle cx="7.25" cy="7.25" r="4.25"/><path d="m13.25 13.25-2.85-2.85"/>',
    terminal: '<path d="M2.75 4.25 6.5 8l-3.75 3.75M8 11.75h5.25"/>',
    folder: '<path d="M1.5 4C1.5 3.17 2.17 2.5 3 2.5h3.17c.4 0 .78.16 1.06.44l1.12 1.12c.28.28.66.44 1.06.44H13c.83 0 1.5.67 1.5 1.5v6c0 .83-.67 1.5-1.5 1.5H3c-.83 0-1.5-.67-1.5-1.5V4Z"/>',
    'folder-open': '<path d="M1.5 4C1.5 3.17 2.17 2.5 3 2.5h3.17c.4 0 .78.16 1.06.44l1.12 1.12c.28.28.66.44 1.06.44H13c.83 0 1.5.67 1.5 1.5v1H2.8L1.5 12V4Z"/><path d="M2.6 7h11.65l-1.35 5.5H1.5L2.6 7Z"/>',
    file: '<path d="M3.5 2.5h5.8L12.5 5.7v7.8c0 .55-.45 1-1 1h-8c-.55 0-1-.45-1-1v-10c0-.55.45-1 1-1Z"/><path d="M9 2.5v3.5h3.5"/>',
  });

  function svg(name, opts = {}) {
    const inner = ICON_PATHS[name];
    if (!inner) return '';
    const size = Number(opts.size) || 14;
    const strokeWidth = opts.strokeWidth ?? 1.4;
    const cls = opts.className ? `fe-icon ${opts.className}` : 'fe-icon';
    return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  }

  function hydrateIcons(root = document) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const nodes = root.querySelectorAll('[data-icon]');
    for (const el of nodes) {
      const name = el.dataset.icon;
      if (!name || !ICON_PATHS[name]) continue;
      const size = Number(el.dataset.size) || 14;
      const className = el.dataset.iconClass || '';
      el.innerHTML = svg(name, { size, className });
    }
  }

  window.FEIcons = Object.freeze({
    ICON_PATHS,
    svg,
    hydrateIcons,
  });
})();
