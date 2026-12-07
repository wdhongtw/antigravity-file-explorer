/**
 * @fileoverview Session File Explorer Frontend (`explorer_ui`).
 *
 * - Top clickable root-folder rows supporting session workspaces, project folders,
 *   MCP-registered session folders (`folder_*`), and brain/artifact directory.
 * - Expandable hierarchical folder tree + recursive search within selected root.
 * - Opens files directly in the built-in AuxPane File Preview (`fileView`).
 * - Scoped inline file mutations (New File, New Folder, Rename, Delete).
 */
(() => {
  const POLL_INTERVAL_MS = 4000;
  const MAX_TREE_DEPTH = 32;
  const $ = (id) => document.getElementById(id);
  const iconSvg = (name, size = 14, className = '') =>
    window.FEIcons?.svg(name, { size, className }) || '';

  const state = {
    conversationId: '',
    projectId: '',
    projectName: '',
    roots: [],
    selectedRootPath: '',
    rootsExpanded: null, // null = auto (>1 roots expanded), boolean = manual override persisted per conversation
    uiStateSavingCount: 0,
    selectedItemPath: '',
    selectedItemIsDir: false,
    showHidden: true,
    live: true,
    // Per-root expanded directory paths: Map<rootPath, Set<dirPath>>
    expandedByRoot: new Map(),
    // Cached directory listings: Map<`${rootPath}::${dirPath}::${showHidden}`, Array<Entry>>
    dirCache: new Map(),
    loadingDirs: new Set(),
    searchQuery: '',
    searchResults: null,
    searching: false,
    // Inline mutation state: { mode: 'new-file'|'new-folder'|'rename'|'delete', targetDir, targetPath, targetName }
    mutation: null,
  };

  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function setHtmlIfChanged(el, nextHtml) {
    if (!el) return;
    if (el._lastHtml !== nextHtml) {
      el.innerHTML = nextHtml;
      el._lastHtml = nextHtml;
    }
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
  }

  const urlParams = new URLSearchParams(window.location.search);
  const sidecarToken = urlParams.get('token') || window.__SIDECAR_TOKEN__ || '';

  function syncThemeScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #18181b)';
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
  syncThemeScheme();
  window.addEventListener('message', (event) => {
    if (event.data?.type === 'theme-change') {
      const vars = event.data.payload?.cssVariables || {};
      for (const [key, value] of Object.entries(vars)) {
        document.documentElement.style.setProperty(key, value);
      }
      syncThemeScheme();
    }
  });
  new MutationObserver(syncThemeScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  function resolveConversationId() {
    return urlParams.get('conversationId') || window.sidecar?.conversationId || '';
  }

  async function apiGet(path, params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        qs.set(k, String(v));
      }
    }
    const url = qs.toString() ? `${path}?${qs.toString()}` : path;
    const headers = {};
    if (sidecarToken) {
      headers['X-Sidecar-Token'] = sidecarToken;
    }
    const res = await fetch(url, { method: 'GET', headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function apiPost(path, body = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (sidecarToken) {
      headers['X-Sidecar-Token'] = sidecarToken;
    }
    const res = await fetch(path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }

  function sourceTagText(src) {
    switch (src) {
      case 'workspace':
        return 'Workspace';
      case 'project':
        return 'Project';
      case 'mcp':
        return 'MCP';
      case 'artifact':
        return 'Artifact';
      default:
        return src;
    }
  }

  function getExpandedSet(rootPath) {
    if (!state.expandedByRoot.has(rootPath)) {
      state.expandedByRoot.set(rootPath, new Set([rootPath]));
    }
    return state.expandedByRoot.get(rootPath);
  }

  function cacheKey(rootPath, dirPath) {
    return `${rootPath}::${dirPath}::${state.showHidden}`;
  }

  function pruneExpandedAndCachePrefix(rootPath, oldPrefix, newPrefix = '') {
    const exp = getExpandedSet(rootPath);
    for (const dirPath of [...exp]) {
      if (dirPath === oldPrefix || dirPath.startsWith(`${oldPrefix}/`)) {
        exp.delete(dirPath);
        if (newPrefix) {
          exp.add(newPrefix + dirPath.slice(oldPrefix.length));
        }
      }
    }
    for (const k of [...state.dirCache.keys()]) {
      if (k.startsWith(`${rootPath}::${oldPrefix}`)) {
        state.dirCache.delete(k);
      }
    }
  }

  function removeCachedChildEntry(rootPath, childPath) {
    const idx = childPath.lastIndexOf('/');
    const parentDir = idx > 0 ? childPath.slice(0, idx) : rootPath;
    const key = cacheKey(rootPath, parentDir);
    const list = state.dirCache.get(key);
    if (Array.isArray(list)) {
      state.dirCache.set(
        key,
        list.filter((entry) => entry.path !== childPath)
      );
    }
  }

  /**
   * Opens a file in the built-in AuxPane File Preview (`fileView`).
   */
  function openInNativeFileViewer(absPath, rawUri = '') {
    const fileUri =
      rawUri || (absPath.startsWith('file://') ? absPath : `file://${absPath}`);
    const fileName = absPath.split('/').pop() || absPath;

    if (window.sidecar?.ui?.toggleAuxPane) {
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: fileUri });
      showToast(`Opened ${fileName}`);
      return;
    }
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(
        { type: 'toggle-aux-pane', payload: { tabType: 'fileView', uri: fileUri } },
        '*'
      );
      showToast(`Opened ${fileName}`);
      return;
    }
    navigator.clipboard?.writeText(absPath);
    showToast(`Copied path: ${absPath}`);
  }

  function triggerDownload(rootPath, targetPath) {
    if (!rootPath || !targetPath) return;
    const filename = targetPath.split('/').filter(Boolean).pop() || 'download';
    const url = new URL('/api/download-page', window.location.origin);
    url.searchParams.set('root', rootPath);
    url.searchParams.append('path', targetPath);
    if (sidecarToken) {
      url.searchParams.set('token', sidecarToken);
    }
    const popup = window.open(url.toString(), '_blank');
    if (popup) {
      showToast(`Downloading ${filename}…`);
      return;
    }
    showToast('Popup blocked — please allow popups to download files');
  }

  let pendingUploadTargetDir = '';

  async function uploadFileObjects(rootPath, targetDir, fileItems) {
    if (!rootPath || !targetDir || !fileItems || fileItems.length === 0) return;
    try {
      showToast(`Uploading ${fileItems.length} file(s)…`);
      let uploadedCount = 0;
      for (const item of fileItems) {
        const file = item.file || item;
        const relPath =
          item.relPath || file.webkitRelativePath || file.name || 'uploaded-file';
        const qs = new URLSearchParams({
          root: rootPath,
          targetDir,
          relPath,
        });
        const headers = { 'Content-Type': 'application/octet-stream' };
        if (sidecarToken) {
          headers['X-Sidecar-Token'] = sidecarToken;
        }
        const buf = await file.arrayBuffer();
        const res = await fetch(`/api/upload?${qs.toString()}`, {
          method: 'POST',
          headers,
          body: buf,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        uploadedCount += data.count || 1;
      }
      getExpandedSet(rootPath).add(targetDir);
      showToast(`Uploaded ${uploadedCount} file(s)`);
      await refreshExpandedDirectories(rootPath, { silent: true });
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

  function isRootsExpanded() {
    if (state.roots.length === 0) return false;
    if (state.rootsExpanded !== null) return state.rootsExpanded;
    return state.roots.length > 1;
  }

  function renderHeaderAndRoots() {
    if ($('count-roots')) {
      $('count-roots').textContent = String(state.roots.length);
    }

    const headerEl = document.querySelector('.header');
    const toggleBtn = $('btn-toggle-roots');
    const chevronEl = $('root-toggle-chevron');
    const summaryEl = $('root-active-summary');
    const listWrapEl = $('root-list-wrap');
    const listEl = $('root-list');
    const toolbarEl = $('explorer-toolbar');

    const canExpand = state.roots.length > 0;
    const expanded = isRootsExpanded();

    headerEl?.classList.toggle('is-expanded', expanded);
    if (toggleBtn) {
      toggleBtn.disabled = !canExpand;
      toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }
    if (chevronEl) {
      chevronEl.classList.toggle('hidden', !canExpand);
      chevronEl.innerHTML = iconSvg(expanded ? 'chevron-down' : 'chevron-right', 12);
    }
    listWrapEl?.classList.toggle('hidden', !expanded);

    if (state.roots.length === 0) {
      setHtmlIfChanged(listEl, '');
      setHtmlIfChanged(summaryEl, '');
      summaryEl?.removeAttribute('title');
      toolbarEl.classList.add('hidden');
      return;
    }

    const rowsHtml = state.roots
      .map((r) => {
        const isSelected = r.path === state.selectedRootPath;
        const sourceBadges = r.sources
          .map((s) => `<span class="source-pill src-${esc(s)}">${esc(sourceTagText(s))}</span>`)
          .join('');

        const rightBadges = [];
        if (isSelected) {
          rightBadges.push('<span class="source-pill src-active">Active</span>');
        }
        if (!r.existsOnDisk) {
          rightBadges.push('<span class="source-pill src-missing">Missing</span>');
        }

        const labelHtml =
          r.label && r.label !== r.name
            ? `<span class="root-row-label">· ${esc(r.label)}</span>`
            : '';

        return `
          <div
            class="root-row${isSelected ? ' active' : ''}"
            data-select-root="${esc(r.path)}"
            role="option"
            tabindex="0"
            aria-selected="${isSelected ? 'true' : 'false'}"
            title="${esc(r.path)}"
          >
            <div class="root-row-top">
              <div class="root-row-title-group">
                <span class="root-active-dot" aria-hidden="true"></span>
                ${sourceBadges}
                <span class="root-row-name">${esc(r.name)}</span>
                ${labelHtml}
              </div>
              <div class="root-row-badges">${rightBadges.join('')}</div>
            </div>
            <div class="root-row-bottom">
              <code class="root-row-path">${esc(r.displayPath)}</code>
              <button
                type="button"
                class="row-btn icon-only root-copy-btn"
                data-action="copy-root-path"
                data-path="${esc(r.path)}"
                title="Copy absolute root path"
                aria-label="Copy absolute root path"
              >${iconSvg('copy', 12)}</button>
            </div>
          </div>`;
      })
      .join('');

    setHtmlIfChanged(listEl, rowsHtml);

    const activeRoot = state.roots.find((r) => r.path === state.selectedRootPath);
    if (!activeRoot) {
      setHtmlIfChanged(summaryEl, '');
      summaryEl?.removeAttribute('title');
      toolbarEl.classList.add('hidden');
      return;
    }

    if (summaryEl) {
      const statusPill = !activeRoot.existsOnDisk
        ? '<span class="source-pill src-missing">Missing</span>'
        : `<span class="source-pill src-${esc(activeRoot.primarySource)}">${esc(sourceTagText(activeRoot.primarySource))}</span>`;
      summaryEl.title = activeRoot.path || activeRoot.displayPath || '';
      setHtmlIfChanged(
        summaryEl,
        `${statusPill}
         <span class="active-root-name">${esc(activeRoot.name)}</span>
         <span class="active-root-path">${esc(activeRoot.displayPath)}</span>`
      );
    }

    toolbarEl.classList.remove('hidden');
  }

  function getActiveParentDirForCreate() {
    if (!state.selectedRootPath) return '';
    if (!state.selectedItemPath) return state.selectedRootPath;
    if (state.selectedItemIsDir) return state.selectedItemPath;
    const idx = state.selectedItemPath.lastIndexOf('/');
    if (idx > 0 && state.selectedItemPath.startsWith(state.selectedRootPath)) {
      const parent = state.selectedItemPath.slice(0, idx);
      if (parent.startsWith(state.selectedRootPath)) return parent;
    }
    return state.selectedRootPath;
  }

  function renderMutationBar() {
    const bar = $('mutation-bar');
    const m = state.mutation;
    if (!m) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }

    bar.classList.remove('hidden');
    const relTarget =
      m.targetDir && m.targetDir.startsWith(state.selectedRootPath)
        ? m.targetDir.slice(state.selectedRootPath.length).replace(/^\/+/, '') || '/'
        : '/';

    if (m.mode === 'delete') {
      const relItem =
        m.targetPath.startsWith(state.selectedRootPath)
          ? m.targetPath.slice(state.selectedRootPath.length).replace(/^\/+/, '')
          : m.targetName;
      bar.innerHTML = `
        <div class="mutation-card danger-card">
          <div class="mutation-title">Delete <code>${esc(relItem)}</code> permanently?</div>
          <div class="mutation-controls">
            <button type="button" id="btn-mutation-confirm" class="ghost-btn danger">Delete</button>
            <button type="button" id="btn-mutation-cancel" class="ghost-btn">Cancel</button>
          </div>
        </div>`;
      $('btn-mutation-confirm')?.focus();
      return;
    }

    const titleText =
      m.mode === 'new-file'
        ? `New file in <code>${esc(relTarget)}</code>`
        : m.mode === 'new-folder'
        ? `New folder in <code>${esc(relTarget)}</code>`
        : `Rename <code>${esc(m.targetName)}</code>`;

    const placeholder =
      m.mode === 'new-file'
        ? 'filename.ext'
        : m.mode === 'new-folder'
        ? 'folder-name'
        : 'new-name';

    const confirmLabel = m.mode === 'rename' ? 'Rename' : 'Create';

    bar.innerHTML = `
      <div class="mutation-card">
        <div class="mutation-title">${titleText}</div>
        <div class="mutation-controls">
          <input
            id="mutation-input"
            type="text"
            class="mutation-input"
            placeholder="${esc(placeholder)}"
            value="${esc(m.initialValue || '')}"
            autocomplete="off"
          >
          <button type="button" id="btn-mutation-confirm" class="ghost-btn primary">${confirmLabel}</button>
          <button type="button" id="btn-mutation-cancel" class="ghost-btn">Cancel</button>
        </div>
      </div>`;

    const inputEl = $('mutation-input');
    if (inputEl) {
      inputEl.focus();
      inputEl.select();
    }
  }

  function renderTreeRowsHtml(rootPath, dirPath, depth, expandedSet) {
    if (depth > MAX_TREE_DEPTH) return '';
    const key = cacheKey(rootPath, dirPath);
    const entries = state.dirCache.get(key);
    const padLeft = 6 + depth * 14;

    if (!entries) {
      if (state.loadingDirs.has(dirPath)) {
        return `<div class="tree-empty-dir" style="padding-left:${padLeft}px">Loading…</div>`;
      }
      return '';
    }

    if (entries.length === 0) {
      return `<div class="tree-empty-dir" style="padding-left:${padLeft}px">(empty folder)</div>`;
    }

    const htmlParts = [];
    for (const entry of entries) {
      const isExpanded = entry.isDirectory && expandedSet.has(entry.path);
      const isSelected = entry.path === state.selectedItemPath;
      const caret = entry.isDirectory
        ? iconSvg(isExpanded ? 'chevron-down' : 'chevron-right', 11)
        : '';
      const icon = entry.isDirectory
        ? iconSvg(isExpanded ? 'folder-open' : 'folder', 14)
        : iconSvg('file', 14);
      const symlinkBadge = entry.isSymlink ? '<span class="symlink-badge">symlink</span>' : '';

      const relCopyPath = entry.relPath || entry.name;
      const actionsHtml = entry.isDirectory
        ? `
          <button type="button" class="row-btn icon-only" data-action="new-file" data-path="${esc(entry.path)}" title="New file in ${esc(entry.name)}" aria-label="New file in ${esc(entry.name)}">${iconSvg('file-plus', 12)}</button>
          <button type="button" class="row-btn icon-only" data-action="new-folder" data-path="${esc(entry.path)}" title="New folder in ${esc(entry.name)}" aria-label="New folder in ${esc(entry.name)}">${iconSvg('folder-plus', 12)}</button>
          <button type="button" class="row-btn icon-only" data-action="upload-to-dir" data-path="${esc(entry.path)}" title="Upload files into ${esc(entry.name)}" aria-label="Upload files into ${esc(entry.name)}">${iconSvg('upload', 12)}</button>
          <button type="button" class="row-btn icon-only" data-action="download" data-path="${esc(entry.path)}" title="Download folder as .zip" aria-label="Download folder as .zip">${iconSvg('download', 12)}</button>
          <button type="button" class="row-btn icon-only" data-action="copy-path" data-path="${esc(relCopyPath)}" title="Copy relative path" aria-label="Copy relative path">${iconSvg('copy', 12)}</button>
          <button type="button" class="row-btn icon-only" data-action="rename" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Rename" aria-label="Rename">${iconSvg('pencil', 12)}</button>
          <button type="button" class="row-btn icon-only danger" data-action="delete" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Delete" aria-label="Delete">${iconSvg('trash', 12)}</button>`
        : `
          <button type="button" class="row-btn icon-only" data-action="open-file" data-path="${esc(entry.path)}" data-uri="${esc(entry.uri)}" title="Open in native File Preview" aria-label="Open in native File Preview">${iconSvg('open-file', 12)}</button>
          <button type="button" class="row-btn icon-only" data-action="download" data-path="${esc(entry.path)}" title="Download file" aria-label="Download file">${iconSvg('download', 12)}</button>
          <button type="button" class="row-btn icon-only" data-action="copy-path" data-path="${esc(relCopyPath)}" title="Copy relative path" aria-label="Copy relative path">${iconSvg('copy', 12)}</button>
          <button type="button" class="row-btn icon-only" data-action="rename" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Rename" aria-label="Rename">${iconSvg('pencil', 12)}</button>
          <button type="button" class="row-btn icon-only danger" data-action="delete" data-path="${esc(entry.path)}" data-name="${esc(entry.name)}" title="Delete" aria-label="Delete">${iconSvg('trash', 12)}</button>`;

      htmlParts.push(`
        <div
          class="tree-row${entry.isDirectory ? ' is-dir' : ' is-file'}${isSelected ? ' selected' : ''}"
          style="padding-left:${padLeft}px"
          data-row-path="${esc(entry.path)}"
          data-row-uri="${esc(entry.uri)}"
          data-row-isdir="${entry.isDirectory ? '1' : '0'}"
          role="treeitem"
          aria-expanded="${entry.isDirectory ? String(isExpanded) : 'false'}"
        >
          <div class="tree-row-left">
            <span class="tree-caret">${caret}</span>
            <span class="tree-icon ${entry.isDirectory ? 'dir-icon' : 'file-icon'}">${icon}</span>
            <span class="tree-name" title="${esc(entry.relPath || entry.name)}">${esc(entry.name)}</span>
            ${symlinkBadge}
          </div>
          <div class="tree-row-right">
            ${!entry.isDirectory ? `<span class="file-size">${esc(formatBytes(entry.size))}</span>` : ''}
            <div class="row-actions">${actionsHtml}</div>
          </div>
        </div>`);

      if (entry.isDirectory && isExpanded) {
        htmlParts.push(renderTreeRowsHtml(rootPath, entry.path, depth + 1, expandedSet));
      }
    }

    return htmlParts.join('');
  }

  function renderSearchResultsHtml() {
    const container = $('tree-container');
    if (state.searching && !state.searchResults) {
      setHtmlIfChanged(container, '<div class="empty-state">Searching files…</div>');
      return;
    }

    const results = state.searchResults?.results || [];
    const headerHtml = `
      <div class="search-header">
        <span>Search results for <strong>"${esc(state.searchQuery)}"</strong> (${results.length}${state.searchResults?.truncated ? '+' : ''})</span>
        <button type="button" class="ghost-btn sm" id="btn-clear-search">${iconSvg('x', 11)}<span>Clear</span></button>
      </div>`;

    if (results.length === 0) {
      setHtmlIfChanged(
        container,
        headerHtml + '<div class="empty-state">No matching files or folders in this root.</div>'
      );
      return;
    }

    const rowsHtml = results
      .map((entry) => {
        const isSelected = entry.path === state.selectedItemPath;
        const icon = entry.isDirectory ? iconSvg('folder', 14) : iconSvg('file', 14);
        return `
          <div
            class="tree-row${entry.isDirectory ? ' is-dir' : ' is-file'}${isSelected ? ' selected' : ''}"
            data-search-path="${esc(entry.path)}"
            data-row-uri="${esc(entry.uri)}"
            data-row-isdir="${entry.isDirectory ? '1' : '0'}"
          >
            <div class="tree-row-left">
              <span class="tree-icon ${entry.isDirectory ? 'dir-icon' : 'file-icon'}">${icon}</span>
              <span class="tree-name">${esc(entry.name)}</span>
              <span class="tree-relpath" title="${esc(entry.relPath)}">${esc(entry.relPath)}</span>
            </div>
            <div class="tree-row-right">
              ${!entry.isDirectory ? `<span class="file-size">${esc(formatBytes(entry.size))}</span>` : ''}
              <div class="row-actions">
                ${!entry.isDirectory ? `<button type="button" class="row-btn icon-only" data-action="open-file" data-path="${esc(entry.path)}" data-uri="${esc(entry.uri)}" title="Open in native File Preview" aria-label="Open in native File Preview">${iconSvg('open-file', 12)}</button>` : ''}
                <button type="button" class="row-btn icon-only" data-action="download" data-path="${esc(entry.path)}" title="Download" aria-label="Download">${iconSvg('download', 12)}</button>
                <button type="button" class="row-btn icon-only" data-action="reveal-in-tree" data-path="${esc(entry.path)}" data-isdir="${entry.isDirectory ? '1' : '0'}" title="Reveal in tree" aria-label="Reveal in tree">${iconSvg('reveal', 12)}</button>
                <button type="button" class="row-btn icon-only" data-action="copy-path" data-path="${esc(entry.relPath || entry.name)}" title="Copy relative path" aria-label="Copy relative path">${iconSvg('copy', 12)}</button>
              </div>
            </div>
          </div>`;
      })
      .join('');

    setHtmlIfChanged(container, headerHtml + rowsHtml);
  }

  function renderExplorerBody() {
    const container = $('tree-container');
    const activeRoot = state.roots.find((r) => r.path === state.selectedRootPath);

    if (!activeRoot) {
      setHtmlIfChanged(
        container,
        `<div class="empty-state">
          <div>No root folders associated with this session yet.</div>
          <div class="empty-hint">
            Register an on-premise folder using the <code>folder_register</code> MCP tool.
          </div>
        </div>`
      );
      return;
    }

    if (!activeRoot.existsOnDisk) {
      setHtmlIfChanged(
        container,
        `<div class="empty-state">
          <div>Directory does not currently exist on disk:</div>
          <div class="empty-hint"><code>${esc(activeRoot.path)}</code></div>
        </div>`
      );
      return;
    }

    if (state.searchQuery.trim()) {
      renderSearchResultsHtml();
      return;
    }

    const expandedSet = getExpandedSet(activeRoot.path);
    setHtmlIfChanged(
      container,
      renderTreeRowsHtml(activeRoot.path, activeRoot.path, 0, expandedSet)
    );
  }

  async function loadDirectory(rootPath, dirPath, { silent = false, skipRender = false } = {}) {
    if (!rootPath || !dirPath) return;
    let loadingTimer = null;
    const key = cacheKey(rootPath, dirPath);
    if (!silent && !state.dirCache.has(key)) {
      loadingTimer = setTimeout(() => {
        state.loadingDirs.add(dirPath);
        renderExplorerBody();
      }, 120);
    }
    try {
      const res = await apiGet('/api/list', {
        root: rootPath,
        path: dirPath,
        showHidden: state.showHidden,
      });
      if (res.existsOnDisk === false && dirPath !== rootPath) {
        pruneExpandedAndCachePrefix(rootPath, dirPath);
      } else {
        state.dirCache.set(key, res.entries || []);
      }
    } catch (err) {
      if (!silent) {
        showToast(`Failed to list folder: ${err.message}`);
      }
    } finally {
      if (loadingTimer) clearTimeout(loadingTimer);
      state.loadingDirs.delete(dirPath);
      if (!skipRender) {
        renderExplorerBody();
      }
    }
  }

  async function refreshExpandedDirectories(rootPath, { silent = false } = {}) {
    if (!rootPath) return;
    const activeRoot = state.roots.find((r) => r.path === rootPath);
    if (!activeRoot || !activeRoot.existsOnDisk) {
      renderExplorerBody();
      return;
    }
    const expandedSet = getExpandedSet(rootPath);
    expandedSet.add(rootPath);
    await Promise.all(
      [...expandedSet].map((dirPath) =>
        loadDirectory(rootPath, dirPath, { silent, skipRender: true })
      )
    );
    renderExplorerBody();
  }

  let searchTimer = null;
  function triggerSearch() {
    clearTimeout(searchTimer);
    const q = state.searchQuery.trim();
    if (!q || !state.selectedRootPath) {
      state.searchResults = null;
      state.searching = false;
      renderExplorerBody();
      return;
    }
    state.searching = true;
    renderExplorerBody();
    searchTimer = setTimeout(async () => {
      const rootAtStart = state.selectedRootPath;
      const queryAtStart = q;
      try {
        const res = await apiGet('/api/search', {
          root: rootAtStart,
          q: queryAtStart,
          showHidden: state.showHidden,
        });
        if (state.selectedRootPath === rootAtStart && state.searchQuery.trim() === queryAtStart) {
          state.searchResults = res;
        }
      } catch (err) {
        showToast(`Search error: ${err.message}`);
      } finally {
        state.searching = false;
        renderExplorerBody();
      }
    }, 160);
  }

  async function selectRootFolder(nextRootPath) {
    if (!nextRootPath) return;
    const changed = state.selectedRootPath !== nextRootPath;
    state.selectedRootPath = nextRootPath;
    if (changed) {
      state.selectedItemPath = nextRootPath;
      state.selectedItemIsDir = true;
      state.mutation = null;
      renderMutationBar();
    }
    renderHeaderAndRoots();
    if (state.searchQuery.trim()) {
      triggerSearch();
    } else {
      await refreshExpandedDirectories(nextRootPath, { silent: false });
    }
  }

  async function refreshAll({ silent = false } = {}) {
    try {
      const data = await apiGet('/api/roots', {
        conversationId: state.conversationId,
      });
      state.roots = data.folders || [];
      state.projectId = data.projectId || '';
      state.projectName = data.projectName || '';
      if (
        state.uiStateSavingCount === 0 &&
        data.uiState &&
        (data.uiState.rootsExpanded === null ||
          typeof data.uiState.rootsExpanded === 'boolean')
      ) {
        state.rootsExpanded = data.uiState.rootsExpanded;
      }

      if (state.roots.length === 0) {
        state.selectedRootPath = '';
        renderHeaderAndRoots();
        renderExplorerBody();
        return;
      }

      if (!state.roots.some((r) => r.path === state.selectedRootPath)) {
        state.selectedRootPath = state.roots[0].path;
      }

      renderHeaderAndRoots();
      if (!state.searchQuery.trim()) {
        await refreshExpandedDirectories(state.selectedRootPath, { silent });
      }
    } catch (err) {
      if (!silent) {
        setHtmlIfChanged(
          $('tree-container'),
          `<div class="empty-state">Error loading session folders: ${esc(err.message)}</div>`
        );
      }
    }
  }

  async function revealInTree(targetPath, isDir) {
    const rootPath = state.selectedRootPath;
    if (!rootPath || !targetPath.startsWith(rootPath)) return;

    state.searchQuery = '';
    state.searchResults = null;
    if ($('search-input')) $('search-input').value = '';

    const expandedSet = getExpandedSet(rootPath);
    expandedSet.add(rootPath);

    const rel = targetPath.slice(rootPath.length).replace(/^\/+/, '');
    const parts = rel ? rel.split('/') : [];
    const dirCount = isDir ? parts.length : Math.max(0, parts.length - 1);
    let current = rootPath;
    for (let i = 0; i < dirCount; i++) {
      current = `${current}/${parts[i]}`;
      expandedSet.add(current);
    }

    state.selectedItemPath = targetPath;
    state.selectedItemIsDir = isDir;
    await refreshExpandedDirectories(rootPath, { silent: false });
  }

  async function executeMutation() {
    const m = state.mutation;
    if (!m || !state.selectedRootPath) return;

    try {
      if (m.mode === 'delete') {
        await apiPost('/api/delete', {
          root: state.selectedRootPath,
          path: m.targetPath,
        });
        pruneExpandedAndCachePrefix(state.selectedRootPath, m.targetPath);
        removeCachedChildEntry(state.selectedRootPath, m.targetPath);
        showToast(`Deleted ${m.targetName}`);
        if (
          state.selectedItemPath === m.targetPath ||
          state.selectedItemPath.startsWith(`${m.targetPath}/`)
        ) {
          state.selectedItemPath = state.selectedRootPath;
          state.selectedItemIsDir = true;
        }
      } else {
        const inputVal = ($('mutation-input')?.value || '').trim();
        if (!inputVal) {
          showToast('Please enter a name');
          return;
        }
        if (m.mode === 'new-file') {
          const res = await apiPost('/api/create-file', {
            root: state.selectedRootPath,
            parentDir: m.targetDir,
            name: inputVal,
            content: '',
          });
          getExpandedSet(state.selectedRootPath).add(m.targetDir);
          state.selectedItemPath = res.path;
          state.selectedItemIsDir = false;
          showToast(`Created ${res.name}`);
          openInNativeFileViewer(res.path, res.uri);
        } else if (m.mode === 'new-folder') {
          const res = await apiPost('/api/create-directory', {
            root: state.selectedRootPath,
            parentDir: m.targetDir,
            name: inputVal,
          });
          const exp = getExpandedSet(state.selectedRootPath);
          exp.add(m.targetDir);
          exp.add(res.path);
          state.selectedItemPath = res.path;
          state.selectedItemIsDir = true;
          showToast(`Created folder ${res.name}`);
        } else if (m.mode === 'rename') {
          const res = await apiPost('/api/rename', {
            root: state.selectedRootPath,
            oldPath: m.targetPath,
            newName: inputVal,
          });
          pruneExpandedAndCachePrefix(state.selectedRootPath, m.targetPath, res.path);
          state.selectedItemPath = res.path;
          showToast(`Renamed to ${res.name}`);
        }
      }

      state.mutation = null;
      renderMutationBar();
      renderExplorerBody();
      await refreshExpandedDirectories(state.selectedRootPath, { silent: true });
      if (state.searchQuery.trim()) {
        triggerSearch();
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  // Event Delegation
  document.addEventListener('click', async (e) => {
    if (e.target.id === 'mutation-bar') {
      state.mutation = null;
      renderMutationBar();
      return;
    }

    if (e.target.closest('#btn-clear-search')) {
      state.searchQuery = '';
      state.searchResults = null;
      if ($('search-input')) $('search-input').value = '';
      await refreshExpandedDirectories(state.selectedRootPath, { silent: false });
      return;
    }

    if (e.target.closest('#btn-mutation-confirm')) {
      await executeMutation();
      return;
    }

    if (e.target.closest('#btn-mutation-cancel')) {
      state.mutation = null;
      renderMutationBar();
      return;
    }

    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
      e.stopPropagation();
      const action = actionBtn.dataset.action;
      const targetPath = actionBtn.dataset.path || '';
      const targetName = actionBtn.dataset.name || targetPath.split('/').pop() || '';

      if (action === 'open-file') {
        openInNativeFileViewer(targetPath, actionBtn.dataset.uri || '');
        return;
      }
      if (action === 'download') {
        await triggerDownload(state.selectedRootPath, targetPath);
        return;
      }
      if (action === 'upload-to-dir') {
        pendingUploadTargetDir = targetPath || getActiveParentDirForCreate();
        $('upload-files-input')?.click();
        return;
      }
      if (action === 'copy-root-path') {
        try {
          await navigator.clipboard.writeText(targetPath);
          showToast(`Copied root path: ${targetPath}`);
        } catch {
          showToast(targetPath);
        }
        return;
      }
      if (action === 'copy-path') {
        try {
          await navigator.clipboard.writeText(targetPath);
          showToast(`Copied relative path: ${targetPath}`);
        } catch {
          showToast(targetPath);
        }
        return;
      }
      if (action === 'reveal-in-tree') {
        await revealInTree(targetPath, actionBtn.dataset.isdir === '1');
        return;
      }
      if (action === 'new-file' || action === 'new-folder') {
        state.mutation = {
          mode: action,
          targetDir: targetPath || state.selectedRootPath,
          initialValue: '',
        };
        renderMutationBar();
        return;
      }
      if (action === 'rename') {
        state.mutation = {
          mode: 'rename',
          targetPath,
          targetName,
          initialValue: targetName,
        };
        renderMutationBar();
        return;
      }
      if (action === 'delete') {
        state.mutation = {
          mode: 'delete',
          targetPath,
          targetName,
        };
        renderMutationBar();
        return;
      }
    }

    const rootRow = e.target.closest('[data-select-root]');
    if (rootRow) {
      await selectRootFolder(rootRow.dataset.selectRoot);
      return;
    }

    const searchRow = e.target.closest('[data-search-path]');
    if (searchRow) {
      const path = searchRow.dataset.searchPath;
      const isDir = searchRow.dataset.rowIsdir === '1';
      state.selectedItemPath = path;
      state.selectedItemIsDir = isDir;
      if (isDir) {
        await revealInTree(path, true);
      } else {
        renderExplorerBody();
        openInNativeFileViewer(path, searchRow.dataset.rowUri || '');
      }
      return;
    }

    const treeRow = e.target.closest('[data-row-path]');
    if (treeRow) {
      const path = treeRow.dataset.rowPath;
      const isDir = treeRow.dataset.rowIsdir === '1';
      state.selectedItemPath = path;
      state.selectedItemIsDir = isDir;

      if (isDir) {
        const exp = getExpandedSet(state.selectedRootPath);
        if (exp.has(path)) {
          exp.delete(path);
          renderExplorerBody();
        } else {
          exp.add(path);
          const hasCached = state.dirCache.has(cacheKey(state.selectedRootPath, path));
          if (hasCached) {
            renderExplorerBody();
          }
          await loadDirectory(state.selectedRootPath, path, { silent: hasCached });
        }
      } else {
        renderExplorerBody();
        openInNativeFileViewer(path, treeRow.dataset.rowUri || '');
      }
    }
  });

  document.addEventListener('keydown', async (e) => {
    if (state.mutation) {
      if (e.key === 'Escape') {
        e.preventDefault();
        state.mutation = null;
        renderMutationBar();
      } else if (e.key === 'Enter' && e.target.id === 'mutation-input') {
        e.preventDefault();
        await executeMutation();
      }
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      const rootRow = e.target.closest?.('[data-select-root]');
      if (rootRow) {
        e.preventDefault();
        await selectRootFolder(rootRow.dataset.selectRoot);
      }
    }
  });

  $('btn-toggle-roots')?.addEventListener('click', async () => {
    if (state.roots.length === 0) return;
    const nextExpanded = !isRootsExpanded();
    state.rootsExpanded = nextExpanded;
    renderHeaderAndRoots();
    if (!state.conversationId) return;
    state.uiStateSavingCount++;
    try {
      await apiPost('/api/ui-state', {
        conversationId: state.conversationId,
        rootsExpanded: nextExpanded,
      });
    } catch {
      // Keep local toggle state if background persistence fails transiently
    } finally {
      state.uiStateSavingCount = Math.max(0, state.uiStateSavingCount - 1);
    }
  });

  $('chk-hidden')?.addEventListener('change', async (e) => {
    state.showHidden = e.target.checked;
    if (state.searchQuery.trim()) {
      triggerSearch();
    } else {
      await refreshExpandedDirectories(state.selectedRootPath, { silent: false });
    }
  });

  $('search-input')?.addEventListener('input', (e) => {
    state.searchQuery = e.target.value || '';
    triggerSearch();
  });

  $('btn-new-file')?.addEventListener('click', () => {
    if (!state.selectedRootPath) return;
    state.mutation = {
      mode: 'new-file',
      targetDir: getActiveParentDirForCreate(),
      initialValue: '',
    };
    renderMutationBar();
  });

  $('btn-new-folder')?.addEventListener('click', () => {
    if (!state.selectedRootPath) return;
    state.mutation = {
      mode: 'new-folder',
      targetDir: getActiveParentDirForCreate(),
      initialValue: '',
    };
    renderMutationBar();
  });

  $('btn-upload-files')?.addEventListener('click', () => {
    if (!state.selectedRootPath) return;
    pendingUploadTargetDir = getActiveParentDirForCreate();
    $('upload-files-input')?.click();
  });

  $('btn-upload-folder')?.addEventListener('click', () => {
    if (!state.selectedRootPath) return;
    pendingUploadTargetDir = getActiveParentDirForCreate();
    $('upload-folder-input')?.click();
  });

  $('upload-files-input')?.addEventListener('change', async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length || !state.selectedRootPath) return;
    const targetDir = pendingUploadTargetDir || getActiveParentDirForCreate();
    await uploadFileObjects(state.selectedRootPath, targetDir, files);
  });

  $('upload-folder-input')?.addEventListener('change', async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length || !state.selectedRootPath) return;
    const targetDir = pendingUploadTargetDir || getActiveParentDirForCreate();
    await uploadFileObjects(state.selectedRootPath, targetDir, files);
  });

  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => {
    if (!state.selectedRootPath || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    $('drop-overlay')?.classList.remove('hidden');
  });

  document.addEventListener('dragover', (e) => {
    if (!state.selectedRootPath || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });

  document.addEventListener('dragleave', (e) => {
    if (!state.selectedRootPath) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      $('drop-overlay')?.classList.add('hidden');
    }
  });

  document.addEventListener('drop', async (e) => {
    dragDepth = 0;
    $('drop-overlay')?.classList.add('hidden');
    if (!state.selectedRootPath || !e.dataTransfer?.files?.length) return;
    e.preventDefault();
    const rowEl = e.target.closest('[data-row-path]');
    let targetDir = getActiveParentDirForCreate();
    if (rowEl) {
      const rowPath = rowEl.dataset.rowPath;
      const isDir = rowEl.dataset.rowIsdir === '1';
      if (isDir && rowPath) {
        targetDir = rowPath;
      } else if (rowPath) {
        const idx = rowPath.lastIndexOf('/');
        if (idx > 0) targetDir = rowPath.slice(0, idx);
      }
    }
    const items = await collectDroppedFiles(e.dataTransfer);
    await uploadFileObjects(state.selectedRootPath, targetDir, items);
  });

  $('btn-collapse-all')?.addEventListener('click', () => {
    if (!state.selectedRootPath) return;
    state.expandedByRoot.set(state.selectedRootPath, new Set([state.selectedRootPath]));
    renderExplorerBody();
  });

  let lastRefreshAt = 0;
  async function refreshIfActive({ silent = true, minIntervalMs = 0 } = {}) {
    if (state.mutation) return;
    const now = Date.now();
    if (minIntervalMs > 0 && now - lastRefreshAt < minIntervalMs) return;
    lastRefreshAt = now;
    await refreshAll({ silent });
  }

  async function init() {
    window.FEIcons?.hydrateIcons(document);
    state.conversationId = resolveConversationId();
    lastRefreshAt = Date.now();
    await refreshAll({ silent: false });

    // Refresh automatically when the pane becomes visible, focused, or interacted with
    window.addEventListener('focus', () => {
      refreshIfActive({ silent: true, minIntervalMs: 1000 });
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        refreshIfActive({ silent: true, minIntervalMs: 1000 });
      }
    });
    document.addEventListener('mouseenter', () => {
      refreshIfActive({ silent: true, minIntervalMs: 2000 });
    });

    setInterval(() => {
      if (!document.hidden && !state.mutation) {
        refreshIfActive({ silent: true });
      }
    }, POLL_INTERVAL_MS);
  }

  init();
})();
