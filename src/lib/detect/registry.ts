// Per-tab registry of detected media. Lives in the service worker, persisted to
// chrome.storage.session so it survives worker restarts.
import type { DetectedMedia, MediaInfo } from '../types';
import { groupKeyFor, hash, isBlockedUrl, resolutionHint } from '../util';
import { identityOf } from './classify';

export interface PageMeta {
  title?: string;
  image?: string;
  favicon?: string;
  description?: string;
}

export interface TabState {
  url?: string;
  title?: string;
  items: DetectedMedia[];
  drm?: boolean;
  drmDocuments?: string[];
  mse?: boolean;
  meta?: PageMeta;
  /** Captured video-element thumbnails keyed by media src (or '*' for the main player). */
  thumbs?: Record<string, string>;
  childIds?: string[];
}

const MAX_ITEMS = 80;
const cache = new Map<number, TabState>();
const dirty = new Set<number>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<(tabId: number) => void>();

const keyOf = (tabId: number) => `tab:${tabId}`;

export function onRegistryChange(cb: (tabId: number) => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export async function getTab(tabId: number): Promise<TabState> {
  let s = cache.get(tabId);
  if (s) return s;
  try {
    const r = await chrome.storage.session.get(keyOf(tabId));
    s = (r[keyOf(tabId)] as TabState) ?? { items: [] };
  } catch {
    s = { items: [] };
  }
  const existing = cache.get(tabId);
  if (existing) return existing;
  cache.set(tabId, s);
  return s;
}

function markDirty(tabId: number) {
  dirty.add(tabId);
  for (const l of listeners) l(tabId);
  if (!flushTimer) flushTimer = setTimeout(flush, 250);
}

async function flush() {
  flushTimer = undefined;
  const ids = [...dirty];
  dirty.clear();
  const data: Record<string, TabState> = {};
  for (const id of ids) {
    const s = cache.get(id);
    if (s) data[keyOf(id)] = s;
  }
  try {
    await chrome.storage.session.set(data);
  } catch {
    // Quota exceeded (thumbnails) → drop thumbnails and retry once.
    for (const s of Object.values(data)) {
      s.thumbs = {};
      for (const it of s.items) if (it.thumbnail?.startsWith('data:')) it.thumbnail = undefined;
    }
    await chrome.storage.session.set(data).catch(() => {});
  }
}

export async function resetTab(tabId: number, url?: string) {
  cache.set(tabId, { items: [], url });
  markDirty(tabId);
}

export async function removeTab(tabId: number) {
  cache.delete(tabId);
  await chrome.storage.session.remove(keyOf(tabId)).catch(() => {});
}

export type AddInput = Omit<DetectedMedia, 'id' | 'tabId' | 'detectedAt'> & { detectedAt?: number };

function mediaId(tabId: number, url: string, frameId = 0) {
  return hash(`${tabId}|${frameId ? frameId + '|' : ''}${identityOf(url)}`);
}

/** Add or merge a detected item. Returns the item and whether it's new. */
export async function addMedia(tabId: number, input: AddInput): Promise<{ item: DetectedMedia; isNew: boolean } | null> {
  if (isBlockedUrl(input.url) || isBlockedUrl(input.pageUrl)) return null;
  const s = await getTab(tabId);
  let id = mediaId(tabId, input.url, input.frameId);
  const exact = s.items.find(i => (i.frameId ?? 0) === (input.frameId ?? 0) && i.url === input.url);
  let existing = exact ?? s.items.find(i => i.id === id);
  // Some players put the entire rendition identifier in an otherwise volatile token.
  if (!exact && input.source === 'player' && input.height && existing?.height && existing.height !== input.height) {
    id = hash(`${id}|${input.height}`);
    existing = s.items.find(i => i.id === id);
  }
  if (!existing && input.source !== 'player') {
    existing = s.items.find(i => i.frameId === input.frameId && i.resolvedUrl === input.url);
    if (existing) input = { ...input, url: existing.url, resolvedUrl: existing.resolvedUrl };
  }
  if (input.resolvedUrl && input.resolvedUrl !== input.url) {
    s.items = s.items.filter(i => i === existing || i.frameId !== input.frameId || i.url !== input.resolvedUrl || i.groupKey?.startsWith('player:'));
  }
  const protectedPlayer = input.groupKey?.startsWith('player:') && s.drmDocuments?.includes(input.documentId ?? String(input.frameId ?? 0));
  if (existing) {
    // Refresh URL (fresh tokens) and fill missing fields; keep analysis.
    const merged: DetectedMedia = { ...existing };
    if (input.source === 'player' || input.source === 'network') {
      if (merged.url !== input.url || (input.source === 'network' && merged.resolvedUrl !== input.resolvedUrl)) {
        merged.resolvedUrl = undefined;
        merged.headers = undefined;
        merged.info = undefined;
        merged.error = undefined;
        merged.source = input.source;
      }
      merged.url = input.url;
    }
    if (input.source === 'network') {
      merged.resolvedUrl = input.resolvedUrl;
      merged.headers = input.headers;
      merged.error = undefined;
    }
    if (input.source === 'player') {
      merged.groupKey = input.groupKey;
      if (protectedPlayer) merged.drm = true;
      if (!merged.info?.videos[0]?.height && input.height) merged.height = input.height;
    }
    if (input.documentId) merged.documentId = input.documentId;
    for (const k of ['mime', 'size', 'title', 'thumbnail', 'duration', 'width', 'height', 'headers', 'pageTitle'] as const) {
      if (input[k] != null && (merged[k] == null || k === 'size' || k === 'headers')) (merged as any)[k] = input[k];
    }
    if (input.source === 'network' || (existing.source === 'json' && input.source !== 'json')) merged.source = input.source;
    if (merged.kind === 'direct' && input.kind !== 'direct') {
      merged.kind = input.kind;
      merged.info = undefined;
      merged.groupKey = undefined;
    }
    Object.assign(existing, merged);
    markDirty(tabId);
    return { item: existing, isNew: false };
  }
  const hint = input.kind === 'direct' ? resolutionHint(input.url) : {};
  const item: DetectedMedia = {
    ...input,
    width: input.width ?? hint.width,
    height: input.height ?? hint.height,
    id,
    tabId,
    detectedAt: input.detectedAt ?? Date.now(),
    groupKey: input.kind === 'direct' ? input.groupKey ?? groupKeyFor(input.url) : undefined,
    hidden: s.childIds?.includes(id) || undefined,
  };
  if ((s.drm && item.kind !== 'direct') || protectedPlayer) item.drm = true;
  s.items.push(item);
  if (s.items.length > MAX_ITEMS) {
    const speculative = s.items.findIndex((i) => i.source === 'json' && !i.info);
    const index = speculative >= 0 ? speculative : s.items.findIndex((i) => i.hidden);
    const [removed] = s.items.splice(Math.max(index, 0), 1);
    if (removed === item) return null;
  }
  markDirty(tabId);
  return { item, isNew: true };
}

export async function updateMedia(tabId: number, id: string, patch: Partial<DetectedMedia>) {
  const s = await getTab(tabId);
  const it = s.items.find((i) => i.id === id);
  if (!it) return undefined;
  Object.assign(it, patch);
  markDirty(tabId);
  return it;
}

/** Apply an analysis result: store info and hide child resources (variant playlists etc.). */
export async function applyInfo(tabId: number, id: string, info: MediaInfo) {
  const s = await getTab(tabId);
  const it = s.items.find((i) => i.id === id);
  if (!it) return undefined;
  it.info = info;
  it.analyzing = false;
  it.error = undefined;
  if (info.duration) it.duration = info.duration;
  if (info.drm) it.drm = true;
  it.live = info.live;
  if (info.size) it.size = info.size;
  const top = info.videos[0];
  if (it.kind === 'direct' && top) {
    it.width = top.width ?? it.width;
    it.height = top.height ?? it.height;
    if (!info.videos.some((v) => v.height) && info.audios.length) it.audioOnly = true;
  }
  if (info.childUrls?.length) {
    const childIds = info.childUrls.map(u => mediaId(tabId, u, it.frameId));
    s.childIds = [...new Set([...(s.childIds ?? []), ...childIds])].slice(-500);
    for (const other of s.items) if (other.id !== id && childIds.includes(other.id)) other.hidden = true;
  }
  markDirty(tabId);
  return it;
}

export async function setTabFlags(tabId: number, flags: Partial<Pick<TabState, 'drm' | 'mse' | 'meta' | 'url' | 'title'>>, documentKey?: string) {
  const s = await getTab(tabId);
  Object.assign(s, flags);
  if (flags.drm) {
    if (documentKey) s.drmDocuments = [...new Set([...(s.drmDocuments ?? []), documentKey])];
    for (const item of s.items) {
      if (item.kind !== 'direct' || (item.groupKey?.startsWith('player:') && (item.documentId ?? String(item.frameId ?? 0)) === documentKey)) item.drm = true;
    }
  }
  markDirty(tabId);
}

export async function setThumb(tabId: number, src: string, dataUrl: string) {
  const s = await getTab(tabId);
  s.thumbs = s.thumbs ?? {};
  s.thumbs[src] = dataUrl;
  const keys = Object.keys(s.thumbs);
  if (keys.length > 12) delete s.thumbs[keys[0]];
  markDirty(tabId);
}

/** Fill in a thumbnail from captured frames or the page's og:image when the item has none. */
export function withThumb(s: TabState, i: DetectedMedia): DetectedMedia {
  const thumb = i.thumbnail || s.thumbs?.[i.url] || s.thumbs?.['*'] || s.meta?.image;
  return thumb && thumb !== i.thumbnail ? { ...i, thumbnail: thumb } : i;
}

/** Visible, sorted items for the UI (manifests first, then biggest files). */
export function visibleItems(s: TabState, minSize = 0): DetectedMedia[] {
  const items = s.items.filter((i) => !i.hidden && !(i.kind === 'direct' && i.size != null && i.size < minSize && !i.info));
  const rank = (i: DetectedMedia) => (i.drm ? 0 : i.kind === 'direct' ? (i.audioOnly ? 1 : 2) : 3);
  return items
    .map((i) => withThumb(s, i))
    .sort((a, b) =>
      Number(!!a.drm) - Number(!!b.drm) ||
      Number(a.source === 'json' && !a.info) - Number(b.source === 'json' && !b.info) ||
      Number(!!a.error) - Number(!!b.error) ||
      Number(!!a.live) - Number(!!b.live) ||
      rank(b) - rank(a) ||
      Number(!!b.groupKey?.startsWith('player:')) - Number(!!a.groupKey?.startsWith('player:')) ||
      (b.duration ?? 0) - (a.duration ?? 0) ||
      (b.size ?? 0) - (a.size ?? 0) ||
      a.detectedAt - b.detectedAt);
}
