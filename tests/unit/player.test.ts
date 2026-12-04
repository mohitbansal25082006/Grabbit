import { afterEach, expect, it, vi } from 'vitest';
import { extractMediaUrls } from '@/lib/detect/classify';
import { playerSources } from '@/lib/detect/player';
import { addMedia, setTabFlags } from '@/lib/detect/registry';
import { pickDirectItem } from '@/lib/quality';
import { buildRequest } from '@/lib/request';
import { DEFAULT_SETTINGS } from '@/lib/settings';

const page = 'https://player.test/watch/123/';
afterEach(() => vi.unstubAllGlobals());

it('preserves signed slash-terminated files and ignores extension-only string fragments', () => {
  expect(extractMediaUrls('[".mp4","/.mp4?sig=1","../assets/clip.mp4/?s=a%2Fb&amp;x=2"]', page))
    .toEqual(['https://player.test/watch/assets/clip.mp4/?s=a%2Fb&x=2']);
});

it('pairs numbered quality labels with URLs in the same player object, in either order', () => {
  const entries = playerSources(
    "const first = {video_alt_url2_text:'1080p FHD', video_url:'low.mp4/', video_url_text:'480p', video_alt_url2:'high.mp4/?sig=x%2Fy'};"
    + "const second = {video_url:'other.mp4',video_url_text:'720p'};", page);
  expect(entries.map(s => s.height)).toEqual([480, 1080, 720]);
  expect(entries[0].groupKey).toBe(entries[1].groupKey);
  expect(entries[1].groupKey).not.toBe(entries[2].groupKey);
  expect(entries[1].url).toBe(page + 'high.mp4/?sig=x%2Fy');
});

it('reads labeled source arrays in inline code and JSON without evaluating expressions or mixing playlist entries', () => {
  const config = {playlist: [{sources: [{file: '/file', type: 'video/mp4', label: '4K'}, {src: '/a.mp4', height: 720}]},
    {sources: [{url: '/b.mp4', label: '1080p'}, {file: '/index.m3u8'}, {src: '/segment1.mp4'}]}]};
  const sources = playerSources(JSON.stringify(config), page);
  expect(sources.map(s => s.height)).toEqual([2160, 720, 1080]);
  expect(sources[1].groupKey).not.toBe(sources[2].groupKey);
  expect(playerSources("({sources:[{file:'part.mp4' + dynamic, label:'720p'}]})", page)).toEqual([]);
});

it('keeps token-only qualities distinct and uses headers observed at the final destination', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('chrome', {storage: {session: {get: async () => ({}), set: async () => {}}}});
  try {
    const input = {pageUrl: page, frameId: 3, kind: 'direct' as const, source: 'player' as const, groupKey: 'player:one'};
    const a = (await addMedia(512, {...input, url: page + 'v.mp4?token=a', height: 480}))!.item;
    const b = (await addMedia(512, {...input, url: page + 'v.mp4?token=b', height: 1080}))!.item;
    expect(a.id).not.toBe(b.id);
    const url = 'https://delivery.test/file?id=3';
    const observed = await addMedia(512, {...input, url: b.url, source: 'network', resolvedUrl: url, headers: {referer: page}});
    expect(observed?.item.id).toBe(b.id);
    expect(buildRequest(b, DEFAULT_SETTINGS)).toMatchObject({url, headers: {referer: page}});
    expect(pickDirectItem([a,b], 'best')?.id).toBe(b.id);
    expect(pickDirectItem([a,b], '720')?.id).toBe(a.id);
    const refreshed = (await addMedia(512, {...input, url: page + 'v.mp4?token=new', height: 1080}))!.item;
    expect(refreshed.id).toBe(b.id);
    expect(refreshed.resolvedUrl).toBeUndefined();
    expect(refreshed.headers).toBeUndefined();
    await setTabFlags(512, {drm: true}, '3');
    expect(refreshed.drm).toBe(true);
    const otherFrame = (await addMedia(512, {...input, frameId: 4, url: a.url, height: 480}))!.item;
    expect(otherFrame.id).not.toBe(a.id);
    expect(otherFrame.drm).toBeFalsy();
  } finally {
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  }
});
