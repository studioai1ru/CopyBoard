import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const ROOT = process.cwd();
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const WAIT_LIMIT_MS = 15_000;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

async function waitFor(check, description, timeout = WAIT_LIMIT_MS) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
}

class CdpClient {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', reject, { once: true });
    });
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description || 'Browser evaluation failed');
    }
    return response.result.value;
  }

  close() {
    this.socket.close();
  }
}

const mockSource = String.raw`
(() => {
  const surface = new URLSearchParams(location.search).get('surface');
  const originalMatchMedia = window.matchMedia.bind(window);
  window.matchMedia = (query) => {
    const result = originalMatchMedia(query);
    if (query !== '(prefers-color-scheme: dark)' || !surface?.startsWith('quick-access')) {
      return result;
    }
    return {
      matches: true,
      media: result.media,
      onchange: null,
      addListener: result.addListener?.bind(result),
      removeListener: result.removeListener?.bind(result),
      addEventListener: result.addEventListener.bind(result),
      removeEventListener: result.removeEventListener.bind(result),
      dispatchEvent: result.dispatchEvent.bind(result)
    };
  };
  const stale = [{
    id: 'legacy-local',
    type: 'text',
    content: 'THIS STALE LOCALSTORAGE ENTRY MUST NOT RETURN',
    preview: 'THIS STALE LOCALSTORAGE ENTRY MUST NOT RETURN',
    timestamp: '2020-01-01T00:00:00.000Z'
  }];
  try {
    localStorage.setItem('clipboardHistory', JSON.stringify(stale));
    localStorage.setItem('appLanguage', 'ru');
    localStorage.removeItem('copyboard.appearance');
    localStorage.removeItem('copyboard.resolvedAppearance');
  } catch {}

  const initialFavorite = {
    id: 'favorite-short',
    label: 'Короткий',
    content: 'Короткий',
    icon: 'text',
    displayMode: 'icon-text',
    createdAt: '2026-08-13T10:00:00.000Z'
  };
  const state = {
    settings: {
      language: 'ru',
      theme: 'system',
      viewMode: 'grid',
      closeBehavior: 'minimize',
      startMinimized: false,
      autoStart: false,
      showTrayNotifications: true,
      quickAccessEnabled: true,
      showQuickAccessEdge: true,
      maxItems: 100,
      autoDelete: 'never'
    },
    history: [],
    favorites: [initialFavorite],
    calls: [],
    runtimeReadyFailures: 3,
    resolvedTheme: 'light',
    edgeVisible: true,
    editorItem: null
  };
  const callbacks = new Map();
  const listeners = new Map();
  let callbackId = 100;

  const copy = (value) => structuredClone(value);
  const emit = (channel, payload) => {
    for (const id of listeners.get(channel) || []) {
      callbacks.get(id)?.({ event: channel, id, payload: copy(payload) });
    }
  };
  const setListeners = (channel, ids) => {
    listeners.set(channel, ids);
  };
  const removeListener = (channel, id) => {
    setListeners(channel, (listeners.get(channel) || []).filter((value) => value !== id));
  };
  const notifyHistoryChanged = () => window.dispatchEvent(new CustomEvent('copyboard:history.changed.native'));

  globalThis.isTauri = true;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: removeListener };
  window.__TAURI_INTERNALS__ = {
    transformCallback(callback, once = false) {
      callbackId += 1;
      const id = callbackId;
      callbacks.set(id, (value) => {
        callback?.(value);
        if (once) callbacks.delete(id);
      });
      return id;
    },
    unregisterCallback(id) {
      callbacks.delete(id);
    },
    convertFileSrc(value) {
      return value;
    },
    async invoke(command, args = {}) {
      state.calls.push({ command, args: copy(args), at: performance.now() });
      if (command === 'plugin:event|listen') {
        setListeners(args.event, [...(listeners.get(args.event) || []), args.handler]);
        return args.handler;
      }
      if (command === 'plugin:event|unlisten') {
        removeListener(args.event, args.eventId);
        return null;
      }
      switch (command) {
        case 'runtime_ready':
          if (state.runtimeReadyFailures > 0) {
            state.runtimeReadyFailures -= 1;
            throw new Error('Native state is not managed yet');
          }
          return true;
        case 'window_ready':
        case 'window_hide':
        case 'window_show':
        case 'window_minimize':
        case 'window_toggle_maximize':
        case 'window_close':
          return true;
        case 'window_is_maximized':
          return false;
        case 'settings_get':
          return copy(state.settings);
        case 'settings_save':
          Object.assign(state.settings, args.partial || {});
          return copy(state.settings);
        case 'settings_get_language':
          return state.settings.language;
        case 'settings_get_resolved_theme':
          return state.resolvedTheme;
        case 'settings_set_language':
          state.settings.language = args.language;
          return true;
        case 'settings_set_auto_start':
        case 'settings_set_hotkeys':
        case 'settings_set_close_mode':
        case 'settings_set_launch_hidden':
          return true;
        case 'settings_get_auto_start':
          return false;
        case 'settings_get_auto_start_status':
          return { openAtLogin: false, openAsHidden: false };
        case 'settings_get_hotkeys':
          return {
            quickAccess: 'Ctrl+Shift+V',
            drawer: 'Ctrl+Backquote',
            clearAll: 'Ctrl+Shift+Delete',
          };
        case 'history_sync': {
          const order = state.history.map((row) => row.id);
          const entries = state.history.filter((row) => args.known[row.id] !== (row.contentRevision ?? 0));
          state.calls.at(-1).returnedIds = entries.map((row) => row.id);
          if (state.releaseHistorySync) await new Promise((resolve) => { state.releaseHistorySync = resolve; });
          return { order, entries: copy(entries) };
        }
        case 'history_remove':
          state.history = state.history.filter((row) => !args.ids.includes(row.id));
          notifyHistoryChanged();
          return true;
        case 'history_update_text': {
          const item = state.history.find((row) => row.id === args.id);
          if (!item) throw new Error('Entry was not found');
          Object.assign(item, { content: args.content, type: args.kind, preview: args.preview, contentRevision: (item.contentRevision ?? 0) + 1 });
          notifyHistoryChanged();
          return true;
        }
        case 'history_update_image': {
          if (state.failImageSave) throw new Error('Simulated disk failure');
          const item = state.history.find((row) => row.id === args.id);
          if (!item) throw new Error('Image was not found');
          item.originalContent ||= item.content;
          item.content = args.content;
          item.preview = '';
          item.contentRevision = (item.contentRevision ?? 0) + 1;
          notifyHistoryChanged();
          return true;
        }
        case 'history_clear':
          state.history = [];
          notifyHistoryChanged();
          return true;
        case 'favorites_load':
          return copy(state.favorites);
        case 'favorites_add':
          if (!state.favorites.some((item) => item.content === args.item.content)) {
            state.favorites = [copy(args.item), ...state.favorites];
            queueMicrotask(() => emit('copyboard:favorites.changed', state.favorites));
          }
          return copy(state.favorites);
        case 'favorites_save':
          state.favorites = copy(args.items || []);
          queueMicrotask(() => emit('copyboard:favorites.changed', state.favorites));
          return copy(state.favorites);
        case 'favorites_update': {
          const index = state.favorites.findIndex((item) => item.id === args.item.id);
          if (index >= 0) state.favorites[index] = copy(args.item);
          queueMicrotask(() => emit('copyboard:favorites.changed', state.favorites));
          return copy(state.favorites);
        }
        case 'favorites_delete':
          state.favorites = state.favorites.filter((item) => item.id !== args.id);
          queueMicrotask(() => emit('copyboard:favorites.changed', state.favorites));
          return copy(state.favorites);
        case 'quick_access_get_edge_visible':
          return state.edgeVisible;
        case 'quick_access_open_editor':
          state.editorItem = copy(state.favorites.find((item) => item.id === args.id) || null);
          return Boolean(state.editorItem);
        case 'quick_access_get_editor_item':
          return copy(state.editorItem);
        case 'quick_access_close_editor':
          state.editorItem = null;
          return true;
        case 'quick_access_set_edge_visible':
          state.edgeVisible = args.visible;
          queueMicrotask(() => window.dispatchEvent(new CustomEvent(
            'copyboard:quickAccess.edgeVisible.native',
            { detail: args.visible },
          )));
          return true;
        case 'quick_access_ready':
        case 'quick_access_configure':
        case 'quick_access_set_enabled':
        case 'quick_access_move_horizontal':
        case 'quick_access_commit_position':
        case 'quick_access_set_open':
          return true;
        case 'clip_write_text':
        case 'clip_write_image':
        case 'clip_write_files':
          return true;
        case 'clip_read_text':
          return '';
        case 'clip_read_image':
          return null;
        default:
          return true;
      }
    }
  };

  window.__copyboardHarness = {
    state,
    emit,
    capture(item) {
      state.history = [copy(item), ...state.history.filter((row) => row.id !== item.id)].slice(0, state.settings.maxItems);
      notifyHistoryChanged();
    },
    setFavorites(items) {
      state.favorites = copy(items);
      emit('copyboard:favorites.changed', state.favorites);
    },
    setEditorItem(item, notify = false) {
      state.editorItem = copy(item);
      if (notify) {
        window.dispatchEvent(new CustomEvent(
          'copyboard:quickAccess.editorItem.native',
          { detail: copy(item) },
        ));
      }
    },
    setEdge(visible) {
      state.edgeVisible = visible;
      window.dispatchEvent(new CustomEvent(
        'copyboard:quickAccess.edgeVisible.native',
        { detail: visible },
      ));
    }
  };
})();
`;

async function setViewport(cdp, width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

async function screenshot(cdp, target) {
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  await writeFile(target, Buffer.from(result.data, 'base64'));
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    once(child, 'exit'),
    new Promise((resolve) => setTimeout(resolve, 3_000)),
  ]);
}

async function navigate(cdp, url, readySelector) {
  await cdp.send('Page.navigate', { url });
  await waitFor(
    () => cdp.evaluate(`document.readyState === 'complete' && Boolean(document.querySelector(${JSON.stringify(readySelector)}))`),
    readySelector,
  );
}

async function mainHistoryScenario(cdp, baseUrl, artifactDir) {
  await setViewport(cdp, 1040, 780);
  await navigate(cdp, baseUrl, '.app');
  await waitFor(() => cdp.evaluate('document.querySelector(".boot-spinner") === null'), 'main history load');

  const initial = await cdp.evaluate(`({
    cards: document.querySelectorAll('.clip-card').length,
    empty: Boolean(document.querySelector('.clipboard-board--empty')),
    stalePresent: document.body.textContent.includes('THIS STALE LOCALSTORAGE ENTRY MUST NOT RETURN')
  })`);
  assert(initial.cards === 0 && initial.empty && !initial.stalePresent,
    'Native empty history resurrected a stale localStorage entry');

  const idleLoadCallsBefore = await cdp.evaluate(`window.__copyboardHarness.state.calls
    .filter((call) => call.command === 'history_sync').length`);
  await new Promise((resolve) => setTimeout(resolve, 900));
  const idleLoadCallsAfter = await cdp.evaluate(`window.__copyboardHarness.state.calls
    .filter((call) => call.command === 'history_sync').length`);
  assert(idleLoadCallsAfter === idleLoadCallsBefore,
    `History polling detected while idle: ${idleLoadCallsBefore} -> ${idleLoadCallsAfter}`);

  const captureStarted = Date.now();
  await cdp.evaluate(`window.__copyboardHarness.capture({
    id: 'capture-image-now',
    type: 'image',
    content: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    preview: '',
    timestamp: new Date().toISOString()
  })`);
  await waitFor(
    () => cdp.evaluate('document.querySelectorAll(".clip-card--image").length === 1'),
    'event-driven image history refresh',
  );
  const refreshMs = Date.now() - captureStarted;
  const loadCalls = await cdp.evaluate(`window.__copyboardHarness.state.calls
    .filter((call) => call.command === 'history_sync').length`);
  assert(idleLoadCallsBefore === 1 && loadCalls === 2, 'Expected one startup sync and one capture sync');

  await cdp.evaluate(`window.__copyboardHarness.capture({
    id: 'capture-leading-space',
    type: 'text',
    content: '\\r\\n\\u2003Morgenshtern базовый минимум',
    preview: 'Morgenshtern базовый минимум',
    timestamp: new Date().toISOString()
  })`);
  await waitFor(
    () => cdp.evaluate('document.querySelectorAll(".clip-card").length === 2'),
    'leading-whitespace history item',
  );
  const returnedIds = await cdp.evaluate(`window.__copyboardHarness.state.calls
    .filter((call) => call.command === 'history_sync').at(-1).returnedIds`);
  assert(returnedIds.join() === 'capture-leading-space', 'The text capture reloaded an unchanged image');
  await cdp.evaluate(`document.querySelector('.clip-card--text .clip-card__actions button[aria-pressed]').click()`);
  await waitFor(
    () => cdp.evaluate('document.querySelector(".clip-card--text .clip-card__actions button[aria-pressed=true]") !== null'),
    'normalized favorite active state',
  );
  await cdp.evaluate(`document.querySelector('.clip-card--text .clip-card__actions button[aria-pressed=true]').click()`);
  await waitFor(
    () => cdp.evaluate('document.querySelector(".clip-card--text .clip-card__actions button[aria-pressed=false]") !== null'),
    'normalized favorite removal',
  );

  await cdp.evaluate(`window.__copyboardHarness.setFavorites([{
    id: 'favorite-file',
    label: 'report.pdf',
    content: JSON.stringify(['C:\\\\Work\\\\report.pdf']),
    icon: 'file',
    displayMode: 'icon-text'
  }])`);
  await waitFor(
    () => cdp.evaluate('document.querySelector(".frequent-chip--file") !== null'),
    'file favorite chip',
  );
  await cdp.evaluate('document.querySelector(".frequent-chip--file").click()');
  const fileCopy = await waitFor(async () => {
    const value = await cdp.evaluate(`window.__copyboardHarness.state.calls
      .filter((call) => call.command === 'clip_write_files').at(-1) || null`);
    return value || false;
  }, 'file favorite native copy');
  assert(fileCopy.args.recordHistory === true
    && fileCopy.args.files?.[0] === 'C:\\Work\\report.pdf',
  `File favorite was not copied as files: ${JSON.stringify(fileCopy)}`);

  const imagePath = path.join(artifactDir, 'history-immediate.png');
  await screenshot(cdp, imagePath);
  return {
    initial,
    idleLoadCallsBefore,
    idleLoadCallsAfter,
    refreshMs,
    loadCalls,
    fileCopy,
    screenshot: imagePath,
  };
}

async function historyChangesScenario(cdp, baseUrl) {
  const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const { state } = window.__copyboardHarness;
      state.settings.maxItems = 500;
      const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      state.history = Array.from({ length: 500 }, (_, index) => ({
        id: 'seed-' + index, type: index < 132 ? 'image' : 'text',
        content: index < 132 ? png + '#' + index : 'Seed text ' + index,
        preview: '', timestamp: new Date(Date.now() - index * 1000).toISOString(),
      }));
      window.captureTestText = (index) => window.__copyboardHarness.capture({
        id: 'text-' + index, type: 'text', content: 'Live text ' + index,
        preview: 'Live text ' + index, timestamp: new Date().toISOString(),
      });
    })()`,
  });
  try {
    await navigate(cdp, baseUrl, '.app');
    await waitFor(() => cdp.evaluate('document.querySelectorAll(".clip-card").length === 500'), '500 history records');
    const syncCalls = 'window.__copyboardHarness.state.calls.filter(call => call.command === "history_sync")';
    assert(await cdp.evaluate(`${syncCalls}.length === 1 && ${syncCalls}[0].returnedIds.length === 500`), 'Initial history should load once');
    for (let index = 0; index < 12; index += 1) {
      await cdp.evaluate(`window.captureTestText(${index})`);
      await waitFor(() => cdp.evaluate(`document.querySelector('.clip-card__text')?.textContent === 'Live text ${index}'`), `updated history ${index}`);
    }
    const result = await cdp.evaluate(`({
      changedIds: ${syncCalls}.slice(1).map(call => call.returnedIds),
      cards: document.querySelectorAll('.clip-card').length,
      images: document.querySelectorAll('.clip-card--image').length,
      evictedPresent: [...document.querySelectorAll('.clip-card__text')].some(row => row.textContent === 'Seed text 499'),
    })`);
    assert(result.changedIds.length === 12 && result.changedIds.every((ids, index) => ids.join() === 'text-' + index), 'A capture requested unchanged rows');
    assert(result.cards === 500 && result.images === 132 && !result.evictedPresent, 'History lost images or retained evicted records');

    await cdp.evaluate('window.__copyboardHarness.state.releaseHistorySync = true; window.captureTestText(12)');
    await waitFor(() => cdp.evaluate('typeof window.__copyboardHarness.state.releaseHistorySync === "function"'), 'capture sync in flight');
    await cdp.evaluate(`(async () => {
      window.captureTestText(13);
      await window.__TAURI_INTERNALS__.invoke('history_update_text', { id: 'text-11', content: 'Edited text', kind: 'text', preview: 'Edited text' });
      await window.__TAURI_INTERNALS__.invoke('history_remove', { ids: ['text-10'] });
      const state = window.__copyboardHarness.state;
      const release = state.releaseHistorySync;
      state.releaseHistorySync = null;
      release();
    })()`);
    await waitFor(() => cdp.evaluate(`(() => {
      const texts = [...document.querySelectorAll('.clip-card__text')].map(row => row.textContent);
      return texts[0] === 'Live text 13' && texts.includes('Live text 12') && texts.includes('Edited text') && !texts.includes('Live text 10');
    })()`), 'concurrent capture, edit and delete');
    assert(await cdp.evaluate(`${syncCalls}.at(-1).returnedIds.join() === 'text-13,text-11'`), 'Concurrent sync did not limit the response to changed rows');

    await cdp.evaluate('window.__TAURI_INTERNALS__.invoke("history_clear")');
    await waitFor(() => cdp.evaluate('document.querySelectorAll(".clip-card").length === 0'), 'history clear');
    return { ...result, concurrentChanges: true, clear: true };
  } finally {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
}

async function drawerScenario(cdp, baseUrl, artifactDir) {
  await setViewport(cdp, 278, 72);
  await navigate(cdp, `${baseUrl}?surface=quick-access`, '.quick-drawer');
  await waitFor(
    () => cdp.evaluate('document.querySelectorAll(".quick-drawer__item").length === 1'),
    'initial drawer favorite',
  );

  const initialTheme = await cdp.evaluate(`({
    theme: document.documentElement.dataset.theme,
    mode: document.documentElement.dataset.themeMode,
    background: getComputedStyle(document.querySelector('.quick-drawer__items')).backgroundColor,
    resolvedThemeCalls: window.__copyboardHarness.state.calls
      .filter((call) => call.command === 'settings_get_resolved_theme').length
  })`);
  assert(initialTheme.theme === 'light'
    && initialTheme.mode === 'system'
    && initialTheme.background === 'rgb(255, 255, 255)'
    && initialTheme.resolvedThemeCalls >= 1,
  `Clean-start drawer ignored the main window theme: ${JSON.stringify(initialTheme)}`);
  await cdp.evaluate(`window.dispatchEvent(new CustomEvent(
    'copyboard:appearance.resolved.native', { detail: 'dark' },
  ))`);
  await waitFor(
    () => cdp.evaluate("document.documentElement.dataset.theme === 'dark'"),
    'native dark theme synchronization',
  );
  await cdp.evaluate(`window.dispatchEvent(new CustomEvent(
    'copyboard:appearance.resolved.native', { detail: 'light' },
  ))`);
  await waitFor(
    () => cdp.evaluate("document.documentElement.dataset.theme === 'light'"),
    'native light theme synchronization',
  );
  const nativeThemeSync = await cdp.evaluate(`({
    theme: document.documentElement.dataset.theme,
    stored: localStorage.getItem('copyboard.resolvedAppearance')
  })`);
  assert(nativeThemeSync.theme === 'light' && nativeThemeSync.stored === 'light',
    `Native theme update was not retained: ${JSON.stringify(nativeThemeSync)}`);

  const initialWidth = await cdp.evaluate('document.querySelector(".quick-drawer").getBoundingClientRect().width');
  assert(initialWidth === 278, `Initial drawer width is ${initialWidth}, expected 278`);

  const closeCallsBeforeGrace = await cdp.evaluate(`window.__copyboardHarness.state.calls
    .filter((call) => call.command === 'quick_access_set_open' && call.args.open === false).length`);
  await cdp.evaluate(`document.querySelector('.quick-drawer').dispatchEvent(new PointerEvent(
    'pointerout', { bubbles: true, relatedTarget: null },
  ))`);
  await new Promise((resolve) => setTimeout(resolve, 180));
  const prematureCloseCalls = await cdp.evaluate(`window.__copyboardHarness.state.calls
    .filter((call) => call.command === 'quick_access_set_open' && call.args.open === false).length`);
  assert(prematureCloseCalls === closeCallsBeforeGrace,
    `Drawer closed before the pointer could reach its items: ${prematureCloseCalls}`);
  await cdp.evaluate(`document.querySelector('.quick-drawer').dispatchEvent(new PointerEvent(
    'pointermove', { bubbles: true },
  ))`);
  await new Promise((resolve) => setTimeout(resolve, 700));
  const cancelledCloseCalls = await cdp.evaluate(`window.__copyboardHarness.state.calls
    .filter((call) => call.command === 'quick_access_set_open' && call.args.open === false).length`);
  assert(cancelledCloseCalls === closeCallsBeforeGrace,
    `Pointer movement did not keep the drawer open: ${cancelledCloseCalls}`);
  await cdp.evaluate(`document.querySelector('.quick-drawer').dispatchEvent(new PointerEvent(
    'pointerout', { bubbles: true, relatedTarget: null },
  ))`);
  const delayedCloseCalls = await waitFor(async () => {
    const count = await cdp.evaluate(`window.__copyboardHarness.state.calls
      .filter((call) => call.command === 'quick_access_set_open' && call.args.open === false).length`);
    return count > closeCallsBeforeGrace ? count : false;
  }, 'delayed drawer close');
  await cdp.evaluate(`document.querySelector('.quick-drawer').dispatchEvent(new PointerEvent(
    'pointerover', { bubbles: true, relatedTarget: null },
  ))`);
  await waitFor(
    () => cdp.evaluate(`window.__copyboardHarness.state.calls
      .some((call) => call.command === 'quick_access_set_open' && call.args.open === true)`),
    'drawer reopen after grace-period test',
  );
  const drawerHoverGrace = { prematureCloseCalls, cancelledCloseCalls, delayedCloseCalls };

  await cdp.evaluate(`{
    const item = document.querySelector('.quick-drawer__item');
    const rect = item.getBoundingClientRect();
    item.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: rect.right - 2,
      clientY: rect.bottom - 2
    }));
  }`);
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector(".quick-drawer__menu"))'), 'drawer context menu');
  const configuredMenuHeight = await waitFor(async () => {
    const value = await cdp.evaluate(`window.__copyboardHarness.state.calls
      .filter((call) => call.command === 'quick_access_configure')
      .map((call) => call.args.height)
      .findLast((height) => height >= 96) || 0`);
    return value >= 96 ? value : false;
  }, 'context menu window expansion');
  await setViewport(cdp, 278, configuredMenuHeight);
  const menuBounds = await cdp.evaluate(`(() => {
    const rect = document.querySelector('.quick-drawer__menu').getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
      width: innerWidth, height: innerHeight };
  })()`);
  assert(menuBounds.left >= 0 && menuBounds.top >= 0
    && menuBounds.right <= menuBounds.width && menuBounds.bottom <= menuBounds.height,
  `Context menu is clipped: ${JSON.stringify(menuBounds)}`);

  await cdp.evaluate('document.querySelector(".quick-drawer__menu button").click()');
  await waitFor(
    () => cdp.evaluate(`window.__copyboardHarness.state.calls
      .some((call) => call.command === 'quick_access_open_editor')`),
    'independent editor request',
  );
  const drawerAfterEditorRequest = await cdp.evaluate(`({
    width: document.querySelector('.quick-drawer').getBoundingClientRect().width,
    modalAttached: Boolean(document.querySelector('.frequent-modal')),
    closeRequested: window.__copyboardHarness.state.calls
      .some((call) => call.command === 'quick_access_set_open' && call.args.open === false)
  })`);
  assert(drawerAfterEditorRequest.width === 278
    && !drawerAfterEditorRequest.modalAttached
    && drawerAfterEditorRequest.closeRequested,
  `Drawer still owns or moves with the editor: ${JSON.stringify(drawerAfterEditorRequest)}`);

  await navigate(cdp, `${baseUrl}?surface=quick-access-editor`, '#root');
  const editorInitiallyHidden = await cdp.evaluate('document.querySelector(".frequent-modal") === null');
  assert(editorInitiallyHidden, 'Editor surface should remain empty until an item is requested');
  await cdp.evaluate(`(() => {
    window.__copyboardHarness.setEditorItem(
      window.__copyboardHarness.state.favorites[0],
      false,
    );
    window.dispatchEvent(new Event('focus'));
  })()`);
  await waitFor(
    () => cdp.evaluate('Boolean(document.querySelector(".frequent-modal"))'),
    'editor focus synchronization',
  );
  await setViewport(cdp, 820, 620);
  await new Promise((resolve) => setTimeout(resolve, 80));
  const editor = await cdp.evaluate(`(() => {
    const modal = document.querySelector('.frequent-modal').getBoundingClientRect();
    const buttons = [...document.querySelectorAll('.frequent-modal__action-btns button')]
      .map((button) => button.getBoundingClientRect());
    const overlap = buttons.length === 2
      && !(buttons[0].right <= buttons[1].left || buttons[1].right <= buttons[0].left
        || buttons[0].bottom <= buttons[1].top || buttons[1].bottom <= buttons[0].top);
    return {
      width: modal.width,
      centerX: modal.left + modal.width / 2,
      centerY: modal.top + modal.height / 2,
      viewportX: innerWidth / 2,
      viewportY: innerHeight / 2,
      overlap
    };
  })()`);
  assert(editor.width >= 400, `Drawer editor is still narrow: ${editor.width}px`);
  assert(Math.abs(editor.centerX - editor.viewportX) <= 2 && Math.abs(editor.centerY - editor.viewportY) <= 2,
    `Drawer editor is not centered: ${JSON.stringify(editor)}`);
  assert(!editor.overlap, 'Drawer editor action buttons overlap');

  const editorPath = path.join(artifactDir, 'drawer-editor.png');
  await screenshot(cdp, editorPath);
  await cdp.evaluate('document.querySelector(".frequent-modal__icon-trigger").click()');
  await waitFor(
    () => cdp.evaluate('Boolean(document.querySelector(".frequent-modal__icon-option--custom"))'),
    'custom icon menu option',
  );
  await cdp.evaluate('document.querySelector(".frequent-modal__icon-option--custom").click()');
  await waitFor(
    () => cdp.evaluate('Boolean(document.querySelector(".custom-favorite-icon"))'),
    'custom icon form',
  );
  const customIconForm = await cdp.evaluate(`(() => {
    const form = document.querySelector('.custom-favorite-icon');
    const bounds = form.getBoundingClientRect();
    const modal = document.querySelector('.frequent-modal').getBoundingClientRect();
    return {
      symbols: form.querySelectorAll('.custom-favorite-icon__symbols button').length,
      colors: form.querySelectorAll('.custom-favorite-icon__colors button').length,
      insideModal: bounds.left >= modal.left && bounds.right <= modal.right
        && bounds.top >= modal.top && bounds.bottom <= modal.bottom
    };
  })()`);
  assert(customIconForm.symbols === 32 && customIconForm.colors === 9 && customIconForm.insideModal,
    `Custom icon form is incomplete or clipped: ${JSON.stringify(customIconForm)}`);
  const customIconPath = path.join(artifactDir, 'custom-icon-editor.png');
  await screenshot(cdp, customIconPath);
  await cdp.evaluate("document.documentElement.dataset.theme = 'dark'");
  await new Promise((resolve) => setTimeout(resolve, 80));
  const customIconDarkTheme = await cdp.evaluate(`(() => {
    const modal = getComputedStyle(document.querySelector('.frequent-modal'));
    const input = getComputedStyle(document.querySelector('.custom-favorite-icon__name input'));
    return {
      modalBackground: modal.backgroundColor,
      modalColor: modal.color,
      inputBackground: input.backgroundColor,
      inputColor: input.color
    };
  })()`);
  assert(customIconDarkTheme.modalBackground === 'rgb(17, 29, 51)'
    && customIconDarkTheme.inputBackground === 'rgb(12, 20, 37)'
    && customIconDarkTheme.inputColor === 'rgb(243, 247, 255)',
  `Custom icon form did not follow dark theme: ${JSON.stringify(customIconDarkTheme)}`);
  const customIconDarkPath = path.join(artifactDir, 'custom-icon-editor-dark.png');
  await screenshot(cdp, customIconDarkPath);
  await cdp.evaluate("document.documentElement.dataset.theme = 'light'");
  await cdp.evaluate(`(() => {
    const input = document.querySelector('.custom-favorite-icon__name input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'Рабочий значок');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelectorAll('.custom-favorite-icon__symbols button')[11].click();
    document.querySelectorAll('.custom-favorite-icon__colors button')[6].click();
  })()`);
  await cdp.evaluate('document.querySelector(".custom-favorite-icon .primary-btn").click()');
  await waitFor(
    () => cdp.evaluate(`document.querySelector('.favorite-type-icon[data-icon="custom"]')
      ?.dataset.customSymbol === 'work'`),
    'custom icon preview',
  );
  await cdp.evaluate('document.querySelector(".frequent-modal__action-btns .primary-btn").click()');
  await waitFor(() => cdp.evaluate('document.querySelector(".frequent-modal") === null'), 'custom favorite save');
  const customIconUpdate = await cdp.evaluate(`window.__copyboardHarness.state.calls
    .filter((call) => call.command === 'favorites_update').at(-1) || null`);
  assert(customIconUpdate?.args?.item?.icon === 'custom'
    && customIconUpdate.args.item.customIcon?.name === 'Рабочий значок'
    && customIconUpdate.args.item.customIcon?.symbol === 'work'
    && customIconUpdate.args.item.customIcon?.color === 'emerald',
  `Custom icon was not saved on the favorite: ${JSON.stringify(customIconUpdate)}`);

  await cdp.evaluate(`(() => {
    window.__copyboardHarness.setEditorItem(
      window.__copyboardHarness.state.favorites[0],
      false,
    );
    window.dispatchEvent(new Event('focus'));
  })()`);
  await waitFor(
    () => cdp.evaluate('Boolean(document.querySelector(".frequent-modal"))'),
    'editor reopen after custom icon save',
  );
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
  });
  await waitFor(() => cdp.evaluate('document.querySelector(".frequent-modal") === null'), 'Escape editor dismissal');
  const editorCloseCalls = await cdp.evaluate(`window.__copyboardHarness.state.calls
    .filter((call) => call.command === 'quick_access_close_editor').length`);
  assert(editorCloseCalls === 2,
    `Independent editor did not close itself: ${editorCloseCalls}`);

  await navigate(cdp, `${baseUrl}?surface=quick-access`, '.quick-drawer');
  await waitFor(
    () => cdp.evaluate('document.querySelectorAll(".quick-drawer__item").length === 1'),
    'drawer after editor close',
  );

  await setViewport(cdp, 278, 96);
  await cdp.evaluate(`window.__copyboardHarness.setFavorites([
    { id: 'favorite-short', label: 'Короткий', content: 'Короткий', icon: 'text', displayMode: 'icon-text' },
    { id: 'favorite-long', label: 'Очень длинное шаблонное значение, которое не должно менять ширину шторки', content: 'Очень длинное шаблонное значение, которое не должно менять ширину шторки', icon: 'text', displayMode: 'icon-text' },
    { id: 'favorite-file', label: 'CHANGELOG.md', content: JSON.stringify(['C:\\\\Work\\\\CHANGELOG.md']), icon: 'file', displayMode: 'icon-text' },
    { id: 'favorite-image', label: '', content: 'data:image/png;base64,iVBORw0KGgo=', icon: 'image', displayMode: 'icon' },
    { id: 'favorite-icon-1', label: 'Один', content: 'Один', icon: 'custom', displayMode: 'icon', customIcon: { name: 'Рабочий значок', symbol: 'work', color: 'emerald' } },
    { id: 'favorite-icon-2', label: 'Два', content: 'Два', icon: 'code', displayMode: 'icon' }
  ])`);
  await waitFor(
    () => cdp.evaluate('document.querySelectorAll(".quick-drawer__item").length === 6'),
    'live favorites update',
  );
  const configuredDrawerHeight = await waitFor(async () => {
    const value = await cdp.evaluate(`window.__copyboardHarness.state.calls
      .filter((call) => ['quick_access_ready', 'quick_access_configure'].includes(call.command))
      .map((call) => call.args.height)
      .findLast((height) => height > 96) || 0`);
    return value > 96 ? value : false;
  }, 'drawer resize after favorites update');
  await setViewport(cdp, 278, configuredDrawerHeight);

  const layout = await cdp.evaluate(`(() => {
    const drawer = document.querySelector('.quick-drawer');
    const items = [...document.querySelectorAll('.quick-drawer__row--item .quick-drawer__item')];
    const icons = [...document.querySelectorAll('.quick-drawer__row--icons .quick-drawer__item')];
    const list = document.querySelector('.quick-drawer__items');
    return {
      drawerWidth: drawer.getBoundingClientRect().width,
      itemWidths: items.map((item) => item.getBoundingClientRect().width),
      iconRows: new Set(icons.map((item) => Math.round(item.getBoundingClientRect().top))).size,
      horizontalScroll: list.scrollWidth > list.clientWidth || document.documentElement.scrollWidth > innerWidth,
      listScrollWidth: list.scrollWidth,
      listClientWidth: list.clientWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      viewportWidth: innerWidth
    };
  })()`);
  assert(layout.drawerWidth === 278, `Drawer width changed to ${layout.drawerWidth}`);
  assert(layout.itemWidths.length === 3 && new Set(layout.itemWidths.map(Math.round)).size === 1,
    `Favorite block widths are inconsistent: ${JSON.stringify(layout.itemWidths)}`);
  assert(layout.iconRows === 1, 'Icon-only favorites did not share a row');
  assert(!layout.horizontalScroll, 'Drawer has a horizontal scrollbar');
  const customDrawerIcon = await cdp.evaluate(`(() => {
    const icon = document.querySelector('.favorite-type-icon[data-icon="custom"]');
    return icon ? {
      symbol: icon.dataset.customSymbol,
      color: icon.dataset.customColor,
      background: getComputedStyle(icon).backgroundColor
    } : null;
  })()`);
  assert(customDrawerIcon?.symbol === 'work'
    && customDrawerIcon.color === 'emerald'
    && customDrawerIcon.background === 'rgb(4, 120, 87)',
  `Drawer did not render the favorite-specific custom icon: ${JSON.stringify(customDrawerIcon)}`);
  const imageTitle = await cdp.evaluate(`document.querySelector('.quick-drawer__item[aria-label*="Изображение"]')?.getAttribute('title') ?? null`);
  assert(imageTitle === null, `Image favorite exposes encoded content in title: ${imageTitle}`);

  await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke(
    'quick_access_set_edge_visible',
    { visible: false },
  )`);
  await waitFor(
    () => cdp.evaluate('document.querySelector(".quick-drawer").classList.contains("quick-drawer--edge-hidden")'),
    'live edge hide',
  );
  const hiddenEdge = await cdp.evaluate(`(() => {
    const handle = document.querySelector('.quick-drawer__handle');
    const stripe = handle.querySelector('span');
    return { handleHeight: handle.getBoundingClientRect().height, stripeDisplay: getComputedStyle(stripe).display };
  })()`);
  assert(hiddenEdge.handleHeight === 20 && hiddenEdge.stripeDisplay === 'none',
    `Hidden edge state is incorrect: ${JSON.stringify(hiddenEdge)}`);
  await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke(
    'quick_access_set_edge_visible',
    { visible: true },
  )`);
  await waitFor(
    () => cdp.evaluate('!document.querySelector(".quick-drawer").classList.contains("quick-drawer--edge-hidden")'),
    'live edge show',
  );
  const visibleEdge = await cdp.evaluate(`(() => {
    const handle = document.querySelector('.quick-drawer__handle');
    const style = getComputedStyle(handle);
    return {
      stripeDisplay: getComputedStyle(handle.querySelector('span')).display,
      background: style.backgroundColor,
      borderStyle: style.borderBottomStyle
    };
  })()`);
  assert(visibleEdge.stripeDisplay !== 'none'
    && visibleEdge.background !== 'rgba(0, 0, 0, 0)'
    && visibleEdge.borderStyle !== 'none',
  `Drawer edge did not restore its themed handle immediately: ${JSON.stringify(visibleEdge)}`);
  await cdp.evaluate(`document.documentElement.removeAttribute('data-theme')`);
  await new Promise((resolve) => setTimeout(resolve, 240));
  const darkEdge = await cdp.evaluate(`(() => {
    const style = getComputedStyle(document.querySelector('.quick-drawer__handle'));
    return { background: style.backgroundColor, borderColor: style.borderBottomColor };
  })()`);
  assert(darkEdge.background === 'rgb(25, 40, 66)'
    && darkEdge.borderColor === 'rgb(58, 79, 112)',
  `Drawer edge disappears in dark mode: ${JSON.stringify(darkEdge)}`);
  await cdp.evaluate(`document.documentElement.dataset.theme = 'light'`);

  const handle = await cdp.evaluate(`(() => {
    const rect = document.querySelector('.quick-drawer__handle').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: handle.x, y: handle.y, button: 'left', buttons: 1, clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: handle.x + 70, y: handle.y, button: 'left', buttons: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: handle.x + 70, y: handle.y, button: 'left', buttons: 0, clickCount: 1,
  });
  await waitFor(
    () => cdp.evaluate(`window.__copyboardHarness.state.calls
      .some((call) => call.command === 'quick_access_commit_position')`),
    'drawer position commit',
  );
  const drag = await cdp.evaluate(`({
    deltas: window.__copyboardHarness.state.calls
      .filter((call) => call.command === 'quick_access_move_horizontal')
      .map((call) => call.args.deltaX),
    commits: window.__copyboardHarness.state.calls
      .filter((call) => call.command === 'quick_access_commit_position').length
  })`);
  assert(drag.deltas.some((delta) => delta > 0) && drag.commits === 1,
    `Horizontal drag was not persisted: ${JSON.stringify(drag)}`);

  const firstItemId = await cdp.evaluate('window.__copyboardHarness.state.favorites[0].id');
  await cdp.evaluate(`{
    const item = document.querySelector('.quick-drawer__item');
    const rect = item.getBoundingClientRect();
    item.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: rect.left + 8, clientY: rect.top + 8
    }));
  }`);
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector(".quick-drawer__menu .danger"))'), 'delete menu');
  await cdp.evaluate('document.querySelector(".quick-drawer__menu .danger").click()');
  await waitFor(
    () => cdp.evaluate(`!window.__copyboardHarness.state.favorites.some((item) => item.id === ${JSON.stringify(firstItemId)})`),
    'favorite deletion persistence',
  );
  const remaining = await cdp.evaluate('window.__copyboardHarness.state.favorites.length');
  assert(remaining === 5, `Favorite delete did not persist; remaining=${remaining}`);

  const drawerPath = path.join(artifactDir, 'drawer-fixed.png');
  await screenshot(cdp, drawerPath);
  await cdp.evaluate('window.__copyboardHarness.setFavorites([])');
  await waitFor(
    () => cdp.evaluate('Boolean(document.querySelector(".quick-drawer__empty"))'),
    'empty drawer placeholder',
  );
  const emptyDrawer = await cdp.evaluate(`({
    width: document.querySelector('.quick-drawer').getBoundingClientRect().width,
    text: document.querySelector('.quick-drawer__empty').textContent.trim()
  })`);
  assert(emptyDrawer.width === 278 && emptyDrawer.text.length > 0,
    `Empty drawer dimensions or message are incorrect: ${JSON.stringify(emptyDrawer)}`);
  return {
    initialWidth,
    initialTheme,
    nativeThemeSync,
    drawerHoverGrace,
    menuBounds,
    editor,
    customIconForm,
    customIconDarkTheme,
    customIconUpdate,
    drawerAfterEditorRequest,
    editorCloseCalls,
    layout,
    customDrawerIcon,
    hiddenEdge,
    visibleEdge,
    darkEdge,
    imageTitle,
    drag,
    remaining,
    emptyDrawer,
    screenshots: [editorPath, customIconPath, customIconDarkPath, drawerPath],
  };
}

async function modalDismissalScenario(cdp, baseUrl) {
  await setViewport(cdp, 1040, 780);
  await navigate(cdp, baseUrl, '.app');
  await waitFor(() => cdp.evaluate('document.querySelector(".boot-spinner") === null'), 'history load');

  const move = (point, buttons = 0) => cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', ...point, buttons, button: buttons ? 'left' : 'none',
  });
  const press = (point) => cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1,
  });
  const release = (point) => cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1,
  });

  async function checkDialog(root, content, checkSelection = false) {
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${root}'))`), root);
    const inside = await cdp.evaluate(`(() => {
      const rect = document.querySelector('${content}').getBoundingClientRect();
      return { x: rect.left + Math.min(80, rect.width / 2), y: rect.top + Math.min(24, rect.height / 2) };
    })()`);
    const outside = { x: 4, y: 100 };
    await move(inside);
    await press(inside);
    await move({ x: inside.x + 60, y: inside.y }, 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await move(outside, 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await release(outside);
    assert(await cdp.evaluate(`Boolean(document.querySelector('${root}'))`),
      `${root} closed after dragging from inside to outside`);
    if (checkSelection) {
      const selection = await cdp.evaluate(`(() => {
        const field = document.querySelector('${content}');
        return { start: field.selectionStart, end: field.selectionEnd, value: field.value };
      })()`);
      assert(selection.end > selection.start,
        `${root} did not preserve text selection: ${JSON.stringify(selection)}`);
    }

    // The reverse drag must also stay open; only a complete backdrop click closes.
    await move(outside);
    await press(outside);
    await move(inside, 1);
    await release(inside);
    assert(await cdp.evaluate(`Boolean(document.querySelector('${root}'))`),
      `${root} closed after dragging from outside to inside`);
    await move(outside);
    await press(outside);
    await release(outside);
    await waitFor(() => cdp.evaluate(`!document.querySelector('${root}')`), `${root} backdrop dismissal`);
    return {
      dragOutStaysOpen: true,
      dragInStaysOpen: true,
      backdropClickCloses: true,
      ...(checkSelection ? { textSelectionPreserved: true } : {}),
    };
  }

  await cdp.evaluate(`window.__copyboardHarness.capture({
    id: 'selection-regression', type: 'text',
    content: 'Select this text without losing the draft.\\nSecond line of the draft.',
    timestamp: new Date().toISOString()
  })`);
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector(".clip-card--text"))'), 'text card');
  await cdp.evaluate('document.querySelector(".clip-card--text .clip-card__actions button:nth-child(2)").click()');
  const editor = await checkDialog('.editor-dialog[open]', '#clipboard-entry-editor', true);

  await cdp.evaluate('document.querySelector("button[title=Настройки]").click()');
  const settings = await checkDialog('.preferences-dialog[open]', '#preferences-title');

  await cdp.evaluate(`window.__copyboardHarness.capture({
    id: 'preview-regression', type: 'image',
    content: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    timestamp: new Date().toISOString()
  })`);
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector(".clip-card__image"))'), 'image card');
  await cdp.evaluate('document.querySelector(".clip-card__image").click()');
  const image = await checkDialog('.image-preview-overlay', '.image-preview-overlay__content');

  await navigate(cdp, `${baseUrl}?surface=quick-access-editor`, '#root');
  await cdp.evaluate(`window.__copyboardHarness.setEditorItem({
    id: 'favorite-selection', label: 'Selection', content: 'Select this template text.\\nKeep the form open.'
  }, true)`);
  const favorite = await checkDialog('.frequent-modal-overlay', '.frequent-modal textarea', true);
  return { editor, settings, image, favorite };
}

async function imageEditorScenario(cdp, baseUrl, artifactDir) {
  await setViewport(cdp, 1040, 780);
  await navigate(cdp, baseUrl, '.app');
  await waitFor(() => cdp.evaluate('document.querySelector(".boot-spinner") === null'), 'history load');
  const original = await cdp.evaluate(`(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200; canvas.height = 800;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#e5edf7'; ctx.fillRect(0, 0, 1200, 800);
    ctx.fillStyle = '#087fb9'; ctx.fillRect(80, 80, 480, 640);
    ctx.fillStyle = '#10213a'; ctx.font = '48px sans-serif'; ctx.fillText('CopyBoard', 620, 390);
    const content = canvas.toDataURL('image/png');
    window.__copyboardHarness.capture({ id: 'image-editor-test', type: 'image', content, preview: '', timestamp: new Date().toISOString() });
    return content;
  })()`);
  const row = 'window.__copyboardHarness.state.history.find(row => row.id === "image-editor-test")';
  const saveCount = 'window.__copyboardHarness.state.calls.filter(call => call.command === "history_update_image").length';
  const canvas = 'document.querySelector(".image-editor__canvas")';
  const button = (label) => `document.querySelector('.image-editor button[aria-label="${label}"]')`;
  async function click(label) {
    await waitFor(() => cdp.evaluate(`Boolean(${button(label)} && !${button(label)}.disabled)`), label);
    await cdp.evaluate(`${button(label)}.click()`);
  }
  async function loaded() {
    await waitFor(() => cdp.evaluate(`Boolean(${canvas} && ${canvas}.width && ${button('Кисть')} && !${button('Кисть')}.disabled && document.querySelector('.image-editor').getAttribute('aria-busy') === 'false')`), 'editor ready');
    // Decode/render effects run before the next browser frame.
    await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  }
  async function open() {
    await waitFor(() => cdp.evaluate('Boolean(document.querySelector(".clip-card__image"))'), 'image card');
    await cdp.evaluate('document.querySelector(".clip-card__image").click()');
    await loaded();
  }
  async function close() {
    await cdp.evaluate('document.querySelector(".image-preview-overlay__close").click()');
    await waitFor(() => cdp.evaluate('!document.querySelector(".image-preview-overlay")'), 'editor close');
  }
  async function drag(start, end) {
    const rect = await cdp.evaluate(`(() => { const r = ${canvas}.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
    const point = (p) => ({ x: rect.x + rect.width * p[0], y: rect.y + rect.height * p[1] });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point(start), button: 'left', buttons: 1, clickCount: 1 });
    for (let step = 1; step <= 5; step += 1) {
      const part = [start[0] + (end[0] - start[0]) * step / 5, start[1] + (end[1] - start[1]) * step / 5];
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point(part), button: 'left', buttons: 1 });
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point(end), button: 'left', buttons: 0, clickCount: 1 });
    await loaded();
  }
  await open();
  const centered = await cdp.evaluate(`(() => {
    const button = document.querySelector('.image-preview-overlay__close').getBoundingClientRect();
    const icon = document.querySelector('.image-preview-overlay__close svg').getBoundingClientRect();
    return Math.abs(button.x + button.width / 2 - icon.x - icon.width / 2) < 0.5 && Math.abs(button.y + button.height / 2 - icon.y - icon.height / 2) < 0.5;
  })()`);
  assert(centered, 'Close icon is not centered');
  assert(await cdp.evaluate(`${button('Назад')}.disabled && ${button('Вперёд')}.disabled && ${button('Восстановить оригинал')}.disabled`), 'Initial history buttons must be disabled');
  await click('Толщина: 16 пикс.');
  await drag([0.15, 0.35], [0.7, 0.65]);
  const pixel = `Array.from(${canvas}.getContext('2d').getImageData(180, 280, 1, 1).data)`;
  const redPixel = await cdp.evaluate(pixel);
  assert(redPixel[0] > 220 && redPixel[1] < 100, `Scaled drawing missed expected image pixel: ${redPixel}`);
  await click('Назад'); await loaded();
  assert((await cdp.evaluate(pixel))[2] > 150, 'Undo did not restore the previous image');
  await click('Вперёд'); await loaded();
  assert(JSON.stringify(await cdp.evaluate(pixel)) === JSON.stringify(redPixel), 'Redo did not restore drawing');
  await click('Обрезать');
  await drag([0.8, 0.8], [0.2, 0.2]);
  await click('Применить обрезку'); await loaded();
  const dimensions = await cdp.evaluate(`({ width: ${canvas}.width, height: ${canvas}.height })`);
  assert(Math.abs(dimensions.width - 720) <= 2 && Math.abs(dimensions.height - 480) <= 2, `Crop dimensions are wrong: ${JSON.stringify(dimensions)}`);
  await click('Повернуть на 90°'); await loaded();
  assert(await cdp.evaluate(`${canvas}.width`) === dimensions.height, 'Rotation did not swap image dimensions');
  await click('Отразить по горизонтали'); await loaded();
  await click('Назад'); await loaded();
  await click('Кисть');
  await click('Синий');
  await drag([0.3, 0.2], [0.6, 0.7]);
  assert(await cdp.evaluate(`${button('Вперёд')}.disabled`), 'New drawing retained an invalid redo branch');
  await screenshot(cdp, path.join(artifactDir, 'image-editor-light.png'));
  assert(await cdp.evaluate(`${row}.content`) === original && await cdp.evaluate(saveCount) === 0, 'Edits were saved before close');
  await close();
  const persisted = await cdp.evaluate(`JSON.stringify(${row})`);
  assert(await cdp.evaluate(saveCount) === 1, 'Close must save all edits once');
  assert(await cdp.evaluate(`${row}.content`) !== original, 'Close did not persist the edits');
  assert(await cdp.evaluate(`${row}.originalContent`) === original, 'Saving overwrote the original');
  await open();
  assert(await cdp.evaluate(`!${button('Восстановить оригинал')}.disabled`), 'Reopening lost the original');
  await close();
  assert(await cdp.evaluate(saveCount) === 1, 'Closing an unchanged editor saved again');
  // A fresh renderer receives the persisted row, including the independent original.
  await navigate(cdp, baseUrl, '.app');
  await waitFor(() => cdp.evaluate('document.querySelector(".boot-spinner") === null'), 'restarted renderer');
  await cdp.evaluate(`window.__copyboardHarness.capture(${persisted})`);
  await open();
  await click('Восстановить оригинал'); await loaded();
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await waitFor(() => cdp.evaluate('!document.querySelector(".image-preview-overlay")'), 'editor close via Escape');
  assert(await cdp.evaluate(`${row}.content`) === original, 'Restore after renderer restart did not recover the original bytes');
  await open();
  const beforeFailure = await cdp.evaluate(`${row}.content`);
  await cdp.evaluate('window.__copyboardHarness.state.failImageSave = true');
  await click('Повернуть на 90°'); await loaded();
  await cdp.evaluate('document.querySelector(".image-preview-overlay__close").click()');
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector(".image-editor__status.is-error"))'), 'failed close keeps the editor open');
  assert(await cdp.evaluate(`${row}.content`) === beforeFailure, 'Save failure changed persisted content');
  await cdp.evaluate('window.__copyboardHarness.state.failImageSave = false; document.documentElement.dataset.theme = "dark"');
  await screenshot(cdp, path.join(artifactDir, 'image-editor-dark.png'));
  await setViewport(cdp, 460, 620);
  const fits = await cdp.evaluate(`(() => { const r = document.querySelector('.image-editor').getBoundingClientRect(); const c = ${canvas}.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && c.bottom <= innerHeight; })()`);
  assert(fits, 'Image editor overflows a small window');
  await screenshot(cdp, path.join(artifactDir, 'image-editor-small.png'));
  await close();
  assert(await cdp.evaluate(`${row}.content`) !== beforeFailure, 'Retry did not save the draft');
  // A favorite created from an edited history image must carry the same original.
  await cdp.evaluate('document.querySelector(".clip-card--image .clip-card__actions button:nth-child(2)").click()');
  await waitFor(() => cdp.evaluate('window.__copyboardHarness.state.favorites.some(item => item.id !== "favorite-short")'), 'add image favorite');
  const favorite = await cdp.evaluate('window.__copyboardHarness.state.favorites.find(item => item.id !== "favorite-short")');
  assert(favorite?.originalContent === original, 'Adding an edited image to favorites lost its original');
  await setViewport(cdp, 1040, 780);
  await navigate(cdp, `${baseUrl}?surface=quick-access-editor`, '#root');
  await cdp.evaluate(`window.__copyboardHarness.setFavorites([${JSON.stringify(favorite)}]); window.__copyboardHarness.setEditorItem(${JSON.stringify(favorite)}, true)`);
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector(".frequent-modal__image-preview"))'), 'favorite image editor');
  await cdp.evaluate('document.querySelector(".frequent-modal__image-preview").click()');
  await loaded();
  await click('Восстановить оригинал'); await loaded();
  assert(await cdp.evaluate('window.__copyboardHarness.state.favorites[0].content') === favorite.content, 'Favorite saved before closing the image editor');
  await cdp.evaluate('window.dispatchEvent(new Event("focus"))');
  await loaded();
  await click('Отразить по горизонтали'); await loaded();
  assert(await cdp.evaluate('window.__copyboardHarness.state.favorites[0].originalContent') === original, 'Favorite edit overwrote original');
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 4, y: 4, button: 'left', buttons: 1, clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 4, y: 4, button: 'left', buttons: 0, clickCount: 1 });
  await waitFor(() => cdp.evaluate('!document.querySelector(".image-preview-overlay")'), 'editor close via backdrop');
  assert(await cdp.evaluate('window.__copyboardHarness.state.favorites[0].content') !== favorite.content, 'Backdrop close did not save the favorite image');
  await cdp.evaluate('document.querySelector(".frequent-modal button[type=submit]").click()');
  await waitFor(() => cdp.evaluate('!document.querySelector(".frequent-modal")'), 'favorite save');
  assert(await cdp.evaluate('window.__copyboardHarness.state.favorites[0].content') !== original, 'Saving favorite metadata discarded image edits');
  return { drawing: true, scaledCrop: true, rotation: true, mirroring: true, undoRedo: true, restoreAfterRestart: true, saveFailure: true, favoriteOriginal: true, centeredClose: true, smallWindow: true };
}

async function run() {
  const vitePort = await freePort();
  const debugPort = await freePort();
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'copyboard-emulation-edge-'));
  const artifactDir = await mkdtemp(path.join(os.tmpdir(), 'copyboard-emulation-results-'));
  const vite = spawn(process.execPath, [
    path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
    '--host', '127.0.0.1', '--port', String(vitePort), '--strictPort',
  ], { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const edge = spawn(EDGE, [
    '--headless=new',
    '--disable-extensions',
    '--disable-background-networking',
    '--no-first-run',
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${debugPort}`,
    '--window-size=1040,780',
    'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });

  let cdp;
  try {
    const baseUrl = `http://127.0.0.1:${vitePort}/`;
    await waitFor(async () => {
      const response = await fetch(baseUrl).catch(() => null);
      return response?.ok;
    }, 'Vite renderer');
    const targets = await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`).catch(() => null);
      if (!response?.ok) return false;
      const list = await response.json();
      return list.find((target) => target.type === 'page') ? list : false;
    }, 'Edge DevTools target');
    const page = targets.find((target) => target.type === 'page');
    cdp = new CdpClient(page.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: mockSource });

    const scenarios = process.argv.includes('--image-editor')
      ? { imageEditor: await imageEditorScenario(cdp, baseUrl, artifactDir) }
      : process.argv.includes('--history')
      ? { history: await mainHistoryScenario(cdp, baseUrl, artifactDir), historyChanges: await historyChangesScenario(cdp, baseUrl) }
      : process.argv.includes('--modal-dismissal')
      ? { modals: await modalDismissalScenario(cdp, baseUrl) }
      : {
        history: await mainHistoryScenario(cdp, baseUrl, artifactDir),
        drawer: await drawerScenario(cdp, baseUrl, artifactDir),
        modals: await modalDismissalScenario(cdp, baseUrl),
      };
    const result = { ok: true, ...scenarios, artifactDir };
    await writeFile(path.join(artifactDir, 'result.json'), JSON.stringify(result, null, 2));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    cdp?.close();
    await stopChild(edge);
    await stopChild(vite);
    await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

run().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
