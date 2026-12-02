const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  getAttachmentKindForFileName,
  getAttachmentMimeType,
} = require('../local-data-boundary.cjs');

const root = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');
const main = read('main.js');
const renderer = read('src/renderer.js');
const preload = read('preload.js');

const loadPolicyHarness = () => {
  const source = main.slice(
    main.indexOf('const PROVIDER_PARTITION_PREFIX'),
    main.indexOf('function hasActiveMicrophoneLease'),
  );
  const sessions = new Map();
  const session = {
    fromPartition(partition) {
      if (!sessions.has(partition)) {
        sessions.set(partition, {
          setPermissionCheckHandler() {},
          setPermissionRequestHandler() {},
          on() {},
        });
      }
      return sessions.get(partition);
    },
  };
  const factory = new Function(
    'session',
    'app',
    `${source}\nreturn {
      configureProviderSession,
      getProviderNavigationPolicy,
      isAllowedInjectionUrl,
      isKimiProviderPolicy,
    };`,
  );
  return factory(session, { requestSingleInstanceLock: () => true, quit() {} });
};

test('composer injection refuses authentication-only origins while navigation may still reach them', () => {
  const {
    configureProviderSession,
    getProviderNavigationPolicy,
    isAllowedInjectionUrl,
  } = loadPolicyHarness();

  const chatgpt = getProviderNavigationPolicy(configureProviderSession('persist:chatgpt', 'https://chatgpt.com/'));
  assert.equal(isAllowedInjectionUrl(chatgpt, 'https://chatgpt.com/c/123'), true);
  assert.equal(isAllowedInjectionUrl(chatgpt, 'https://auth.openai.com/log-in'), false);

  const gemini = getProviderNavigationPolicy(configureProviderSession('persist:gemini', 'https://gemini.google.com/app'));
  assert.equal(isAllowedInjectionUrl(gemini, 'https://gemini.google.com/app'), true);
  assert.equal(isAllowedInjectionUrl(gemini, 'https://accounts.google.com/signin'), false);

  const copilot = getProviderNavigationPolicy(configureProviderSession('persist:copilot', 'https://copilot.microsoft.com/'));
  assert.equal(isAllowedInjectionUrl(copilot, 'https://login.microsoftonline.com/common/oauth2'), false);
  assert.equal(isAllowedInjectionUrl(copilot, 'https://login.live.com/login'), false);

  const custom = getProviderNavigationPolicy(configureProviderSession('persist:custom-site', 'https://trusted.example/app'));
  assert.equal(isAllowedInjectionUrl(custom, 'https://trusted.example/chat'), true);
  assert.equal(isAllowedInjectionUrl(custom, 'https://elsewhere.example/'), false);
});

test('main and renderer authentication-origin lists stay aligned', () => {
  const parseAuthOnlyOrigins = (source) => {
    const match = source.match(/const AUTH_ONLY_ORIGINS = new Set\(\[([\s\S]*?)\]\);/);
    assert.ok(match, 'AUTH_ONLY_ORIGINS is missing');
    return [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]).sort();
  };
  assert.deepEqual(parseAuthOnlyOrigins(main), parseAuthOnlyOrigins(renderer));
});

test('Kimi send-click support is limited to the built-in Kimi provider policy', () => {
  const {
    configureProviderSession,
    getProviderNavigationPolicy,
    isKimiProviderPolicy,
  } = loadPolicyHarness();

  const kimi = getProviderNavigationPolicy(configureProviderSession('persist:kimi', 'https://www.kimi.com/'));
  assert.equal(isKimiProviderPolicy(kimi), true);
  assert.equal(isKimiProviderPolicy(getProviderNavigationPolicy(
    configureProviderSession('persist:chatgpt', 'https://chatgpt.com/'),
  )), false);
  assert.equal(isKimiProviderPolicy(getProviderNavigationPolicy(
    configureProviderSession('persist:custom-site', 'https://kimi.example/'),
  )), false);
  assert.equal(isKimiProviderPolicy(null), false);
});

test('attachment inspection rejects unsupported extensions before they can join the queue', () => {
  const start = main.indexOf('ipcMain.handle("attachments:inspect"');
  const end = main.indexOf('ipcMain.handle("guest:click-kimi-send"', start);
  assert.ok(start >= 0 && end > start, 'attachment inspection handler is missing');
  const handler = main.slice(start, end);

  assert.match(handler, /getAttachmentKindForFileName\(resolvedPath\)/);
  assert.match(handler, /reason: "unsupported-file-type"/);
  assert.match(handler, /attachmentKind/);
  assert.match(renderer, /inspection\?\.attachmentKind/);
  assert.match(renderer, /kinds\.get\(file\)/);

  const accept = read('src/index.html').match(/id="attachmentInput"[^>]*accept="([^"]+)"/)?.[1] || '';
  assert.match(accept, /\.png/);
  assert.match(accept, /\.flac/);
  assert.match(accept, /\.pdf/);
  assert.doesNotMatch(accept, /\.svg|image\/\*|audio\/\*/);
});

test('attachment uploads accept only supported image, audio, and PDF suffixes', () => {
  const supported = {
    'photo.PNG': ['image', 'image/png'],
    'photo.jpeg': ['image', 'image/jpeg'],
    'animation.gif': ['image', 'image/gif'],
    'scan.webp': ['image', 'image/webp'],
    'voice.webm': ['audio', 'audio/webm'],
    'voice.ogg': ['audio', 'audio/ogg'],
    'voice.mp3': ['audio', 'audio/mpeg'],
    'voice.wav': ['audio', 'audio/wav'],
    'voice.m4a': ['audio', 'audio/mp4'],
    'voice.aac': ['audio', 'audio/aac'],
    'voice.flac': ['audio', 'audio/flac'],
    'report.pdf': ['document', 'application/pdf'],
  };
  for (const [fileName, [kind, mimeType]] of Object.entries(supported)) {
    assert.equal(getAttachmentKindForFileName(fileName), kind, fileName);
    assert.equal(getAttachmentMimeType(fileName), mimeType, fileName);
  }
  assert.equal(getAttachmentKindForFileName('/tmp/Qask Attachments/voice.mp3'), 'audio');

  for (const fileName of ['report.exe', 'notes.md', 'archive.zip', 'script.cjs', 'no-extension', '', '.env']) {
    assert.equal(getAttachmentKindForFileName(fileName), null, fileName);
    assert.equal(getAttachmentMimeType(fileName), '', fileName);
  }
});

test('only the trusted shell window may attach provider webviews', () => {
  assert.match(
    main,
    /contents\.on\("will-attach-webview", \(event, webPreferences, params\) => \{\s*if \(!mainWindow \|\| contents !== mainWindow\.webContents\) \{[\s\S]*?event\.preventDefault\(\)/,
  );
});

test('main-process guest IPC requires a provider policy bound to the guest session and current origin', () => {
  assert.match(main, /function getTrustedGuestProviderPolicy\(guest, \{ injection = false \} = \{\}\)/);
  assert.match(main, /const policy = getProviderNavigationPolicy\(guest\.session\);/);
  assert.match(main, /guest\.hostWebContents !== mainWindow\.webContents/);
  assert.match(main, /const allowed = injection\s*\? isAllowedInjectionUrl\(policy, currentUrl\)\s*: isAllowedProviderUrl\(policy, currentUrl\);/);
});

test('Kimi send-click IPC rejects every non-Kimi or unverified guest target', () => {
  const start = main.indexOf('ipcMain.handle("guest:click-kimi-send"');
  const end = main.indexOf('ipcMain.handle("attachments:upload-to-guest"', start);
  assert.ok(start >= 0 && end > start, 'Kimi click handler is missing');
  const handler = main.slice(start, end);

  assert.match(handler, /getTrustedGuestProviderPolicy\(guest, \{ injection: true \}\)/);
  assert.match(handler, /if \(!isKimiProviderPolicy\(policy\)\)/);
  assert.doesNotMatch(handler, /isHttpsUrl/);
});

test('attachment upload IPC fails closed on unverified guests, unsupported types, and renderer-supplied names', () => {
  const start = main.indexOf('ipcMain.handle("attachments:upload-to-guest"');
  const end = main.indexOf('ipcMain.handle("attachments:persist"', start);
  assert.ok(start >= 0 && end > start, 'attachment upload handler is missing');
  const handler = main.slice(start, end);

  assert.match(handler, /getTrustedGuestProviderPolicy\(guest, \{ injection: true \}\)/);
  assert.match(handler, /requested\.length === 0 \|\| requested\.length > 5/);
  assert.match(handler, /reason: "invalid-file-count"/);
  assert.match(handler, /inspectShellAttachmentPath\(candidate\)\.allowed/);
  assert.match(handler, /reason: "invalid-files"/);
  assert.match(handler, /getAttachmentKindForFileName\(resolvedPath\)/);
  assert.match(handler, /reason: "unsupported-file-type"/);
  assert.match(handler, /type: getAttachmentMimeType\(resolvedPath\)/);
  assert.match(handler, /files: fileEntries\.map\(\(entry\) => entry\.path\)/);
  // The renderer cannot claim a file name or MIME type that differs from the
  // file the main process resolved.
  assert.doesNotMatch(handler, /payload\?\.fileNames|payload\?\.fileTypes|fileNames\[/);
  assert.doesNotMatch(renderer, /fileNames: attachmentManifest|fileTypes: attachmentManifest/);
  assert.match(preload, /uploadToGuest: \(payload\) => ipcRenderer\.invoke\("attachments:upload-to-guest", payload\)/);
});
