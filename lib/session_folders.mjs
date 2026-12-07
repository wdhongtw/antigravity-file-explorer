/**
 * @fileoverview Per-chat session root folder resolver and store for `file-explorer`.
 *
 * Aggregates root folders associated with a conversation from:
 * 1. Session workspace paths (from MCP `_meta['antigravity.google/workspace_paths']`
 *    or queried on demand via `agentapi get-conversation-metadata <id>`)
 * 2. Project folder resources (`~/.gemini/config/projects/<project_id>.json`)
 * 3. Session folders registered via `folder_*` MCP tools, persisted in
 *    `${PLUGIN_DATA}/sessions/<conversationId>.json`
 * 4. Conversation brain / artifact directory (`brain/<conv-id>`)
 */

import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HOME = homedir();

const FOLDER_TOOL_RE =
  /(?:^|_)(folder_(?:register|unregister|list|add|remove))$/;

const DEFAULT_PROJECTS_DIRS = [
  join(HOME, '.gemini', 'config', 'projects'),
  join(HOME, '.gemini', 'config_dev', 'projects'),
];

const METADATA_CACHE_TTL_MS = 30_000;
const METADATA_RETRY_TTL_MS = 5_000;
const metadataCacheByConv = new Map(); // conversationId -> { value, expiresAt }
const inFlightMetadataByConv = new Map(); // conversationId -> Promise<Object>

/**
 * Clears cached conversation metadata (primarily for deterministic tests).
 */
export function clearConversationMetadataCache(conversationId = '') {
  const cleanId = String(conversationId || '').trim();
  if (cleanId) {
    metadataCacheByConv.delete(cleanId);
    inFlightMetadataByConv.delete(cleanId);
    return;
  }
  metadataCacheByConv.clear();
  inFlightMetadataByConv.clear();
}

/**
 * Resolves the executable and argument vector for invoking `agentapi`.
 * Per the Sidecar SDK contract, `ANTIGRAVITY_AGENTAPI_EXE` points to the host
 * binary and must receive `'agentapi'` as its first argument.
 */
export function resolveAgentApiInvocation(args, options = {}) {
  if (options.agentApiBin) {
    const prefix = Array.isArray(options.agentApiArgsPrefix)
      ? options.agentApiArgsPrefix
      : [];
    return {
      file: options.agentApiBin,
      args: [...prefix, ...args],
    };
  }
  const exe = String(process.env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
  if (exe) {
    return {
      file: exe,
      args: ['agentapi', ...args],
    };
  }
  if (String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim()) {
    return {
      file: 'agentapi',
      args: [...args],
    };
  }
  return null;
}

/**
 * Resolves the plugin data directory from `options.pluginDataDir` or `process.env.PLUGIN_DATA`.
 */
export function resolvePluginDataDir(options = {}) {
  const explicit = String(
    options.pluginDataDir || process.env.PLUGIN_DATA || ''
  ).trim();
  if (explicit) return explicit;
  return join(HOME, '.gemini', 'antigravity', 'plugin_data', 'file-explorer');
}

/**
 * Resolves the session JSON file path for `conversationId`.
 */
export function resolveSessionFolderFile(conversationId, options = {}) {
  const cleanId = String(conversationId || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleanId) return '';
  return join(resolvePluginDataDir(options), 'sessions', `${cleanId}.json`);
}

/**
 * Normalizes a directory path (`file://`, `~/`, relative, trailing slashes).
 */
export function normalizeFolderPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('file://')) {
    try {
      trimmed = decodeURIComponent(new URL(trimmed).pathname);
    } catch {
      trimmed = trimmed.replace(/^file:\/\//, '');
    }
  } else if (trimmed === '~') {
    trimmed = HOME;
  } else if (trimmed.startsWith('~/')) {
    trimmed = join(HOME, trimmed.slice(2));
  }
  const resolved = resolve(trimmed);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

/**
 * Formats a concise human-readable path string (`~/...`).
 */
export function formatFolderDisplayPath(folderPath) {
  if (!folderPath) return '';
  if (folderPath === HOME) return '~';
  if (folderPath.startsWith(`${HOME}/`)) {
    return `~/${folderPath.slice(HOME.length + 1)}`;
  }
  return folderPath;
}

/**
 * Queries conversation metadata on demand via `agentapi get-conversation-metadata <id>`,
 * with per-conversation TTL caching and in-flight request deduplication.
 */
export async function queryConversationMetadataOnDemand(
  conversationId,
  options = {}
) {
  if (options.metadata && typeof options.metadata === 'object') {
    return options.metadata;
  }
  const cleanId = String(conversationId || '').trim();
  if (!cleanId || options.skipAgentApi === true) {
    return {};
  }

  const invocation = resolveAgentApiInvocation(
    ['get-conversation-metadata', cleanId],
    options
  );
  if (!invocation) {
    return {};
  }

  const useCache = options.bypassMetadataCache !== true;
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const cacheTtlMs = Number.isFinite(options.cacheTtlMs)
    ? options.cacheTtlMs
    : METADATA_CACHE_TTL_MS;
  const retryTtlMs = Number.isFinite(options.retryTtlMs)
    ? options.retryTtlMs
    : METADATA_RETRY_TTL_MS;

  if (useCache) {
    const hit = metadataCacheByConv.get(cleanId);
    if (hit && nowFn() < hit.expiresAt) {
      return hit.value;
    }
    if (inFlightMetadataByConv.has(cleanId)) {
      return inFlightMetadataByConv.get(cleanId);
    }
  }

  const execPromise = (async () => {
    try {
      const { stdout } = await execFileAsync(invocation.file, invocation.args, {
        timeout: Number.isFinite(options.agentApiTimeoutMs)
          ? options.agentApiTimeoutMs
          : 10_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      const text = String(stdout || '');
      const braceIdx = text.indexOf('{');
      if (braceIdx === -1) return {};
      const parsed = JSON.parse(text.slice(braceIdx));
      return (
        parsed?.response?.conversationMetadata?.metadata ||
        parsed?.conversationMetadata?.metadata ||
        parsed?.metadata ||
        {}
      );
    } catch {
      return {};
    }
  })();

  if (!useCache) {
    return execPromise;
  }

  const trackedPromise = execPromise
    .then((meta) => {
      const hasData = Boolean(
        meta && typeof meta === 'object' && Object.keys(meta).length > 0
      );
      metadataCacheByConv.set(cleanId, {
        value: meta,
        expiresAt: nowFn() + (hasData ? cacheTtlMs : retryTtlMs),
      });
      return meta;
    })
    .finally(() => {
      inFlightMetadataByConv.delete(cleanId);
    });

  inFlightMetadataByConv.set(cleanId, trackedPromise);
  return trackedPromise;
}

/**
 * Extracts normalized workspace folder paths from `CortexTrajectoryMetadata` or array of paths.
 */
export function extractWorkspacePathsFromMetadata(
  metadata,
  explicitWorkspacePaths = []
) {
  const paths = [];
  const seen = new Set();

  const addRaw = (raw) => {
    const norm = normalizeFolderPath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      paths.push(norm);
    }
  };

  if (Array.isArray(explicitWorkspacePaths)) {
    for (const p of explicitWorkspacePaths) {
      if (typeof p === 'string') addRaw(p);
    }
  }

  if (metadata && typeof metadata === 'object') {
    const direct = metadata.workspaceUris ?? metadata.workspace_uris ?? [];
    if (Array.isArray(direct)) {
      for (const u of direct) {
        if (typeof u === 'string') addRaw(u);
      }
    }

    const wsList = metadata.workspaces ?? [];
    if (Array.isArray(wsList)) {
      for (const w of wsList) {
        const u =
          w?.workspaceFolderAbsoluteUri ||
          w?.workspace_folder_absolute_uri ||
          w?.gitRootAbsoluteUri ||
          w?.git_root_absolute_uri;
        if (typeof u === 'string') addRaw(u);
      }
    }
  }

  return paths;
}

/**
 * Extracts folder resources from a `Resources` protojson object.
 */
function extractResourcesArray(resourcesWrapper) {
  const list = resourcesWrapper?.resources;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const r of list) {
    const folderUri =
      r?.folderUri ||
      r?.folder_uri ||
      r?.gitFolder?.folderUri ||
      r?.git_folder?.folder_uri ||
      '';
    const norm = normalizeFolderPath(folderUri);
    if (!norm) continue;
    out.push({
      path: norm,
      isGit: Boolean(r?.gitFolder || r?.git_folder),
      defaultBranch:
        r?.gitFolder?.defaultBranch || r?.git_folder?.default_branch || '',
    });
  }
  return out;
}

/**
 * Reads associated folders for a project (`~/.gemini/config/projects/<projectId>.json`).
 */
export function loadProjectFolders(
  projectId,
  environmentId = '',
  options = {}
) {
  const cleanId = String(projectId || '').trim();
  if (
    !cleanId ||
    cleanId === 'outside-of-project' ||
    cleanId === 'default-cli-project' ||
    cleanId.includes('/') ||
    cleanId.includes('..')
  ) {
    return { projectId: cleanId, projectName: '', folders: [] };
  }

  const projectsDirs = options.projectsDirs || DEFAULT_PROJECTS_DIRS;
  let projJson = null;
  for (const dir of projectsDirs) {
    const candidate = join(dir, `${cleanId}.json`);
    if (existsSync(candidate)) {
      try {
        projJson = JSON.parse(readFileSync(candidate, 'utf-8'));
        break;
      } catch {
        // Ignore malformed project JSON
      }
    }
  }

  if (!projJson || typeof projJson !== 'object') {
    return { projectId: cleanId, projectName: '', folders: [] };
  }

  const projectName = String(projJson.name || '').trim();
  const seen = new Set();
  const folders = [];

  const addFolder = (entry, envName = '') => {
    if (!entry?.path || seen.has(entry.path)) return;
    seen.add(entry.path);
    folders.push({
      path: entry.path,
      isGit: Boolean(entry.isGit),
      defaultBranch: entry.defaultBranch || '',
      envName,
    });
  };

  if (environmentId) {
    const envs = projJson.environments?.environments;
    if (Array.isArray(envs)) {
      const matchedEnv = envs.find((e) => e?.id === environmentId);
      if (matchedEnv) {
        for (const item of extractResourcesArray(matchedEnv.resources)) {
          addFolder(item, matchedEnv.name || '');
        }
      }
    }
  }

  for (const item of extractResourcesArray(
    projJson.projectResources ?? projJson.project_resources
  )) {
    addFolder(item, '');
  }

  return {
    projectId: cleanId,
    projectName,
    folders,
  };
}

/**
 * Resolves the conversation's artifact (`brain/<conversationId>`) directory path.
 */
export function resolveConversationBrainDir(conversationId, options = {}) {
  if (options.artifactsDir) {
    return normalizeFolderPath(options.artifactsDir);
  }
  const cleanId = String(conversationId || '').trim();
  if (!cleanId || cleanId.includes('/') || cleanId.includes('..')) return '';

  const pluginDataDir = resolvePluginDataDir(options);
  const derivedAppDataDir = dirname(dirname(pluginDataDir));
  const appDataDirs = Array.isArray(options.appDataDirs)
    ? options.appDataDirs
    : [derivedAppDataDir];

  for (const root of appDataDirs) {
    if (!root) continue;
    const candidate = join(root, 'brain', cleanId);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  const primaryRoot =
    appDataDirs[0] || derivedAppDataDir || join(HOME, '.gemini', 'antigravity');
  return join(primaryRoot, 'brain', cleanId);
}

/**
 * Extracts a normalized `folder_*` action from a historical trajectory step, or null.
 */
export function extractFolderStepAction(step) {
  if (!step) return null;
  const status = step.status || '';
  if (status && status !== 'CORTEX_STEP_STATUS_DONE') {
    return null;
  }

  if (
    step.type === 'CORTEX_STEP_TYPE_MCP_TOOL' ||
    step.type === 'CORTEX_STEP_TYPE_GENERIC'
  ) {
    const mcpTool = step.mcpTool || step.mcp_tool;
    if (mcpTool?.isError || mcpTool?.is_error) {
      return null;
    }
    const toolCall =
      mcpTool?.toolCall ||
      mcpTool?.tool_call ||
      step.metadata?.toolCall ||
      step.metadata?.tool_call;
    const rawName = toolCall?.name || '';
    const match = FOLDER_TOOL_RE.exec(rawName);
    if (match) {
      const canonicalTool = match[1];
      let args = {};
      const argsJson =
        toolCall?.argumentsJson ?? toolCall?.arguments_json ?? '';
      if (typeof argsJson === 'string' && argsJson.trim()) {
        try {
          args = JSON.parse(argsJson);
        } catch {
          return null;
        }
      } else if (argsJson && typeof argsJson === 'object') {
        args = argsJson;
      }

      return {
        toolCallId: toolCall?.id || '',
        toolName: canonicalTool,
        args,
        createdAt: step.metadata?.createdAt || step.metadata?.created_at || '',
      };
    }
  }

  return null;
}

/**
 * Creates an empty fold state container for session folder tracking.
 */
export function createEmptyFolderFoldState() {
  return {
    mcpEntries: new Map(),
    unregisteredPaths: new Set(),
    nextStepIndex: 0,
    uiState: {
      rootsExpanded: null,
    },
  };
}

/**
 * Applies a single `folder_*` action onto the session folder foldState.
 */
export function applyFolderAction(state, action, stepIndex = 0) {
  if (!action || typeof action !== 'object') return;
  const { toolName, args = {}, createdAt = '' } = action;
  const rawPath = args.path || args.folder_path || args.folderPath || '';
  const folderPath = normalizeFolderPath(rawPath);

  if (toolName === 'folder_register' || toolName === 'folder_add') {
    if (!folderPath) return;
    state.unregisteredPaths.delete(folderPath);
    const prev = state.mcpEntries.get(folderPath);
    const label = String(
      args.label ?? args.description ?? prev?.label ?? ''
    ).trim();

    state.mcpEntries.set(folderPath, {
      path: folderPath,
      label,
      registeredStep: prev ? prev.registeredStep : stepIndex,
      updatedStep: stepIndex,
      updatedAt: createdAt || prev?.updatedAt || '',
    });
    return;
  }

  if (toolName === 'folder_unregister' || toolName === 'folder_remove') {
    if (!folderPath) return;
    state.mcpEntries.delete(folderPath);
    state.unregisteredPaths.add(folderPath);
  }
}

/**
 * Reads persisted session folder state from `${PLUGIN_DATA}/sessions/<conversationId>.json`.
 */
export function readSessionFolderFoldState(conversationId, options = {}) {
  const foldState = createEmptyFolderFoldState();
  const filePath = resolveSessionFolderFile(conversationId, options);
  if (!filePath || !existsSync(filePath)) {
    return foldState;
  }

  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf-8'));
    let maxStep = -1;
    const entries = Array.isArray(raw?.mcpEntries) ? raw.mcpEntries : [];
    for (const item of entries) {
      const folderPath = normalizeFolderPath(item?.path || '');
      if (!folderPath) continue;
      const registeredStep = Number.isFinite(item.registeredStep)
        ? item.registeredStep
        : 0;
      const updatedStep = Number.isFinite(item.updatedStep)
        ? item.updatedStep
        : registeredStep;
      if (updatedStep > maxStep) maxStep = updatedStep;
      foldState.mcpEntries.set(folderPath, {
        path: folderPath,
        label: String(item.label ?? '').trim(),
        registeredStep,
        updatedStep,
        updatedAt: String(item.updatedAt ?? ''),
      });
    }

    const unreg = Array.isArray(raw?.unregisteredPaths)
      ? raw.unregisteredPaths
      : [];
    for (const p of unreg) {
      const norm = normalizeFolderPath(p);
      if (norm) foldState.unregisteredPaths.add(norm);
    }

    foldState.nextStepIndex = Number.isFinite(raw?.nextStepIndex)
      ? Math.max(raw.nextStepIndex, maxStep + 1)
      : Math.max(maxStep + 1, 0);

    if (
      raw?.uiState &&
      typeof raw.uiState === 'object' &&
      typeof raw.uiState.rootsExpanded === 'boolean'
    ) {
      foldState.uiState.rootsExpanded = raw.uiState.rootsExpanded;
    }
  } catch {
    // Ignore corrupted session file
  }

  return foldState;
}

/**
 * Atomically writes `foldState` for `conversationId` to `${PLUGIN_DATA}/sessions/<conversationId>.json`.
 */
export function writeSessionFolderFoldState(
  conversationId,
  foldState,
  options = {}
) {
  const filePath = resolveSessionFolderFile(conversationId, options);
  if (!filePath) return;

  mkdirSync(dirname(filePath), { recursive: true });

  const mcpEntries = [...foldState.mcpEntries.values()].map((item) => ({
    path: item.path,
    label: item.label || '',
    registeredStep: item.registeredStep ?? 0,
    updatedStep: item.updatedStep ?? 0,
    updatedAt: item.updatedAt || '',
  }));

  const rootsExpanded =
    typeof foldState.uiState?.rootsExpanded === 'boolean'
      ? foldState.uiState.rootsExpanded
      : null;

  const payload = {
    conversationId: String(conversationId || '').trim(),
    nextStepIndex: foldState.nextStepIndex ?? mcpEntries.length,
    updatedAt: new Date().toISOString(),
    mcpEntries,
    unregisteredPaths: [...foldState.unregisteredPaths],
    ...(rootsExpanded !== null ? { uiState: { rootsExpanded } } : {}),
  };

  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
    renameSync(tmpPath, filePath);
  } finally {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

/**
 * Updates and persists per-conversation UI preferences (e.g. `rootsExpanded`)
 * in `${PLUGIN_DATA}/sessions/<conversationId>.json`.
 */
export function setSessionFolderUiState(
  conversationId,
  patch = {},
  options = {}
) {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId) {
    throw new Error('conversationId is required.');
  }
  const foldState = readSessionFolderFoldState(cleanId, options);
  if (
    patch.rootsExpanded === null ||
    typeof patch.rootsExpanded === 'boolean'
  ) {
    foldState.uiState.rootsExpanded = patch.rootsExpanded;
  }
  writeSessionFolderFoldState(cleanId, foldState, options);
  return {
    conversationId: cleanId,
    uiState: { ...foldState.uiState },
  };
}

/**
 * Resolves all root folders associated with a conversation (workspace URIs,
 * project folders, MCP-registered session folders, and brain/artifact directory).
 */
export async function getSessionFolderState(
  conversationId,
  pendingAction = null,
  options = {}
) {
  const foldState = readSessionFolderFoldState(conversationId, options);

  if (pendingAction) {
    const stepIndex = foldState.nextStepIndex++;
    applyFolderAction(foldState, pendingAction, stepIndex);
    if (conversationId) {
      writeSessionFolderFoldState(conversationId, foldState, options);
    }
  }

  const metadata = await queryConversationMetadataOnDemand(
    conversationId,
    options
  );
  const workspacePaths = extractWorkspacePathsFromMetadata(
    metadata,
    options.workspacePaths
  );

  const projectId = String(
    metadata.projectId || metadata.project_id || ''
  ).trim();
  const environmentId = String(
    metadata.environmentId || metadata.environment_id || ''
  ).trim();
  const projectInfo = loadProjectFolders(projectId, environmentId, options);

  const brainDir =
    options.includeBrainDir === false
      ? ''
      : resolveConversationBrainDir(conversationId, options);

  const byPath = new Map();
  let insertionOrder = 0;

  const ensureEntry = (folderPath, source, extra = {}) => {
    if (!folderPath || foldState.unregisteredPaths.has(folderPath)) return null;
    let item = byPath.get(folderPath);
    if (!item) {
      item = {
        path: folderPath,
        uri: `file://${folderPath}`,
        name: basename(folderPath) || '/',
        displayPath: formatFolderDisplayPath(folderPath),
        label: '',
        sources: [],
        primarySource: source,
        registeredStep: -1,
        updatedStep: -1,
        updatedAt: '',
        existsOnDisk: existsSync(folderPath),
        _orderIdx: insertionOrder++,
      };
      byPath.set(folderPath, item);
    }
    if (!item.sources.includes(source)) {
      item.sources.push(source);
    }
    if (extra.label && !item.label) {
      item.label = extra.label;
    }
    if (extra.overrideLabel) {
      item.label = extra.overrideLabel;
    }
    if (
      typeof extra.registeredStep === 'number' &&
      extra.registeredStep >= 0
    ) {
      item.registeredStep = extra.registeredStep;
    }
    if (typeof extra.updatedStep === 'number' && extra.updatedStep >= 0) {
      item.updatedStep = extra.updatedStep;
    }
    if (extra.updatedAt) {
      item.updatedAt = extra.updatedAt;
    }
    return item;
  };

  for (const wsPath of workspacePaths) {
    ensureEntry(wsPath, 'workspace');
  }

  for (const pf of projectInfo.folders) {
    ensureEntry(pf.path, 'project', {
      label: projectInfo.projectName || pf.envName || '',
    });
  }

  for (const mcpItem of foldState.mcpEntries.values()) {
    ensureEntry(mcpItem.path, 'mcp', {
      overrideLabel: mcpItem.label || undefined,
      registeredStep: mcpItem.registeredStep,
      updatedStep: mcpItem.updatedStep,
      updatedAt: mcpItem.updatedAt,
    });
  }

  if (brainDir) {
    ensureEntry(brainDir, 'artifact', {
      label: 'Brain & Artifacts',
    });
  }

  const allFolders = [...byPath.values()];
  const sourceOrder = { workspace: 1, project: 2, mcp: 3, artifact: 4 };

  const folders = allFolders.map((item) => {
    const isMcp = item.sources.includes('mcp');
    const primarySource = item.sources.includes('workspace')
      ? 'workspace'
      : item.sources.includes('project')
      ? 'project'
      : isMcp
      ? 'mcp'
      : 'artifact';
    return {
      ...item,
      primarySource,
      isMcpRegistered: isMcp,
    };
  });

  folders.sort((a, b) => {
    const aIsArtifactOnly =
      a.primarySource === 'artifact' && !a.isMcpRegistered;
    const bIsArtifactOnly =
      b.primarySource === 'artifact' && !b.isMcpRegistered;
    if (aIsArtifactOnly !== bIsArtifactOnly) {
      return aIsArtifactOnly ? 1 : -1;
    }
    const orderA = sourceOrder[a.primarySource] || 99;
    const orderB = sourceOrder[b.primarySource] || 99;
    if (orderA !== orderB) return orderA - orderB;
    if (b.updatedStep !== a.updatedStep) return b.updatedStep - a.updatedStep;
    if (a._orderIdx !== b._orderIdx) return a._orderIdx - b._orderIdx;
    return a.path.localeCompare(b.path);
  });

  const cleanFolders = folders.map(({ _orderIdx, ...rest }) => rest);

  return {
    conversationId,
    projectId: projectInfo.projectId,
    projectName: projectInfo.projectName,
    uiState: { ...foldState.uiState },
    folders: cleanFolders,
  };
}
