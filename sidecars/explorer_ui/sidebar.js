/**
 * @fileoverview Global Sidebar File Explorer Frontend (`sidebar.js`).
 *
 * - Global state persisted via `/api/sidebar/*` (defaulting to user Home folder `~`).
 * - Bookmarks & Recent Locations sidebar.
 * - Full-pane sortable file table with Back/Forward/Up/Home navigation and path display.
 * - File/folder manipulation: New File, New Folder, Rename, Duplicate, Copy/Cut/Paste,
 *   Delete, Chmod (+x / octal), Zip/Tar.gz compression, and Zip/Tar extraction.
 * - Right-hand Inspector panel with metadata, folder size calculation, SHA-256 hash,
 *   archive member listing, and read-only text preview (no AuxPane open on file click).
 */
(() => {
  const POLL_INTERVAL_MS = 4000;
  const $ = (id) => document.getElementById(id);
  const iconSvg = (name, size = 14, className = '') =>
    window.FEIcons?.svg(name, { size, className }) || '';

  const state = {
    homeDir: '',
    currentDir: '',
    parentPath: null,
    bookmarks: [],
    recentDirs: [],
    settings: {
      showHidden: true,
      sortBy: 'name',
      sortDir: 'asc',
      inspectorOpen: true,
    },
    entries: [],
    totalEntries: 0,
    truncated: false,
    filterText: '',
    recursiveQuery: '',
    searchResults: null,
    searching: false,
    selectedPaths: new Set(),
    inspectedPath: '',
    inspectedData: null,
    inspecting: false,
    clipboard: null, // { mode: 'copy' | 'move', paths: string[] }
    prompt: null,
    history: [],
    historyIndex: -1,
    live: true,
  };

  function getSidecarToken() {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get('token') || window.__SIDECAR_TOKEN__ || '';
    } catch {
      return window.__SIDECAR_TOKEN__ || '';
    }
  }
  const SIDECAR_TOKEN = getSidecarToken();

  // Host Theme Sync
  function syncThemeScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #141417)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  }

  function applyThemeVariables(vars) {
    if (!vars || typeof vars !== 'object') return;
    const root = document.documentElement;
    for (const [k, v] of Object.entries(vars)) {
      if (k.startsWith('--') && typeof v === 'string') {
        root.style.setProperty(k, v);
      }
    }
    syncThemeScheme();
  }

  syncThemeScheme();
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'theme-change' && data.payload?.cssVariables) {
      applyThemeVariables(data.payload.cssVariables);
    }
  });
  new MutationObserver(syncThemeScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  async function apiGet(path, params = {}) {
    const url = new URL(path, window.location.origin);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
    const res = await fetch(url.toString(), { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  async function apiPost(path, body = {}) {
    const url = new URL(path, window.location.origin);
    const headers = { 'Content-Type': 'application/json' };
    if (SIDECAR_TOKEN) {
      headers['X-Sidecar-Token'] = SIDECAR_TOKEN;
      url.searchParams.set('token', SIDECAR_TOKEN);
    }
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const val = bytes / Math.pow(1024, i);
    return `${val >= 10 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
  }

  function formatDate(ms) {
    if (!ms || !Number.isFinite(ms)) return '—';
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function setHtmlIfChanged(el, html) {
    if (!el) return;
    if (el.dataset.lastHtml !== html) {
      el.dataset.lastHtml = html;
      el.innerHTML = html;
    }
  }

  function isBookmarked(dirPath) {
    return state.bookmarks.some((b) => b.path === dirPath);
  }

  function triggerDownloadPaths(paths) {
    const list = Array.isArray(paths) ? paths.filter(Boolean) : paths ? [paths] : [];
    if (list.length === 0) return;
    const url = new URL('/api/download-page', window.location.origin);
    url.searchParams.set('root', '/');
    for (const p of list) {
      url.searchParams.append('path', p);
    }
    if (SIDECAR_TOKEN) {
      url.searchParams.set('token', SIDECAR_TOKEN);
    }
    const label =
      list.length === 1
        ? list[0].split('/').filter(Boolean).pop() || 'download'
        : `${list.length} items (.zip)`;
    const popup = window.open(url.toString(), '_blank');
    if (popup) {
      showToast(`Downloading ${label}…`);
      return;
    }
    showToast('Popup blocked — please allow popups to download files');
  }

  let pendingUploadTargetDir = '';

  async function uploadFileObjects(targetDir, fileItems) {
    const destDir = targetDir || state.currentDir;
    if (!destDir || !fileItems || fileItems.length === 0) return;
    try {
      showToast(`Uploading ${fileItems.length} file(s)…`);
      let uploadedCount = 0;
      let lastPath = '';
      for (const item of fileItems) {
        const file = item.file || item;
        const relPath =
          item.relPath || file.webkitRelativePath || file.name || 'uploaded-file';
        const url = new URL('/api/upload', window.location.origin);
        url.searchParams.set('root', '/');
        url.searchParams.set('targetDir', destDir);
        url.searchParams.set('relPath', relPath);
        const headers = { 'Content-Type': 'application/octet-stream' };
        if (SIDECAR_TOKEN) {
          headers['X-Sidecar-Token'] = SIDECAR_TOKEN;
          url.searchParams.set('token', SIDECAR_TOKEN);
        }
        const buf = await file.arrayBuffer();
        const res = await fetch(url.toString(), {
          method: 'POST',
          headers,
          body: buf,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        uploadedCount += data.count || 1;
        if (data.items?.[0]?.path) {
          lastPath = data.items[0].path;
        }
      }
      showToast(`Uploaded ${uploadedCount} file(s) into ${destDir}`);
      if (lastPath && destDir === state.currentDir) {
        state.inspectedPath = lastPath;
      }
      await loadCurrentDirectory({ silent: true });
    } catch (err) {
      showToast(`Upload failed: ${err.message}`);
    }
  }

  async function collectDroppedFiles(dataTransfer) {
    const items = dataTransfer?.items ? [...dataTransfer.items] : [];
    const entries = items
      .map((it) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null))
      .filter(Boolean);

    if (entries.length === 0) {
      return [...(dataTransfer?.files || [])].map((f) => ({
        file: f,
        relPath: f.webkitRelativePath || f.name,
      }));
    }

    const collected = [];
    async function walkEntry(entry, prefix = '') {
      if (entry.isFile) {
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        collected.push({
          file,
          relPath: prefix ? `${prefix}/${file.name}` : file.name,
        });
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const children = [];
        while (true) {
          const batch = await new Promise((resolve, reject) =>
            reader.readEntries(resolve, reject)
          );
          if (!batch || batch.length === 0) break;
          children.push(...batch);
        }
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        for (const child of children) {
          await walkEntry(child, nextPrefix);
        }
      }
    }

    for (const entry of entries) {
      await walkEntry(entry, '');
    }
    return collected;
  }

  function applyServerSidebarState(data) {
    if (data.homeDir) state.homeDir = data.homeDir;
    if (data.currentDir) state.currentDir = data.currentDir;
    if (Array.isArray(data.bookmarks)) state.bookmarks = data.bookmarks;
    if (Array.isArray(data.recentDirs)) state.recentDirs = data.recentDirs;
    if (data.settings) {
      state.settings = { ...state.settings, ...data.settings };
      if ($('chk-hidden')) $('chk-hidden').checked = state.settings.showHidden;
      if ($('chk-inspector')) $('chk-inspector').checked = state.settings.inspectorOpen;
      $('inspector-pane')?.classList.toggle('hidden', !state.settings.inspectorOpen);
    }
  }

  function formatPathDisplayHtml(dirPath, homeDir) {
    const raw = String(dirPath || '').trim() || '/';
    let display = raw;
    if (homeDir && raw === homeDir) {
      display = '~';
    } else if (homeDir && raw.startsWith(`${homeDir}/`)) {
      display = `~/${raw.slice(homeDir.length + 1)}`;
    }

    let textHtml = '';
    if (display === '/' || display === '~') {
      textHtml = `<span class="sb-path-current">${esc(display)}</span>`;
    } else {
      const hasLeadingSlash = display.startsWith('/');
      const parts = display.split('/').filter(Boolean);
      const lastIdx = parts.length - 1;
      textHtml = parts
        .map((part, idx) => {
          const prefix =
            idx === 0
              ? hasLeadingSlash
                ? '<span class="sb-path-sep">/</span>'
                : ''
              : '<span class="sb-path-sep">/</span>';
          const cls = idx === lastIdx ? 'sb-path-current' : 'sb-path-parent';
          return `${prefix}<span class="${cls}">${esc(part)}</span>`;
        })
        .join('');
    }

    return `<span class="sb-path-icon">${iconSvg('folder', 15)}</span><span class="sb-path-text" title="${esc(raw)}">${textHtml}</span>`;
  }

  function renderHeaderAndNav() {
    $('btn-back').disabled = state.historyIndex <= 0;
    $('btn-forward').disabled =
      state.historyIndex < 0 || state.historyIndex >= state.history.length - 1;
    $('btn-up').disabled = !state.parentPath || state.currentDir === '/';

    // Path display
    const pathEl = $('path-display');
    const pathHtml = formatPathDisplayHtml(state.currentDir, state.homeDir);
    if (pathEl && pathEl.innerHTML !== pathHtml) {
      pathEl.innerHTML = pathHtml;
      pathEl.scrollLeft = pathEl.scrollWidth;
    }

    // Bookmark button state for currentDir
    const bmBtn = $('btn-bookmark-cwd');
    const bookmarked = isBookmarked(state.currentDir);
    if (bmBtn) {
      setHtmlIfChanged(
        bmBtn,
        `${iconSvg(bookmarked ? 'star-filled' : 'star', 12)}<span>${bookmarked ? 'Bookmarked' : 'Bookmark'}</span>`
      );
      bmBtn.classList.toggle('bookmarked', bookmarked);
    }

    // Sort indicators
    for (const col of ['name', 'size', 'mtime']) {
      const el = $(`sort-ind-${col}`);
      if (!el) continue;
      if (state.settings.sortBy === col) {
        setHtmlIfChanged(
          el,
          iconSvg(state.settings.sortDir === 'asc' ? 'chevron-up' : 'chevron-down', 11)
        );
      } else {
        setHtmlIfChanged(el, '');
      }
    }

    // Selection & Clipboard toolbar buttons
    const selCount = state.selectedPaths.size;
    $('btn-copy-sel').disabled = selCount === 0;
    setHtmlIfChanged(
      $('btn-copy-sel'),
      `${iconSvg('copy', 12)}<span>${selCount > 0 ? `Copy (${selCount})` : 'Copy'}</span>`
    );
    $('btn-cut-sel').disabled = selCount === 0;
    setHtmlIfChanged(
      $('btn-cut-sel'),
      `${iconSvg('cut', 12)}<span>${selCount > 0 ? `Cut (${selCount})` : 'Cut'}</span>`
    );
    if ($('btn-download-sel')) {
      $('btn-download-sel').disabled = selCount === 0;
      setHtmlIfChanged(
        $('btn-download-sel'),
        `${iconSvg('download', 12)}<span>${selCount > 0 ? `Download (${selCount})` : 'Download'}</span>`
      );
    }
    $('btn-zip-sel').disabled = selCount === 0;
    setHtmlIfChanged(
      $('btn-zip-sel'),
      `${iconSvg('archive', 12)}<span>${selCount > 0 ? `Zip (${selCount})` : 'Zip / Archive'}</span>`
    );
    $('btn-delete-sel').disabled = selCount === 0;
    setHtmlIfChanged(
      $('btn-delete-sel'),
      `${iconSvg('trash', 12)}<span>${selCount > 0 ? `Delete (${selCount})` : 'Delete'}</span>`
    );

    const pasteBtn = $('btn-paste');
    const clearClipBtn = $('btn-clear-clip');
    if (state.clipboard && state.clipboard.paths.length > 0) {
      const verb = state.clipboard.mode === 'move' ? 'Move' : 'Paste';
      setHtmlIfChanged(
        pasteBtn,
        `${iconSvg('paste', 12)}<span>${verb} Here (${state.clipboard.paths.length})</span>`
      );
      pasteBtn.classList.remove('hidden');
      clearClipBtn.classList.remove('hidden');
    } else {
      pasteBtn.classList.add('hidden');
      clearClipBtn.classList.add('hidden');
    }

    // Left Sidebar: Bookmarks
    $('bookmark-count').textContent = String(state.bookmarks.length);
    const bmHtml =
      state.bookmarks.length === 0
        ? '<div class="sb-empty">No bookmarks yet</div>'
        : state.bookmarks
            .map((b) => {
              const active = b.path === state.currentDir;
              return `
                <div class="sb-nav-item${active ? ' active' : ''}" draggable="true" data-bookmark-path="${esc(b.path)}" data-nav-path="${esc(b.path)}" title="${esc(b.path)} (drag to reorder)">
                  <div class="sb-nav-top">
                    <span class="sb-nav-name"><span class="sb-drag-handle" aria-hidden="true">${iconSvg('grip-vertical', 12)}</span><span class="sb-bm-star" aria-hidden="true">${iconSvg('star-filled', 11)}</span><span class="sb-nav-label">${esc(b.label || b.name)}</span></span>
                    <div class="sb-nav-actions">
                      <button type="button" class="sb-row-btn icon-only" data-action="edit-bookmark" data-path="${esc(b.path)}" data-label="${esc(b.label || b.name)}" title="Rename bookmark label" aria-label="Rename bookmark label">${iconSvg('pencil', 12)}</button>
                      <button type="button" class="sb-row-btn icon-only danger" data-action="remove-bookmark" data-path="${esc(b.path)}" title="Remove bookmark" aria-label="Remove bookmark">${iconSvg('x', 12)}</button>
                    </div>
                  </div>
                  <div class="sb-nav-bottom">
                    <code class="sb-nav-path">${esc(b.displayPath)}</code>
                  </div>
                </div>`;
            })
            .join('');
    setHtmlIfChanged($('bookmark-list'), bmHtml);

    // Left Sidebar: Recent Folders
    const recentHtml =
      state.recentDirs.length === 0
        ? '<div class="sb-empty">No recent folders</div>'
        : state.recentDirs
            .map((r) => {
              const active = r.path === state.currentDir;
              const alreadyBm = isBookmarked(r.path);
              return `
                <div class="sb-nav-item${active ? ' active' : ''}" data-nav-path="${esc(r.path)}" title="${esc(r.path)}">
                  <div class="sb-nav-top">
                    <span class="sb-nav-name"><span class="sb-nav-label">${esc(r.name)}</span></span>
                    <div class="sb-nav-actions">
                      ${!alreadyBm ? `<button type="button" class="sb-row-btn icon-only" data-action="quick-bookmark" data-path="${esc(r.path)}" title="Add to Bookmarks" aria-label="Add to Bookmarks">${iconSvg('star', 12)}</button>` : ''}
                      <button type="button" class="sb-row-btn icon-only" data-action="copy-abs" data-path="${esc(r.path)}" title="Copy path" aria-label="Copy path">${iconSvg('copy', 12)}</button>
                    </div>
                  </div>
                  <div class="sb-nav-bottom">
                    <code class="sb-nav-path">${esc(r.displayPath)}</code>
                  </div>
                </div>`;
            })
            .join('');
    setHtmlIfChanged($('recent-list'), recentHtml);
  }

  function getVisibleEntries() {
    if (state.searchResults) {
      return state.searchResults.results || [];
    }
    const q = state.filterText.trim().toLowerCase();
    if (!q) return state.entries;
    return state.entries.filter((e) => e.name.toLowerCase().includes(q));
  }

  function renderFileList() {
    const container = $('file-list');
    const visible = getVisibleEntries();

    const clearBtn = $('btn-clear-search');
    if (state.filterText.trim() || state.searchResults) {
      clearBtn.classList.remove('hidden');
    } else {
      clearBtn.classList.add('hidden');
    }

    if (state.searching) {
      setHtmlIfChanged(container, '<div class="sb-empty">Searching subfolders…</div>');
      return;
    }

    let bannerHtml = '';
    if (state.searchResults) {
      bannerHtml = `
        <div class="sb-insp-card" style="margin:4px 4px 6px;flex-direction:row;align-items:center;justify-content:space-between">
          <span>Recursive search for <strong>"${esc(state.recursiveQuery)}"</strong> in <code>${esc(state.currentDir)}</code> (${visible.length}${state.searchResults.truncated ? '+' : ''} matches)</span>
          <button type="button" class="sb-btn sm" data-action="exit-search">${iconSvg('x', 11)}<span>Exit Search</span></button>
        </div>`;
    }

    if (visible.length === 0) {
      setHtmlIfChanged(
        container,
        bannerHtml +
          `<div class="sb-empty">${
            state.filterText.trim() || state.searchResults
              ? 'No matching files or folders.'
              : 'This folder is empty.'
          }</div>`
      );
      updateStatusBar(0);
      return;
    }

    const allSelected =
      visible.length > 0 && visible.every((e) => state.selectedPaths.has(e.path));
    if ($('chk-select-all')) {
      $('chk-select-all').checked = allSelected;
    }

    const rowsHtml = visible
      .map((entry) => {
        const isSel = state.selectedPaths.has(entry.path);
        const isInsp = state.inspectedPath === entry.path;
        const iconClass = entry.isDirectory
          ? 'dir'
          : entry.isArchive
          ? 'archive'
          : 'file';
        const icon = entry.isDirectory
          ? iconSvg('folder', 15)
          : entry.isArchive
          ? iconSvg('archive', 15)
          : iconSvg('file', 15);

        const tags = [];
        if (entry.isSymlink) {
          tags.push(
            `<span class="sb-tag symlink" title="${esc(entry.symlinkTarget ? `-> ${entry.symlinkTarget}` : 'symlink')}">symlink</span>`
          );
        }
        if (entry.isArchive) {
          tags.push('<span class="sb-tag archive">archive</span>');
        }
        if (entry.isExecutable) {
          tags.push('<span class="sb-tag exec">+x</span>');
        }

        const displayName = state.searchResults
          ? entry.relPath || entry.name
          : entry.name;

        let actionsHtml = '';
        if (entry.isDirectory) {
          const bm = isBookmarked(entry.path);
          actionsHtml = `
            <button type="button" class="sb-row-btn icon-only${bm ? ' accent' : ''}" data-action="toggle-bookmark" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="${bm ? 'Remove bookmark' : 'Bookmark folder'}" aria-label="${bm ? 'Remove bookmark' : 'Bookmark folder'}">${iconSvg(bm ? 'star-filled' : 'star', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="download-item" data-path="${esc(entry.path)}" title="Download folder as .zip" aria-label="Download folder as .zip">${iconSvg('download', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="zip-item" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Compress folder to .zip" aria-label="Compress folder to .zip">${iconSvg('archive', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="copy-abs" data-path="${esc(entry.path)}" title="Copy absolute path" aria-label="Copy absolute path">${iconSvg('copy', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="rename" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Rename" aria-label="Rename">${iconSvg('pencil', 12)}</button>
            <button type="button" class="sb-row-btn icon-only danger" data-action="delete-item" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Delete" aria-label="Delete">${iconSvg('trash', 12)}</button>`;
        } else if (entry.isArchive) {
          actionsHtml = `
            <button type="button" class="sb-row-btn icon-only accent" data-action="extract-item" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Extract archive (Unzip / Untar)" aria-label="Extract archive">${iconSvg('archive-extract', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="download-item" data-path="${esc(entry.path)}" title="Download archive" aria-label="Download archive">${iconSvg('download', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="copy-abs" data-path="${esc(entry.path)}" title="Copy absolute path" aria-label="Copy absolute path">${iconSvg('copy', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="duplicate" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Duplicate archive" aria-label="Duplicate archive">${iconSvg('duplicate', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="rename" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Rename" aria-label="Rename">${iconSvg('pencil', 12)}</button>
            <button type="button" class="sb-row-btn icon-only danger" data-action="delete-item" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Delete" aria-label="Delete">${iconSvg('trash', 12)}</button>`;
        } else {
          actionsHtml = `
            <button type="button" class="sb-row-btn icon-only" data-action="download-item" data-path="${esc(entry.path)}" title="Download file" aria-label="Download file">${iconSvg('download', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="zip-item" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Compress file to .zip" aria-label="Compress file to .zip">${iconSvg('archive', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="copy-abs" data-path="${esc(entry.path)}" title="Copy absolute path" aria-label="Copy absolute path">${iconSvg('copy', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="duplicate" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Duplicate file" aria-label="Duplicate file">${iconSvg('duplicate', 12)}</button>
            <button type="button" class="sb-row-btn icon-only" data-action="rename" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Rename" aria-label="Rename">${iconSvg('pencil', 12)}</button>
            <button type="button" class="sb-row-btn icon-only danger" data-action="delete-item" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Delete" aria-label="Delete">${iconSvg('trash', 12)}</button>`;
        }

        return `
          <div
            class="sb-file-row${entry.isDirectory ? ' is-dir' : ' is-file'}${isSel ? ' selected' : ''}${isInsp ? ' inspected' : ''}"
            data-row-path="${esc(entry.path)}"
            data-row-isdir="${entry.isDirectory ? '1' : '0'}"
          >
            <div class="sb-col-check">
              <input type="checkbox" class="row-check" data-check-path="${esc(entry.path)}" ${isSel ? 'checked' : ''}>
            </div>
            <div class="sb-cell-name">
              <span class="sb-item-icon ${iconClass}">${icon}</span>
              <span class="sb-item-title" title="${esc(entry.path)}">${esc(displayName)}</span>
              ${tags.join('')}
            </div>
            <div class="sb-cell-size">${entry.isDirectory ? '—' : esc(formatBytes(entry.size))}</div>
            <div class="sb-cell-perms" title="${esc(entry.modeOctal || '')}">${esc(entry.permissions || '—')}</div>
            <div class="sb-cell-mtime">${esc(formatDate(entry.mtimeMs))}</div>
            <div class="sb-cell-actions">${actionsHtml}</div>
          </div>`;
      })
      .join('');

    setHtmlIfChanged(container, bannerHtml + rowsHtml);
    updateStatusBar(visible.length);
  }

  function updateStatusBar(visibleCount) {
    const dirCount = state.entries.filter((e) => e.isDirectory).length;
    const fileCount = state.entries.length - dirCount;
    $('status-summary').textContent = `${visibleCount} shown (${dirCount} folders, ${fileCount} files)`;
    $('status-selection').textContent =
      state.selectedPaths.size > 0 ? `${state.selectedPaths.size} selected` : '';
    $('status-clipboard').textContent =
      state.clipboard && state.clipboard.paths.length > 0
        ? `Clipboard: ${state.clipboard.paths.length} (${state.clipboard.mode})`
        : '';
  }

  function renderPromptBar() {
    const bar = $('prompt-bar');
    const p = state.prompt;
    if (!p) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }

    bar.classList.remove('hidden');

    if (p.mode === 'delete') {
      const label =
        p.paths.length === 1
          ? `<code>${esc(p.paths[0].split('/').pop() || p.paths[0])}</code>`
          : `<strong>${p.paths.length} items</strong>`;
      bar.innerHTML = `
        <div class="sb-prompt-card danger-card">
          <div class="sb-prompt-title">Permanently delete ${label}?</div>
          <div class="sb-prompt-controls">
            <button type="button" id="btn-prompt-confirm" class="sb-btn danger solid">Delete</button>
            <button type="button" id="btn-prompt-cancel" class="sb-btn">Cancel</button>
          </div>
        </div>`;
      $('btn-prompt-confirm')?.focus();
      return;
    }

    if (p.mode === 'extract') {
      bar.innerHTML = `
        <div class="sb-prompt-card">
          <div class="sb-prompt-title">Extract archive <code>${esc(p.archiveName)}</code></div>
          <div class="sb-prompt-controls">
            <label class="sb-toggle" style="margin-right:auto">
              <input type="checkbox" id="prompt-subfolder" checked>
              <span>Extract into new subfolder</span>
            </label>
            <button type="button" id="btn-prompt-confirm" class="sb-btn primary">Extract</button>
            <button type="button" id="btn-prompt-cancel" class="sb-btn">Cancel</button>
          </div>
        </div>`;
      $('btn-prompt-confirm')?.focus();
      return;
    }

    if (p.mode === 'compress') {
      bar.innerHTML = `
        <div class="sb-prompt-card">
          <div class="sb-prompt-title">Compress ${p.paths.length} item(s) in <code>${esc(state.currentDir)}</code></div>
          <div class="sb-prompt-controls">
            <input id="prompt-input" type="text" class="sb-prompt-input" value="${esc(p.initialValue || '')}" placeholder="archive.zip" autocomplete="off">
            <select id="prompt-format" class="sb-prompt-select">
              <option value="zip">.zip</option>
              <option value="tar.gz">.tar.gz</option>
            </select>
            <button type="button" id="btn-prompt-confirm" class="sb-btn primary">Create Archive</button>
            <button type="button" id="btn-prompt-cancel" class="sb-btn">Cancel</button>
          </div>
        </div>`;
      const inp = $('prompt-input');
      if (inp) {
        inp.focus();
        inp.select();
      }
      return;
    }

    const titleMap = {
      'new-file': `New file in <code>${esc(state.currentDir)}</code>`,
      'new-folder': `New folder in <code>${esc(state.currentDir)}</code>`,
      rename: `Rename <code>${esc(p.targetName)}</code>`,
      duplicate: `Duplicate <code>${esc(p.targetName)}</code> as`,
      chmod: `Set octal permissions for <code>${esc(p.targetName)}</code>`,
      'bookmark-label': `Bookmark label for <code>${esc(p.targetPath)}</code>`,
    };

    const confirmLabel =
      p.mode === 'rename'
        ? 'Rename'
        : p.mode === 'chmod'
        ? 'Apply'
        : p.mode === 'bookmark-label'
        ? 'Save'
        : 'Create';

    bar.innerHTML = `
      <div class="sb-prompt-card">
        <div class="sb-prompt-title">${titleMap[p.mode] || 'Input'}</div>
        <div class="sb-prompt-controls">
          <input id="prompt-input" type="text" class="sb-prompt-input" value="${esc(p.initialValue || '')}" placeholder="${esc(p.placeholder || '')}" autocomplete="off">
          <button type="button" id="btn-prompt-confirm" class="sb-btn primary">${confirmLabel}</button>
          <button type="button" id="btn-prompt-cancel" class="sb-btn">Cancel</button>
        </div>
      </div>`;

    const inp = $('prompt-input');
    if (inp) {
      inp.focus();
      inp.select();
    }
  }

  function renderInspector() {
    const body = $('inspector-body');
    const badge = $('inspector-kind-badge');
    if (!body) return;

    if (state.inspecting && !state.inspectedData) {
      setHtmlIfChanged(body, '<div class="sb-empty">Loading inspector…</div>');
      return;
    }

    const d = state.inspectedData;
    if (!d) {
      setHtmlIfChanged(
        body,
        '<div class="sb-empty">Select any file or folder to inspect its metadata, permissions, archive contents, or text preview.</div>'
      );
      return;
    }

    if (badge) {
      badge.textContent = d.isDirectory
        ? 'Directory'
        : d.isArchive
        ? 'Archive'
        : d.isSymlink
        ? 'Symlink'
        : 'File';
    }

    let sizeSectionHtml = d.isDirectory
      ? d.folderStats
        ? `${esc(formatBytes(d.folderStats.totalBytes))} (${d.folderStats.fileCount} files, ${d.folderStats.dirCount} dirs${d.folderStats.truncated ? '+' : ''})`
        : `${d.childCount ?? 0} immediate items <button type="button" class="sb-row-btn" data-action="calc-folder-size" data-path="${esc(d.path)}">Calc Size</button>`
      : `${esc(formatBytes(d.size))} (${d.size.toLocaleString()} B)`;

    const symlinkHtml = d.isSymlink
      ? `<div class="sb-insp-label">Symlink</div><div class="sb-insp-val">-> ${esc(d.symlinkTarget || '(broken)')}</div>`
      : '';

    const hashHtml = !d.isDirectory
      ? d.sha256
        ? `<div class="sb-insp-label">SHA-256</div><div class="sb-insp-val">${esc(d.sha256)}</div>`
        : `<div class="sb-insp-label">SHA-256</div><div class="sb-insp-val"><button type="button" class="sb-row-btn" data-action="calc-hash" data-path="${esc(d.path)}">Compute SHA-256</button></div>`
      : '';

    const bm = d.isDirectory && isBookmarked(d.path);
    const quickActions = [];
    quickActions.push(
      `<button type="button" class="sb-btn primary sm" data-action="download-item" data-path="${esc(d.path)}">${iconSvg('download', 12)}<span>${d.isDirectory ? 'Download (.zip)' : 'Download'}</span></button>`
    );
    if (d.isDirectory) {
      quickActions.push(
        `<button type="button" class="sb-btn sm" data-action="upload-into-dir" data-path="${esc(d.path)}">${iconSvg('upload', 12)}<span>Upload Here</span></button>`
      );
    }
    quickActions.push(
      `<button type="button" class="sb-btn sm" data-action="copy-abs" data-path="${esc(d.path)}">${iconSvg('copy', 12)}<span>Copy Abs Path</span></button>`
    );
    quickActions.push(
      `<button type="button" class="sb-btn sm" data-action="copy-name" data-name="${esc(d.name)}">${iconSvg('copy', 12)}<span>Copy Name</span></button>`
    );
    if (d.isDirectory) {
      quickActions.push(
        `<button type="button" class="sb-btn sm${bm ? ' bookmarked' : ''}" data-action="toggle-bookmark" data-path="${esc(d.path)}" data-name="${esc(d.name)}">${iconSvg(bm ? 'star-filled' : 'star', 12)}<span>${bm ? 'Bookmarked' : 'Bookmark'}</span></button>`
      );
      quickActions.push(
        `<button type="button" class="sb-btn sm" data-action="zip-item" data-path="${esc(d.path)}" data-name="${esc(d.name)}">${iconSvg('archive', 12)}<span>Zip Folder</span></button>`
      );
    } else {
      if (d.isArchive) {
        quickActions.push(
          `<button type="button" class="sb-btn primary sm" data-action="extract-item" data-path="${esc(d.path)}" data-name="${esc(d.name)}">${iconSvg('archive-extract', 12)}<span>Extract Archive</span></button>`
        );
      } else {
        quickActions.push(
          `<button type="button" class="sb-btn sm" data-action="zip-item" data-path="${esc(d.path)}" data-name="${esc(d.name)}">${iconSvg('archive', 12)}<span>Zip File</span></button>`
        );
      }
      quickActions.push(
        `<button type="button" class="sb-btn sm" data-action="toggle-exec" data-path="${esc(d.path)}">${iconSvg('terminal', 12)}<span>${d.isExecutable ? 'Remove +x' : 'Make +x'}</span></button>`
      );
    }
    quickActions.push(
      `<button type="button" class="sb-btn sm" data-action="chmod-prompt" data-path="${esc(d.path)}" data-name="${esc(d.name)}" data-mode="${esc((d.modeOctal || '0644').slice(1))}">${iconSvg('terminal', 12)}<span>Chmod (${esc(d.modeOctal || '')})</span></button>`
    );

    let extraCardHtml = '';
    if (d.archivePreview) {
      const entries = d.archivePreview.entries || [];
      const listHtml =
        entries.length === 0
          ? '<div class="sb-empty">Empty archive</div>'
          : entries
              .map(
                (a) => `
              <div class="sb-archive-entry">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(a.name)}">${esc(a.name)}</span>
                <span style="color:var(--muted-foreground);flex-shrink:0">${a.isDirectory ? 'dir' : esc(formatBytes(a.size))}</span>
              </div>`
              )
              .join('');
      extraCardHtml = `
        <div class="sb-insp-card">
          <div class="sb-section-title">Archive Contents (${d.archivePreview.total}${d.archivePreview.truncated ? '+' : ''})</div>
          <div class="sb-archive-list">${listHtml}</div>
        </div>`;
    } else if (typeof d.textPreview === 'string') {
      extraCardHtml = `
        <div class="sb-insp-card">
          <div class="sb-section-title">Text Preview${d.textPreviewTruncated ? ' (first 8 KB)' : ''}</div>
          <pre class="sb-preview-pre">${esc(d.textPreview)}</pre>
        </div>`;
    } else if (d.isBinary) {
      extraCardHtml = `
        <div class="sb-insp-card">
          <div class="sb-section-title">Content</div>
          <div style="font-size:11px;color:var(--muted-foreground)">Binary file (${esc(formatBytes(d.size))})</div>
        </div>`;
    }

    const html = `
      <div class="sb-insp-card">
        <div class="sb-insp-title">${esc(d.name)}</div>
        <div class="sb-insp-path">${esc(d.path)}</div>
        <div class="sb-insp-actions">${quickActions.join('')}</div>
      </div>

      <div class="sb-insp-card">
        <div class="sb-insp-grid">
          <div class="sb-insp-label">Size</div>
          <div class="sb-insp-val">${sizeSectionHtml}</div>
          <div class="sb-insp-label">Permissions</div>
          <div class="sb-insp-val">${esc(d.permissions)} (${esc(d.modeOctal)})</div>
          ${symlinkHtml}
          <div class="sb-insp-label">Modified</div>
          <div class="sb-insp-val">${esc(formatDate(d.mtimeMs))}</div>
          <div class="sb-insp-label">Changed</div>
          <div class="sb-insp-val">${esc(formatDate(d.ctimeMs))}</div>
          ${hashHtml}
        </div>
      </div>
      ${extraCardHtml}`;

    setHtmlIfChanged(body, html);
  }

  let inspectLoadingTimer = null;
  async function inspectItem(targetPath, { includeHash = false, includeFolderSize = false } = {}) {
    if (!targetPath) return;
    state.inspectedPath = targetPath;
    renderFileList();

    if (inspectLoadingTimer) clearTimeout(inspectLoadingTimer);
    if (!state.inspectedData) {
      inspectLoadingTimer = setTimeout(() => {
        state.inspecting = true;
        renderInspector();
      }, 150);
    }

    try {
      const data = await apiGet('/api/inspect', {
        root: '/',
        path: targetPath,
        includeHash,
        includeFolderSize,
      });
      if (state.inspectedPath === targetPath) {
        state.inspectedData = data;
      }
    } catch (err) {
      showToast(`Inspect error: ${err.message}`);
    } finally {
      if (inspectLoadingTimer) clearTimeout(inspectLoadingTimer);
      state.inspecting = false;
      renderInspector();
    }
  }

  async function loadCurrentDirectory({ silent = false, pushHistory = false } = {}) {
    if (!state.currentDir) return;
    try {
      const res = await apiGet('/api/list', {
        root: '/',
        path: state.currentDir,
        showHidden: state.settings.showHidden,
        sortBy: state.settings.sortBy,
        sortDir: state.settings.sortDir,
        limit: 1000,
      });

      state.currentDir = res.path || state.currentDir;
      state.parentPath = res.parentPath;
      state.entries = res.entries || [];
      state.totalEntries = res.total || 0;
      state.truncated = Boolean(res.truncated);

      if (pushHistory) {
        if (state.history[state.historyIndex] !== state.currentDir) {
          state.history = state.history.slice(0, state.historyIndex + 1);
          state.history.push(state.currentDir);
          state.historyIndex = state.history.length - 1;
        }
      }

      // Prune selections that no longer exist
      const validPaths = new Set(state.entries.map((e) => e.path));
      for (const p of [...state.selectedPaths]) {
        if (!validPaths.has(p)) {
          state.selectedPaths.delete(p);
        }
      }

      renderHeaderAndNav();
      renderFileList();

      if (!state.inspectedPath || (!validPaths.has(state.inspectedPath) && state.inspectedPath !== state.currentDir)) {
        await inspectItem(state.currentDir);
      } else if (!silent) {
        await inspectItem(state.inspectedPath);
      }
    } catch (err) {
      if (!silent) {
        showToast(`Failed to open directory: ${err.message}`);
      }
    }
  }

  async function navigateTo(targetDir, { pushHistory = true } = {}) {
    if (!targetDir) return;
    try {
      const st = await apiPost('/api/sidebar/navigate', { path: targetDir });
      applyServerSidebarState(st);
      state.selectedPaths.clear();
      state.searchResults = null;
      state.recursiveQuery = '';
      state.prompt = null;
      renderPromptBar();
      state.inspectedPath = state.currentDir;
      state.inspectedData = null;
      await loadCurrentDirectory({ silent: false, pushHistory });
    } catch (err) {
      showToast(err.message);
    }
  }

  async function runRecursiveSearch() {
    const q = ($('filter-input')?.value || '').trim();
    if (!q) {
      state.searchResults = null;
      state.recursiveQuery = '';
      renderFileList();
      return;
    }
    state.searching = true;
    state.recursiveQuery = q;
    renderFileList();
    try {
      const res = await apiGet('/api/search', {
        root: state.currentDir,
        q,
        showHidden: state.settings.showHidden,
        maxResults: 200,
      });
      state.searchResults = res;
    } catch (err) {
      showToast(`Search failed: ${err.message}`);
    } finally {
      state.searching = false;
      renderFileList();
    }
  }

  async function executePrompt() {
    const p = state.prompt;
    if (!p) return;

    try {
      if (p.mode === 'delete') {
        await apiPost('/api/delete', { root: '/', paths: p.paths });
        const deletedSet = new Set(p.paths);
        for (const delPath of p.paths) {
          state.selectedPaths.delete(delPath);
        }
        state.entries = state.entries.filter((e) => !deletedSet.has(e.path));
        if (deletedSet.has(state.inspectedPath)) {
          state.inspectedPath = state.currentDir;
        }
        showToast(`Deleted ${p.paths.length} item(s)`);
      } else if (p.mode === 'extract') {
        const createSubfolder = Boolean($('prompt-subfolder')?.checked);
        const res = await apiPost('/api/extract', {
          root: '/',
          archivePath: p.archivePath,
          destDir: state.currentDir,
          createSubfolder,
        });
        showToast(`Extracted ${res.entryCount} items to ${res.extractedName}`);
        state.inspectedPath = res.extractedTo;
      } else if (p.mode === 'compress') {
        const archiveName = ($('prompt-input')?.value || '').trim();
        const format = $('prompt-format')?.value || 'zip';
        const res = await apiPost('/api/compress', {
          root: '/',
          sourcePaths: p.paths,
          destDir: state.currentDir,
          archiveName,
          format,
        });
        showToast(`Created archive ${res.name} (${formatBytes(res.size)})`);
        state.inspectedPath = res.path;
      } else {
        const val = ($('prompt-input')?.value || '').trim();
        if (!val) {
          showToast('Please enter a value');
          return;
        }
        if (p.mode === 'new-file') {
          const res = await apiPost('/api/create-file', {
            root: '/',
            parentDir: state.currentDir,
            name: val,
          });
          showToast(`Created file ${res.name}`);
          state.inspectedPath = res.path;
        } else if (p.mode === 'new-folder') {
          const res = await apiPost('/api/create-directory', {
            root: '/',
            parentDir: state.currentDir,
            name: val,
          });
          showToast(`Created folder ${res.name}`);
          state.inspectedPath = res.path;
        } else if (p.mode === 'rename') {
          const res = await apiPost('/api/rename', {
            root: '/',
            oldPath: p.targetPath,
            newName: val,
          });
          showToast(`Renamed to ${res.name}`);
          state.inspectedPath = res.path;
        } else if (p.mode === 'duplicate') {
          const res = await apiPost('/api/duplicate', {
            root: '/',
            path: p.targetPath,
            newName: val,
          });
          showToast(`Duplicated as ${res.name}`);
          state.inspectedPath = res.path;
        } else if (p.mode === 'chmod') {
          const res = await apiPost('/api/chmod', {
            root: '/',
            path: p.targetPath,
            mode: val,
          });
          showToast(`Permissions updated to ${res.modeOctal}`);
        } else if (p.mode === 'bookmark-label') {
          const st = await apiPost('/api/sidebar/bookmark', {
            path: p.targetPath,
            label: val,
          });
          applyServerSidebarState(st);
          renderHeaderAndNav();
          showToast(`Updated bookmark "${val}"`);
        }
      }

      state.prompt = null;
      renderPromptBar();
      renderHeaderAndNav();
      renderFileList();
      await loadCurrentDirectory({ silent: true });
    } catch (err) {
      showToast(err.message);
    }
  }

  // Event Delegation
  document.addEventListener('click', async (e) => {
    if (e.target.id === 'prompt-bar') {
      state.prompt = null;
      renderPromptBar();
      return;
    }

    const sortBtn = e.target.closest('[data-sort]');
    if (sortBtn) {
      const col = sortBtn.dataset.sort;
      const nextDir =
        state.settings.sortBy === col && state.settings.sortDir === 'asc'
          ? 'desc'
          : 'asc';
      const st = await apiPost('/api/sidebar/settings', {
        sortBy: col,
        sortDir: nextDir,
      });
      applyServerSidebarState(st);
      await loadCurrentDirectory({ silent: false });
      return;
    }

    if (e.target.closest('#btn-prompt-confirm')) {
      await executePrompt();
      return;
    }

    if (e.target.closest('#btn-prompt-cancel')) {
      state.prompt = null;
      renderPromptBar();
      return;
    }

    const checkEl = e.target.closest('[data-check-path]');
    if (checkEl) {
      e.stopPropagation();
      const p = checkEl.dataset.checkPath;
      if (checkEl.checked) {
        state.selectedPaths.add(p);
      } else {
        state.selectedPaths.delete(p);
      }
      renderHeaderAndNav();
      renderFileList();
      return;
    }

    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
      e.stopPropagation();
      const action = actionBtn.dataset.action;
      const targetPath = actionBtn.dataset.path || '';
      const targetName =
        actionBtn.dataset.name || targetPath.split('/').pop() || '';

      if (action === 'exit-search') {
        state.searchResults = null;
        state.recursiveQuery = '';
        renderFileList();
        return;
      }
      if (action === 'download-item') {
        await triggerDownloadPaths([targetPath]);
        return;
      }
      if (action === 'upload-into-dir') {
        pendingUploadTargetDir = targetPath || state.currentDir;
        $('upload-files-input')?.click();
        return;
      }
      if (action === 'copy-abs') {
        await navigator.clipboard?.writeText(targetPath);
        showToast(`Copied path: ${targetPath}`);
        return;
      }
      if (action === 'copy-name') {
        await navigator.clipboard?.writeText(targetName);
        showToast(`Copied name: ${targetName}`);
        return;
      }
      if (action === 'quick-bookmark' || action === 'toggle-bookmark') {
        if (isBookmarked(targetPath)) {
          const st = await apiPost('/api/sidebar/unbookmark', { path: targetPath });
          applyServerSidebarState(st);
          showToast(`Removed bookmark: ${targetName}`);
        } else {
          const st = await apiPost('/api/sidebar/bookmark', {
            path: targetPath,
            label: targetName,
          });
          applyServerSidebarState(st);
          showToast(`Bookmarked: ${targetName}`);
        }
        renderHeaderAndNav();
        renderFileList();
        renderInspector();
        return;
      }
      if (action === 'remove-bookmark') {
        const st = await apiPost('/api/sidebar/unbookmark', { path: targetPath });
        applyServerSidebarState(st);
        renderHeaderAndNav();
        renderFileList();
        renderInspector();
        showToast('Bookmark removed');
        return;
      }
      if (action === 'edit-bookmark') {
        state.prompt = {
          mode: 'bookmark-label',
          targetPath,
          initialValue: actionBtn.dataset.label || targetName,
          placeholder: 'Bookmark label',
        };
        renderPromptBar();
        return;
      }
      if (action === 'zip-item') {
        state.prompt = {
          mode: 'compress',
          paths: [targetPath],
          initialValue: `${targetName}.zip`,
        };
        renderPromptBar();
        return;
      }
      if (action === 'extract-item') {
        state.prompt = {
          mode: 'extract',
          archivePath: targetPath,
          archiveName: targetName,
        };
        renderPromptBar();
        return;
      }
      if (action === 'duplicate') {
        const res = await apiPost('/api/duplicate', {
          root: '/',
          path: targetPath,
        });
        showToast(`Duplicated as ${res.name}`);
        state.inspectedPath = res.path;
        await loadCurrentDirectory({ silent: false });
        return;
      }
      if (action === 'rename') {
        state.prompt = {
          mode: 'rename',
          targetPath,
          targetName,
          initialValue: targetName,
          placeholder: 'New name',
        };
        renderPromptBar();
        return;
      }
      if (action === 'delete-item') {
        state.prompt = {
          mode: 'delete',
          paths: [targetPath],
        };
        renderPromptBar();
        return;
      }
      if (action === 'toggle-exec') {
        const res = await apiPost('/api/chmod', {
          root: '/',
          path: targetPath,
          mode: 'toggle-exec',
        });
        showToast(`Permissions: ${res.permissions} (${res.modeOctal})`);
        await loadCurrentDirectory({ silent: false });
        return;
      }
      if (action === 'chmod-prompt') {
        state.prompt = {
          mode: 'chmod',
          targetPath,
          targetName,
          initialValue: actionBtn.dataset.mode || '755',
          placeholder: '755 or 644',
        };
        renderPromptBar();
        return;
      }
      if (action === 'calc-folder-size') {
        await inspectItem(targetPath, { includeFolderSize: true });
        return;
      }
      if (action === 'calc-hash') {
        await inspectItem(targetPath, { includeHash: true });
        return;
      }
    }

    const navEl = e.target.closest('[data-nav-path]');
    if (navEl) {
      await navigateTo(navEl.dataset.navPath, { pushHistory: true });
      return;
    }

    const fileRow = e.target.closest('[data-row-path]');
    if (fileRow) {
      const rowPath = fileRow.dataset.rowPath;
      const isDir = fileRow.dataset.rowIsdir === '1';
      if (isDir) {
        await navigateTo(rowPath, { pushHistory: true });
      } else {
        await inspectItem(rowPath);
      }
    }
  });

  document.addEventListener('keydown', async (e) => {
    if (!state.prompt) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      state.prompt = null;
      renderPromptBar();
    } else if (e.key === 'Enter' && e.target.id === 'prompt-input') {
      e.preventDefault();
      await executePrompt();
    }
  });

  // Top Navigation Buttons
  $('btn-back')?.addEventListener('click', async () => {
    if (state.historyIndex > 0) {
      state.historyIndex--;
      await navigateTo(state.history[state.historyIndex], { pushHistory: false });
    }
  });

  $('btn-forward')?.addEventListener('click', async () => {
    if (state.historyIndex < state.history.length - 1) {
      state.historyIndex++;
      await navigateTo(state.history[state.historyIndex], { pushHistory: false });
    }
  });

  $('btn-up')?.addEventListener('click', async () => {
    if (state.parentPath) {
      await navigateTo(state.parentPath, { pushHistory: true });
    }
  });

  $('btn-home')?.addEventListener('click', async () => {
    if (state.homeDir) {
      await navigateTo(state.homeDir, { pushHistory: true });
    }
  });

  $('btn-refresh')?.addEventListener('click', async () => {
    showToast('Refreshing folder…');
    await loadCurrentDirectory({ silent: false });
  });

  $('btn-edit-path')?.addEventListener('click', () => {
    $('path-display')?.classList.add('hidden');
    const form = $('path-form');
    const inp = $('path-input');
    if (form && inp) {
      form.classList.remove('hidden');
      inp.value = state.currentDir;
      inp.focus();
      inp.select();
    }
  });

  $('btn-cancel-path')?.addEventListener('click', () => {
    $('path-form')?.classList.add('hidden');
    $('path-display')?.classList.remove('hidden');
  });

  $('path-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const target = ($('path-input')?.value || '').trim();
    $('path-form')?.classList.add('hidden');
    $('path-display')?.classList.remove('hidden');
    if (target) {
      await navigateTo(target, { pushHistory: true });
    }
  });

  $('btn-copy-cwd')?.addEventListener('click', async () => {
    if (!state.currentDir) return;
    await navigator.clipboard?.writeText(state.currentDir);
    showToast(`Copied directory path: ${state.currentDir}`);
  });

  const handleBookmarkCurrent = async () => {
    if (!state.currentDir) return;
    if (isBookmarked(state.currentDir)) {
      const st = await apiPost('/api/sidebar/unbookmark', { path: state.currentDir });
      applyServerSidebarState(st);
      showToast('Removed bookmark for current directory');
    } else {
      const st = await apiPost('/api/sidebar/bookmark', { path: state.currentDir });
      applyServerSidebarState(st);
      showToast(`Bookmarked ${state.currentDir}`);
    }
    renderHeaderAndNav();
    renderInspector();
  };

  $('btn-bookmark-cwd')?.addEventListener('click', handleBookmarkCurrent);
  $('btn-add-bookmark')?.addEventListener('click', handleBookmarkCurrent);

  // Header Toggles
  $('chk-hidden')?.addEventListener('change', async (e) => {
    const st = await apiPost('/api/sidebar/settings', {
      showHidden: e.target.checked,
    });
    applyServerSidebarState(st);
    await loadCurrentDirectory({ silent: false });
  });

  $('chk-inspector')?.addEventListener('change', async (e) => {
    const st = await apiPost('/api/sidebar/settings', {
      inspectorOpen: e.target.checked,
    });
    applyServerSidebarState(st);
  });

  $('chk-live')?.addEventListener('change', (e) => {
    state.live = e.target.checked;
  });

  // Search & Filter
  $('filter-input')?.addEventListener('input', (e) => {
    state.filterText = e.target.value || '';
    if (!state.filterText.trim() && state.searchResults) {
      state.searchResults = null;
      state.recursiveQuery = '';
    }
    renderFileList();
  });

  $('filter-input')?.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      await runRecursiveSearch();
    }
  });

  $('btn-recursive-search')?.addEventListener('click', runRecursiveSearch);

  $('btn-clear-search')?.addEventListener('click', () => {
    state.filterText = '';
    state.searchResults = null;
    state.recursiveQuery = '';
    if ($('filter-input')) $('filter-input').value = '';
    renderFileList();
  });

  // Select All Checkbox
  $('chk-select-all')?.addEventListener('change', (e) => {
    const visible = getVisibleEntries();
    if (e.target.checked) {
      for (const item of visible) {
        state.selectedPaths.add(item.path);
      }
    } else {
      state.selectedPaths.clear();
    }
    renderHeaderAndNav();
    renderFileList();
  });

  // Toolbar Actions
  $('btn-new-file')?.addEventListener('click', () => {
    state.prompt = {
      mode: 'new-file',
      initialValue: '',
      placeholder: 'filename.ext',
    };
    renderPromptBar();
  });

  $('btn-new-folder')?.addEventListener('click', () => {
    state.prompt = {
      mode: 'new-folder',
      initialValue: '',
      placeholder: 'folder-name',
    };
    renderPromptBar();
  });

  $('btn-upload-files')?.addEventListener('click', () => {
    pendingUploadTargetDir = state.currentDir;
    $('upload-files-input')?.click();
  });

  $('btn-upload-folder')?.addEventListener('click', () => {
    pendingUploadTargetDir = state.currentDir;
    $('upload-folder-input')?.click();
  });

  $('upload-files-input')?.addEventListener('change', async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length) return;
    await uploadFileObjects(pendingUploadTargetDir || state.currentDir, files);
  });

  $('upload-folder-input')?.addEventListener('change', async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length) return;
    await uploadFileObjects(pendingUploadTargetDir || state.currentDir, files);
  });

  $('btn-download-sel')?.addEventListener('click', async () => {
    if (state.selectedPaths.size === 0) return;
    await triggerDownloadPaths([...state.selectedPaths]);
  });

  // Drag-and-drop bookmark reordering
  let draggingBookmarkPath = '';
  let dropTargetEl = null;
  let dropPosition = '';

  function clearBookmarkDropIndicator() {
    if (dropTargetEl) {
      dropTargetEl.classList.remove('drop-before', 'drop-after');
      dropTargetEl = null;
    }
    dropPosition = '';
  }

  const bookmarkListEl = $('bookmark-list');
  bookmarkListEl?.addEventListener('dragstart', (e) => {
    if (e.target.closest('button')) {
      e.preventDefault();
      return;
    }
    const item = e.target.closest('[data-bookmark-path]');
    if (!item) return;
    draggingBookmarkPath = item.dataset.bookmarkPath || '';
    if (!draggingBookmarkPath) return;
    item.classList.add('dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/x-fe-bookmark', draggingBookmarkPath);
    }
  });

  bookmarkListEl?.addEventListener('dragover', (e) => {
    if (!draggingBookmarkPath) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'move';
    }
    const item = e.target.closest('[data-bookmark-path]');
    if (!item || item.dataset.bookmarkPath === draggingBookmarkPath) {
      clearBookmarkDropIndicator();
      return;
    }
    const rect = item.getBoundingClientRect();
    const pos = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    if (dropTargetEl !== item || dropPosition !== pos) {
      clearBookmarkDropIndicator();
      dropTargetEl = item;
      dropPosition = pos;
      item.classList.add(pos === 'before' ? 'drop-before' : 'drop-after');
    }
  });

  bookmarkListEl?.addEventListener('dragleave', (e) => {
    if (!draggingBookmarkPath) return;
    if (!bookmarkListEl.contains(e.relatedTarget)) {
      clearBookmarkDropIndicator();
    }
  });

  bookmarkListEl?.addEventListener('drop', async (e) => {
    if (!draggingBookmarkPath) return;
    e.preventDefault();
    e.stopPropagation();

    const sourcePath = draggingBookmarkPath;
    const item = e.target.closest('[data-bookmark-path]');
    const targetPath = item ? item.dataset.bookmarkPath || '' : '';
    const pos =
      item && targetPath
        ? e.clientY < item.getBoundingClientRect().top + item.getBoundingClientRect().height / 2
          ? 'before'
          : 'after'
        : 'end';

    clearBookmarkDropIndicator();
    draggingBookmarkPath = '';

    if (sourcePath === targetPath) return;
    const prevBookmarks = [...state.bookmarks];
    const fromIdx = prevBookmarks.findIndex((b) => b.path === sourcePath);
    if (fromIdx === -1) return;

    const nextBookmarks = [...prevBookmarks];
    const [moved] = nextBookmarks.splice(fromIdx, 1);

    if (pos === 'end' || !targetPath) {
      nextBookmarks.push(moved);
    } else {
      const targetIdx = nextBookmarks.findIndex((b) => b.path === targetPath);
      if (targetIdx === -1) {
        nextBookmarks.push(moved);
      } else {
        const insertIdx = pos === 'before' ? targetIdx : targetIdx + 1;
        nextBookmarks.splice(insertIdx, 0, moved);
      }
    }

    const changed = nextBookmarks.some((b, idx) => b.path !== prevBookmarks[idx]?.path);
    if (!changed) return;

    state.bookmarks = nextBookmarks;
    renderHeaderAndNav();

    try {
      const st = await apiPost('/api/sidebar/bookmarks/reorder', {
        paths: nextBookmarks.map((b) => b.path),
      });
      applyServerSidebarState(st);
      renderHeaderAndNav();
    } catch (err) {
      state.bookmarks = prevBookmarks;
      renderHeaderAndNav();
      showToast(`Reorder failed: ${err.message}`);
    }
  });

  bookmarkListEl?.addEventListener('dragend', () => {
    clearBookmarkDropIndicator();
    draggingBookmarkPath = '';
    bookmarkListEl.querySelectorAll('.dragging').forEach((el) => el.classList.remove('dragging'));
  });

  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => {
    if (draggingBookmarkPath || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    $('drop-overlay')?.classList.remove('hidden');
  });

  document.addEventListener('dragover', (e) => {
    if (draggingBookmarkPath || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });

  document.addEventListener('dragleave', () => {
    if (draggingBookmarkPath) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      $('drop-overlay')?.classList.add('hidden');
    }
  });

  document.addEventListener('drop', async (e) => {
    if (draggingBookmarkPath) return;
    dragDepth = 0;
    $('drop-overlay')?.classList.add('hidden');
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    const rowEl = e.target.closest('[data-row-path]');
    let targetDir = state.currentDir;
    if (rowEl && rowEl.dataset.rowIsdir === '1' && rowEl.dataset.rowPath) {
      targetDir = rowEl.dataset.rowPath;
    }
    const items = await collectDroppedFiles(e.dataTransfer);
    await uploadFileObjects(targetDir, items);
  });

  $('btn-copy-sel')?.addEventListener('click', () => {
    if (state.selectedPaths.size === 0) return;
    state.clipboard = {
      mode: 'copy',
      paths: [...state.selectedPaths],
    };
    renderHeaderAndNav();
    updateStatusBar(getVisibleEntries().length);
    showToast(`Copied ${state.clipboard.paths.length} item(s) to clipboard`);
  });

  $('btn-cut-sel')?.addEventListener('click', () => {
    if (state.selectedPaths.size === 0) return;
    state.clipboard = {
      mode: 'move',
      paths: [...state.selectedPaths],
    };
    renderHeaderAndNav();
    updateStatusBar(getVisibleEntries().length);
    showToast(`Cut ${state.clipboard.paths.length} item(s) to clipboard`);
  });

  $('btn-clear-clip')?.addEventListener('click', () => {
    state.clipboard = null;
    renderHeaderAndNav();
    updateStatusBar(getVisibleEntries().length);
  });

  $('btn-paste')?.addEventListener('click', async () => {
    if (!state.clipboard || state.clipboard.paths.length === 0) return;
    try {
      const res = await apiPost('/api/transfer', {
        root: '/',
        sourcePaths: state.clipboard.paths,
        destDir: state.currentDir,
        mode: state.clipboard.mode,
      });
      const verb = state.clipboard.mode === 'move' ? 'Moved' : 'Copied';
      if (state.clipboard.mode === 'move') {
        state.clipboard = null;
      }
      showToast(`${verb} ${res.count} item(s) into ${state.currentDir}`);
      await loadCurrentDirectory({ silent: false });
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btn-zip-sel')?.addEventListener('click', () => {
    if (state.selectedPaths.size === 0) return;
    const paths = [...state.selectedPaths];
    const baseName =
      paths.length === 1
        ? paths[0].split('/').pop() || 'archive'
        : state.currentDir.split('/').pop() || 'archive';
    state.prompt = {
      mode: 'compress',
      paths,
      initialValue: `${baseName}.zip`,
    };
    renderPromptBar();
  });

  $('btn-delete-sel')?.addEventListener('click', () => {
    if (state.selectedPaths.size === 0) return;
    state.prompt = {
      mode: 'delete',
      paths: [...state.selectedPaths],
    };
    renderPromptBar();
  });

  async function init() {
    window.FEIcons?.hydrateIcons(document);
    try {
      const st = await apiGet('/api/sidebar/state');
      applyServerSidebarState(st);
      await loadCurrentDirectory({ silent: false, pushHistory: true });
    } catch (err) {
      showToast(`Init failed: ${err.message}`);
    }

    setInterval(() => {
      if (
        state.live &&
        !document.hidden &&
        !state.prompt &&
        !state.searchResults &&
        !draggingBookmarkPath
      ) {
        loadCurrentDirectory({ silent: true });
      }
    }, POLL_INTERVAL_MS);
  }

  init();
})();
