import { useCallback, useEffect, useRef, useState } from 'react';
import {
  classifyPayload,
  createHistoryEntry,
  makePreview,
  mergeHistoryEntry,
  normalizeHistory,
  normalizeHistoryEntry,
  trimHistory,
} from '../utils/clipboardUtils';
import { desktop } from '../utils/desktop';
import { parseFileReferences } from '../utils/fileReferences';

/**
 * Clipboard history store for the renderer.
 * Native monitoring persists captures; this hook keeps the visible list in sync.
 */
export function useClipboardHistory({ maxItems, autoDelete, settingsLoaded = true }) {
  const [loading, setLoading] = useState(true);
  const [clipboardHistory, setClipboardHistory] = useState([]);

  const lastFingerprintRef = useRef('');
  const historyRef = useRef([]);
  const nativeRowsRef = useRef(new Map());
  const syncNativeHistoryRef = useRef(null);
  const optionsRef = useRef({ maxItems, autoDelete });
  optionsRef.current = { maxItems, autoDelete };

  const fingerprint = (type, content) => `${type}::${content}`;

  const setHistory = useCallback((next) => {
    const current = historyRef.current;
    if (next.length === current.length && next.every((entry, index) => entry === current[index])) return;
    historyRef.current = next;
    setClipboardHistory(next);
  }, []);

  const persistLocalHistory = useCallback((next) => {
    try {
      if (next.length > 0) localStorage.setItem('clipboardHistory', JSON.stringify(next));
      else localStorage.removeItem('clipboardHistory');
      setHistory(next);
    } catch (error) {
      console.error('History save failed:', error);
    }
  }, [setHistory]);

  const commitCapture = useCallback((payload) => {
    const kind = classifyPayload(payload.content, payload.type);
    const mark = fingerprint(kind, payload.content);
    if (!payload.force && mark === lastFingerprintRef.current) return;
    if (!payload.force && historyRef.current[0]?.content === payload.content) {
      lastFingerprintRef.current = mark;
      return;
    }
    const entry = createHistoryEntry({ ...payload, type: kind });
    lastFingerprintRef.current = mark;
    setHistory(mergeHistoryEntry(historyRef.current, entry, optionsRef.current));
  }, [setHistory]);

  const clearHistory = useCallback(async () => {
    const api = desktop();
    try {
      if (api?.history?.clear) await api.history.clear();
      else {
        lastFingerprintRef.current = '';
        persistLocalHistory([]);
      }
    } catch (error) {
      console.error('History clear failed:', error);
    }
  }, [persistLocalHistory]);

  const removeItems = useCallback((ids) => {
    const api = desktop();
    if (api?.history?.remove) {
      api.history.remove(ids).catch((error) => console.error('History removal failed:', error));
    } else {
      const removed = new Set(ids);
      persistLocalHistory(historyRef.current.filter((row) => !removed.has(row.id)));
    }
  }, [persistLocalHistory]);

  const deleteItem = useCallback((id) => {
    const rows = nativeRowsRef.current;
    const selected = rows.get(id);
    // A deduplicated copy should not reappear after its visible row is deleted.
    const ids = selected ? [...rows.values()].filter((row) => row.content === selected.content).map((row) => row.id) : [id];
    removeItems(ids);
  }, [removeItems]);

  const copyToClipboard = useCallback(async (content, type, { recordHistory = false } = {}) => {
    const api = desktop();
    try {
      if (api?.clip) {
        // Native fingerprinting prevents the app's own write from being captured twice.
        if (type === 'image') await api.clip.writeImage(content, recordHistory);
        else if (type === 'file') {
          const files = parseFileReferences(content);
          if (files.length === 0) return false;
          await api.clip.writeFiles(files, recordHistory);
        } else await api.clip.writeText(content, recordHistory);
        return true;
      }

      if (type === 'file') {
        return false;
      }
      if (type === 'image') {
        const response = await fetch(content);
        const blob = await response.blob();
        await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
      } else {
        await navigator.clipboard.writeText(content);
      }
      if (recordHistory) {
        commitCapture({
          content,
          type,
          timestamp: new Date().toISOString(),
          force: true,
        });
      }
      return true;
    } catch (error) {
      console.error('Copy failed:', error);
      return false;
    }
  }, [commitCapture]);

  const handleSaveEdit = useCallback((id, content) => {
    const kind = classifyPayload(content);
    const preview = makePreview(content, kind);
    const api = desktop();
    if (api?.history?.updateText) {
      api.history.updateText(id, content, kind, preview)
        .catch((error) => console.error('History edit failed:', error));
      return;
    }
    persistLocalHistory(historyRef.current.map((row) => (
      row.id === id ? { ...row, content, type: kind, preview } : row
    )));
  }, [persistLocalHistory]);

  const handleSaveImage = useCallback(async (id, content) => {
    const current = historyRef.current.find((row) => row.id === id);
    if (!current || current.type !== 'image') return false;
    const api = desktop();
    if (api?.history?.updateImage) {
      const saved = await api.history.updateImage(id, content);
      if (saved) await syncNativeHistoryRef.current?.();
      return saved;
    }
    const updated = { ...current, content, preview: '', originalContent: current.originalContent || current.content };
    const next = historyRef.current.map((row) => row.id === id ? updated : row);
    localStorage.setItem('clipboardHistory', JSON.stringify(next));
    setHistory(next);
    return true;
  }, [setHistory]);

  useEffect(() => {
    if (!settingsLoaded) return undefined;
    const api = desktop();
    if (!api?.history?.sync) {
      try {
        const legacy = localStorage.getItem('clipboardHistory');
        const next = trimHistory(normalizeHistory(legacy ? JSON.parse(legacy) : []), optionsRef.current);
        setHistory(next);
        if (next[0]) lastFingerprintRef.current = fingerprint(next[0].type, next[0].content);
      } catch {
        setHistory([]);
      } finally {
        setLoading(false);
      }
      return undefined;
    }

    let active = true;
    let inFlight = null;
    let pending = false;
    // Keep even the native duplicates that the visible history filters out.
    nativeRowsRef.current = new Map();
    const fetchChanges = async () => {
      while (active && pending) {
        pending = false;
        try {
          const rows = nativeRowsRef.current;
          const known = Object.fromEntries([...rows].map(([id, row]) => [id, row.contentRevision ?? 0]));
          const { order, entries } = await api.history.sync(known);
          if (!active) return;
          for (const entry of entries) rows.set(entry.id, normalizeHistoryEntry(entry));
          const ordered = order.map((id) => rows.get(id));
          nativeRowsRef.current = new Map(ordered.map((row) => [row.id, row]));
          setHistory(trimHistory(ordered, optionsRef.current));
        } catch (error) {
          console.error('History synchronization failed:', error);
        } finally {
          if (active) setLoading(false);
        }
      }
    };
    const syncFromNative = () => {
      if (!active) return;
      pending = true;
      inFlight ??= fetchChanges().finally(() => {
        inFlight = null;
        if (pending && active) return syncFromNative();
      });
      return inFlight;
    };

    syncNativeHistoryRef.current = syncFromNative;
    const offChanged = api.history.onChanged(syncFromNative, syncFromNative);
    const offWipe = api.history.onWipeShortcut(clearHistory);
    return () => {
      active = false;
      syncNativeHistoryRef.current = null;
      offChanged();
      offWipe();
    };
  }, [clearHistory, setHistory, settingsLoaded]);

  useEffect(() => {
    if (!settingsLoaded) return;
    const native = desktop();
    const current = native ? [...nativeRowsRef.current.values()] : historyRef.current;
    const kept = new Set(trimHistory(current, { maxItems, autoDelete }).map((row) => row.id));
    const removed = current.filter((row) => !kept.has(row.id)).map((row) => row.id);
    if (removed.length > 0) removeItems(removed);
  }, [autoDelete, maxItems, removeItems, settingsLoaded]);

  return {
    loading,
    clipboardHistory,
    clearHistory,
    deleteItem,
    copyToClipboard,
    handleSaveEdit,
    handleSaveImage,
  };
}
