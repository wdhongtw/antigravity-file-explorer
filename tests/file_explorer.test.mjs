import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  chmodPathInRoot,
  compressItemsInRoot,
  createDirectoryInRoot,
  createFileInRoot,
  deletePathInRoot,
  duplicatePathInRoot,
  extractArchiveInRoot,
  inspectPathInRoot,
  listDirectoryInRoot,
  prepareDownloadInRoot,
  renamePathInRoot,
  resolveScopedPath,
  searchFilesInRoot,
  transferItemsInRoot,
  uploadFilesInRoot,
} from '../lib/file_service.mjs';
import {
  clearConversationMetadataCache,
  extractFolderStepAction,
  getSessionFolderState,
  normalizeFolderPath,
  queryConversationMetadataOnDemand,
  resolveAgentApiInvocation,
  setSessionFolderUiState,
} from '../lib/session_folders.mjs';
import { SidebarStore } from '../lib/sidebar_store.mjs';
import { handleToolCall } from '../mcp/folder_mcp.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('normalizeFolderPath normalizes file://, tilde, and trailing slashes', () => {
  assert.equal(
    normalizeFolderPath('file:///tmp/example/dir///'),
    '/tmp/example/dir'
  );
  assert.equal(normalizeFolderPath('/'), '/');
});

test('getSessionFolderState aggregates workspace, project, MCP, and brain folders in PLUGIN_DATA', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'fe-test-'));
  try {
    const wsDir = join(tempRoot, 'ws-repo');
    const projDir = join(tempRoot, 'proj-extra');
    const mcpDir1 = join(tempRoot, 'mcp-one');
    const mcpDir2 = join(tempRoot, 'mcp-two');
    const projectsDir = join(tempRoot, 'projects');
    const appDataDir = join(tempRoot, 'appdata');
    const pluginDataDir = join(appDataDir, 'plugin_data', 'file-explorer');
    const convId = 'conv-12345678';
    const brainDir = join(appDataDir, 'brain', convId);

    for (const d of [
      wsDir,
      projDir,
      mcpDir1,
      mcpDir2,
      projectsDir,
      brainDir,
      pluginDataDir,
    ]) {
      mkdirSync(d, { recursive: true });
    }

    writeFileSync(
      join(projectsDir, 'proj-abc.json'),
      JSON.stringify({
        id: 'proj-abc',
        name: 'Demo Project',
        projectResources: {
          resources: [
            { folderUri: `file://${wsDir}` },
            { gitFolder: { folderUri: `file://${projDir}` } },
          ],
        },
      }),
      'utf-8'
    );

    const metadata = {
      projectId: 'proj-abc',
      workspaceUris: [`file://${wsDir}`],
    };

    const meta = {
      'antigravity.google/conversation_id': convId,
      'antigravity.google/workspace_paths': [wsDir],
      'antigravity.google/artifacts_dir': brainDir,
    };

    await handleToolCall(
      {
        name: 'folder_register',
        arguments: { path: mcpDir1, label: 'First Folder' },
        _meta: meta,
      },
      { pluginDataDir, metadata, projectsDirs: [projectsDir] }
    );

    await handleToolCall(
      {
        name: 'folder_register',
        arguments: { path: mcpDir2, label: 'Second Folder' },
        _meta: meta,
      },
      { pluginDataDir, metadata, projectsDirs: [projectsDir] }
    );

    const state = await getSessionFolderState(convId, null, {
      pluginDataDir,
      metadata,
      projectsDirs: [projectsDir],
      appDataDirs: [appDataDir],
    });

    assert.equal(state.folders.length, 5);

    const wsEntry = state.folders.find((f) => f.path === wsDir);
    assert.ok(wsEntry);
    assert.deepEqual(wsEntry.sources, ['workspace', 'project']);

    const mcp1Entry = state.folders.find((f) => f.path === mcpDir1);
    assert.ok(mcp1Entry);
    assert.equal(mcp1Entry.label, 'First Folder');

    const mcp2Entry = state.folders.find((f) => f.path === mcpDir2);
    assert.ok(mcp2Entry);
    assert.equal(mcp2Entry.label, 'Second Folder');

    const brainEntry = state.folders.find((f) => f.path === brainDir);
    assert.ok(brainEntry);
    assert.equal(brainEntry.primarySource, 'artifact');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('folder_unregister removes folder from session state', async () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), 'fe-unreg-'));
  try {
    const convId = 'conv-test';
    const meta = { 'antigravity.google/conversation_id': convId };

    await handleToolCall(
      {
        name: 'folder_register',
        arguments: { path: '/tmp/dir-a', label: 'A' },
        _meta: meta,
      },
      { pluginDataDir, includeBrainDir: false, skipAgentApi: true }
    );
    await handleToolCall(
      {
        name: 'folder_register',
        arguments: { path: '/tmp/dir-b', label: 'B' },
        _meta: meta,
      },
      { pluginDataDir, includeBrainDir: false, skipAgentApi: true }
    );
    await handleToolCall(
      {
        name: 'folder_unregister',
        arguments: { path: '/tmp/dir-b' },
        _meta: meta,
      },
      { pluginDataDir, includeBrainDir: false, skipAgentApi: true }
    );

    const state = await getSessionFolderState(convId, null, {
      pluginDataDir,
      includeBrainDir: false,
      skipAgentApi: true,
    });

    assert.equal(state.folders.length, 1);
    assert.equal(state.folders[0].path, '/tmp/dir-a');
  } finally {
    rmSync(pluginDataDir, { recursive: true, force: true });
  }
});

test('queryConversationMetadataOnDemand invokes ANTIGRAVITY_AGENTAPI_EXE with agentapi subcommand, caches results, and tracks all project folders in declared order', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'fe-agentapi-'));
  const prevExe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  try {
    // 1. Without ANTIGRAVITY_AGENTAPI_EXE or ANTIGRAVITY_LS_ADDRESS (stdio MCP), skip spawning
    delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    assert.equal(
      resolveAgentApiInvocation(['get-conversation-metadata', 'c-none']),
      null
    );

    // 2. With ANTIGRAVITY_AGENTAPI_EXE set, verify ['agentapi', 'get-conversation-metadata', id]
    const projectsDir = join(tempRoot, 'projects');
    const pluginDataDir = join(tempRoot, 'plugin_data');
    const countFile = join(tempRoot, 'calls.txt');
    const dirZ = join(tempRoot, 'z-repo');
    const dirA = join(tempRoot, 'a-sync');
    const dirM = join(tempRoot, 'm-core');
    const dirB = join(tempRoot, 'b-base');
    for (const d of [projectsDir, pluginDataDir, dirZ, dirA, dirM, dirB]) {
      mkdirSync(d, { recursive: true });
    }

    writeFileSync(
      join(projectsDir, 'proj-multi.json'),
      JSON.stringify({
        id: 'proj-multi',
        name: 'multi-repo-proj',
        projectResources: {
          resources: [
            { gitFolder: { folderUri: `file://${dirZ}` } },
            { gitFolder: { folderUri: `file://${dirA}` } },
            { gitFolder: { folderUri: `file://${dirM}` } },
            { folderUri: `file://${dirB}` },
          ],
        },
      }),
      'utf-8'
    );

    const fakeExe = join(tempRoot, 'fake-host-server');
    const fakeScript = `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(countFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] !== 'agentapi' || process.argv[3] !== 'get-conversation-metadata') {
  process.stderr.write('missing agentapi subcommand\\n');
  process.exit(2);
}
const payload = {
  response: {
    conversationMetadata: {
      metadata: {
        projectId: 'proj-multi',
        environmentId: '',
        workspaceUris: [${JSON.stringify(`file://${dirZ}`)}, ${JSON.stringify(`file://${dirA}`)}],
      },
    },
  },
};
setTimeout(() => {
  process.stdout.write(JSON.stringify(payload) + '\\n');
}, 40);
`;
    writeFileSync(fakeExe, fakeScript, 'utf-8');
    chmodSync(fakeExe, 0o755);

    process.env.ANTIGRAVITY_AGENTAPI_EXE = fakeExe;
    clearConversationMetadataCache();

    const inv = resolveAgentApiInvocation([
      'get-conversation-metadata',
      'conv-multi',
    ]);
    assert.deepEqual(inv, {
      file: fakeExe,
      args: ['agentapi', 'get-conversation-metadata', 'conv-multi'],
    });

    // In-flight deduplication: two concurrent calls only spawn once
    const [m1, m2] = await Promise.all([
      queryConversationMetadataOnDemand('conv-multi'),
      queryConversationMetadataOnDemand('conv-multi'),
    ]);
    assert.equal(m1.projectId, 'proj-multi');
    assert.equal(m2.projectId, 'proj-multi');

    // Subsequent call within TTL hits cache without respawning
    const state = await getSessionFolderState('conv-multi', null, {
      pluginDataDir,
      projectsDirs: [projectsDir],
      includeBrainDir: false,
    });
    const callLines = readFileSync(countFile, 'utf-8').trim().split('\n');
    assert.equal(callLines.length, 1);

    // All 4 project folders appear in declared order (workspace+project first, then remaining project folders)
    assert.equal(state.projectId, 'proj-multi');
    assert.equal(state.projectName, 'multi-repo-proj');
    assert.deepEqual(
      state.folders.map((f) => f.path),
      [dirZ, dirA, dirM, dirB]
    );
    assert.deepEqual(state.folders[0].sources, ['workspace', 'project']);
    assert.deepEqual(state.folders[3].sources, ['project']);
  } finally {
    clearConversationMetadataCache();
    if (prevExe === undefined) delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
    else process.env.ANTIGRAVITY_AGENTAPI_EXE = prevExe;
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('setSessionFolderUiState persists per-conversation rootsExpanded across reloads and MCP mutations', async () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), 'fe-uistate-'));
  try {
    const convA = 'conv-ui-a';
    const convB = 'conv-ui-b';

    const initialA = await getSessionFolderState(convA, null, {
      pluginDataDir,
      skipAgentApi: true,
      includeBrainDir: false,
    });
    assert.equal(initialA.uiState.rootsExpanded, null);

    const savedA = setSessionFolderUiState(
      convA,
      { rootsExpanded: false },
      { pluginDataDir }
    );
    assert.equal(savedA.uiState.rootsExpanded, false);

    // Registering a folder via MCP must preserve persisted uiState
    await handleToolCall(
      {
        name: 'folder_register',
        arguments: { path: '/tmp/ui-dir', label: 'UI Dir' },
        _meta: { 'antigravity.google/conversation_id': convA },
      },
      { pluginDataDir, skipAgentApi: true, includeBrainDir: false }
    );

    const reloadedA = await getSessionFolderState(convA, null, {
      pluginDataDir,
      skipAgentApi: true,
      includeBrainDir: false,
    });
    assert.equal(reloadedA.uiState.rootsExpanded, false);
    assert.equal(reloadedA.folders.length, 1);

    // Independent conversation retains its own default (null)
    const stateB = await getSessionFolderState(convB, null, {
      pluginDataDir,
      skipAgentApi: true,
      includeBrainDir: false,
    });
    assert.equal(stateB.uiState.rootsExpanded, null);

    // Flipping back to true persists cleanly
    setSessionFolderUiState(convA, { rootsExpanded: true }, { pluginDataDir });
    const reloadedA2 = await getSessionFolderState(convA, null, {
      pluginDataDir,
      skipAgentApi: true,
      includeBrainDir: false,
    });
    assert.equal(reloadedA2.uiState.rootsExpanded, true);
  } finally {
    rmSync(pluginDataDir, { recursive: true, force: true });
  }
});

test('extractFolderStepAction parses historical DONE MCP tool steps', () => {
  const step = {
    type: 'CORTEX_STEP_TYPE_MCP_TOOL',
    status: 'CORTEX_STEP_STATUS_DONE',
    mcpTool: {
      toolCall: {
        id: 'cmd-1',
        name: 'mcp_file-explorer_folder_folder_register',
        argumentsJson: JSON.stringify({
          path: '/tmp/cli-dir',
          label: 'CLI',
        }),
      },
    },
  };
  const action = extractFolderStepAction(step);
  assert.ok(action);
  assert.equal(action.toolName, 'folder_register');
  assert.equal(action.args.path, '/tmp/cli-dir');
});

test('file_service lists, searches, creates, renames, deletes, and blocks path traversal and symlink escapes', async () => {
  const outer = mkdtempSync(join(tmpdir(), 'fe-fs-'));
  const root = join(outer, 'root');
  const outside = join(outer, 'outside');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.txt'), 'nope', 'utf-8');

  try {
    writeFileSync(join(root, '.hidden-file'), 'secret', 'utf-8');

    const createdDir = await createDirectoryInRoot(root, root, 'src');
    assert.equal(createdDir.relPath, 'src');

    const createdFile = await createFileInRoot(
      root,
      createdDir.path,
      'hello.js',
      'console.log(1);\n'
    );
    assert.equal(createdFile.relPath, 'src/hello.js');

    const listHiddenFalse = await listDirectoryInRoot(root, root, {
      showHidden: false,
    });
    assert.deepEqual(
      listHiddenFalse.entries.map((e) => e.name),
      ['src']
    );

    const listHiddenTrue = await listDirectoryInRoot(root, root, {
      showHidden: true,
    });
    assert.deepEqual(
      listHiddenTrue.entries.map((e) => e.name),
      ['src', '.hidden-file']
    );

    const searchRes = await searchFilesInRoot(root, 'hello', {
      showHidden: false,
    });
    assert.equal(searchRes.results.length, 1);
    assert.equal(searchRes.results[0].relPath, 'src/hello.js');

    const renamed = await renamePathInRoot(root, createdFile.path, 'main.js');
    assert.equal(renamed.relPath, 'src/main.js');
    assert.equal(existsSync(renamed.path), true);

    await deletePathInRoot(root, renamed.path);
    assert.equal(existsSync(renamed.path), false);

    assert.throws(() => {
      resolveScopedPath(root, '/etc/passwd');
    }, /outside the selected root folder/);

    await assert.rejects(async () => {
      await deletePathInRoot(root, root);
    }, /not permitted on the root folder itself/);

    // Symlink escape guard: a symlink inside root pointing outside root cannot be used to mutate files outside root
    const escapeLink = join(root, 'escape_link');
    symlinkSync(outside, escapeLink);
    await assert.rejects(async () => {
      await deletePathInRoot(root, join(escapeLink, 'secret.txt'));
    }, /escapes root folder/);
    assert.equal(existsSync(join(outside, 'secret.txt')), true);

    // Deleting the symlink itself inside root is allowed and does not delete target
    await deletePathInRoot(root, escapeLink);
    assert.equal(existsSync(join(outside, 'secret.txt')), true);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test('file_service supports duplicate, copy/move transfer, chmod, inspect, and zip/tar.gz compress+extract', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fe-ops-'));
  try {
    const dirA = await createDirectoryInRoot(root, root, 'dirA');
    const dirB = await createDirectoryInRoot(root, root, 'dirB');
    const script = await createFileInRoot(
      root,
      dirA.path,
      'run.sh',
      '#!/bin/sh\necho "hello"\n'
    );

    // Duplicate
    const dup = await duplicatePathInRoot(root, script.path);
    assert.equal(dup.name, 'run copy.sh');
    assert.equal(existsSync(dup.path), true);

    // Chmod toggle executable
    const chmodded = await chmodPathInRoot(root, script.path, 'toggle-exec');
    assert.equal(chmodded.isExecutable, true);

    // Inspect with hash and text preview
    const info = await inspectPathInRoot(root, script.path, {
      includeHash: true,
    });
    assert.equal(info.isExecutable, true);
    assert.ok(info.sha256 && info.sha256.length === 64);
    assert.ok(info.textPreview.includes('echo "hello"'));

    // Copy & Move transfer
    const copied = await transferItemsInRoot(root, [script.path], dirB.path, {
      mode: 'copy',
    });
    assert.equal(copied.items.length, 1);
    assert.equal(existsSync(copied.items[0].path), true);
    assert.equal(existsSync(script.path), true);

    const moved = await transferItemsInRoot(root, [dup.path], dirB.path, {
      mode: 'move',
    });
    assert.equal(moved.items.length, 1);
    assert.equal(existsSync(moved.items[0].path), true);
    assert.equal(existsSync(dup.path), false);

    // Zip compression + extraction into subfolder
    const zipRes = await compressItemsInRoot(
      root,
      [dirA.path, dirB.path],
      root,
      'bundle.zip',
      'zip'
    );
    assert.equal(existsSync(zipRes.path), true);
    assert.equal(zipRes.name, 'bundle.zip');

    const archiveInfo = await inspectPathInRoot(root, zipRes.path);
    assert.equal(archiveInfo.isArchive, true);
    assert.ok(
      archiveInfo.archivePreview &&
        Array.isArray(archiveInfo.archivePreview.entries) &&
        archiveInfo.archivePreview.entries.length >= 2
    );

    const extractedZip = await extractArchiveInRoot(root, zipRes.path, root, {
      createSubfolder: true,
    });
    assert.equal(
      existsSync(join(extractedZip.extractedTo, 'dirA', 'run.sh')),
      true
    );

    // Tar.gz compression + extraction
    const tgzRes = await compressItemsInRoot(
      root,
      [dirA.path],
      root,
      'dirA.tar.gz',
      'tar.gz'
    );
    assert.equal(existsSync(tgzRes.path), true);
    const extractedTgz = await extractArchiveInRoot(root, tgzRes.path, root, {
      createSubfolder: true,
    });
    assert.equal(
      existsSync(join(extractedTgz.extractedTo, 'dirA', 'run.sh')),
      true
    );

    // Upload files (raw Buffer + nested relative path + collision auto-rename)
    const uploadRes = await uploadFilesInRoot(root, root, [
      {
        relPath: 'uploaded/nested/hello.txt',
        buffer: Buffer.from('uploaded-content-1', 'utf-8'),
      },
      {
        relPath: 'uploaded/nested/hello.txt',
        contentBase64: Buffer.from('uploaded-content-2', 'utf-8').toString(
          'base64'
        ),
      },
    ]);
    assert.equal(uploadRes.count, 2);
    assert.equal(uploadRes.items[0].relPath, 'uploaded/nested/hello.txt');
    assert.equal(
      uploadRes.items[1].relPath,
      'uploaded/nested/hello copy.txt'
    );

    // Download single file (raw buffer)
    const singleDl = await prepareDownloadInRoot(root, [
      uploadRes.items[0].path,
    ]);
    assert.equal(singleDl.isArchiveBundle, false);
    assert.equal(singleDl.filename, 'hello.txt');
    assert.equal(singleDl.buffer.toString('utf-8'), 'uploaded-content-1');

    // Download directory or multi-item selection (.zip archive)
    const dirDl = await prepareDownloadInRoot(root, [join(root, 'uploaded')]);
    assert.equal(dirDl.isArchiveBundle, true);
    assert.equal(dirDl.filename, 'uploaded.zip');
    assert.equal(dirDl.contentType, 'application/zip');
    assert.ok(dirDl.buffer.length > 0);
    // Verify PK zip magic header (0x50 0x4b)
    assert.equal(dirDl.buffer[0], 0x50);
    assert.equal(dirDl.buffer[1], 0x4b);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SidebarStore defaults to home directory and persists bookmarks, recents, and settings', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'fe-sidebar-'));
  try {
    const storeFile = join(tempDir, 'sidebar_state.json');
    const customBookmarkDir = join(tempDir, 'my-bookmark');
    mkdirSync(customBookmarkDir, { recursive: true });

    const store = new SidebarStore({ filePath: storeFile });
    const initial = store.getState();
    assert.equal(initial.currentDir, initial.homeDir);
    assert.ok(initial.bookmarks.some((b) => b.path === initial.homeDir));
    assert.equal(
      initial.bookmarks.some((b) => b.path === join(initial.homeDir, 'Projects')),
      false
    );
    assert.ok(
      initial.bookmarks.some(
        (b) => b.path === normalizeFolderPath(tmpdir()) && b.label === 'Temp'
      )
    );

    const afterAdd = store.addBookmark(customBookmarkDir, 'Custom Dir');
    assert.ok(
      afterAdd.bookmarks.some(
        (b) => b.path === customBookmarkDir && b.label === 'Custom Dir'
      )
    );

    // Reorder bookmarks: move customBookmarkDir to front and keep omitted entries intact
    const afterReorder = store.reorderBookmarks([customBookmarkDir]);
    assert.equal(afterReorder.bookmarks[0].path, customBookmarkDir);
    assert.equal(afterReorder.bookmarks.length, afterAdd.bookmarks.length);
    assert.ok(afterReorder.bookmarks.some((b) => b.path === initial.homeDir));

    const afterNav = store.setCurrentDir(customBookmarkDir);
    assert.equal(afterNav.currentDir, customBookmarkDir);
    assert.equal(afterNav.recentDirs[0].path, customBookmarkDir);

    const afterSettings = store.updateSettings({
      showHidden: true,
      sortBy: 'size',
      sortDir: 'desc',
    });
    assert.equal(afterSettings.settings.showHidden, true);
    assert.equal(afterSettings.settings.sortBy, 'size');
    assert.equal(afterSettings.settings.sortDir, 'desc');

    // Reload from disk to verify persistence
    const store2 = new SidebarStore({ filePath: storeFile });
    const reloaded = store2.getState();
    assert.equal(reloaded.currentDir, customBookmarkDir);
    assert.equal(reloaded.settings.showHidden, true);
    assert.equal(reloaded.bookmarks[0].path, customBookmarkDir);

    const afterRemove = store2.removeBookmark(customBookmarkDir);
    assert.equal(
      afterRemove.bookmarks.some((b) => b.path === customBookmarkDir),
      false
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log(`PASS: ${t.name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${t.name}`);
    console.error(err);
  }
}
if (failed > 0) {
  process.exit(1);
}
console.log(`All ${tests.length} tests passed.`);
