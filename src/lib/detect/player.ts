import { classify, decodeUrlLiteral, identityOf } from './classify';
import { hash, resolutionHint } from '../util';

export interface PlayerSource {
  url: string;
  height?: number;
  mime?: string;
  groupKey: string;
}

export function qualityHeight(label?: string): number | undefined {
  if (!label) return;
  const h = resolutionHint(label).height;
  if (h) return h;
  if (/^\s*4k\b/i.test(label)) return 2160;
  if (/^\s*8k\b/i.test(label)) return 4320;
  if (/^\d{3,4}$/.test(label)) return Number(label);
}

/** Scope each group to the actual list of source identities. Signed request URLs stay intact. */
export function groupSources(sources: Omit<PlayerSource, 'groupKey'>[]): PlayerSource[] {
  if (!sources.length) return [];
  const distinct = [...new Map(sources.map(s => [s.url, s])).values()];
  const groupKey = 'player:' + hash(JSON.stringify(distinct.map(s => identityOf(s.url)).sort()));
  return distinct.map(s => ({ ...s, groupKey }));
}

interface Scope {
  fields: Map<string, string>;
  list?: Omit<PlayerSource, 'groupKey'>[];
}

// Only read literal properties. The surrounding script can contain other objects, comments
// and expressions. Never execute page code or combine sources from different player objects.
export function playerSources(text: string, base: string): PlayerSource[] {
  if (!/video_(?:alt_)?url|sources|qualities|renditions|formats/i.test(text)) return [];
  const result: PlayerSource[] = [];
  const stack: Scope[] = [];
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60|[\w$]+|[^\s]/g;
  let previous = '', key = '', fieldValue: string | undefined;
  const source = (value: string, label?: string, mime?: string) => {
    try {
      const url = new URL(decodeUrlLiteral(value).replace(/&amp;/gi, '&'), base);
      const c = classify(url.href, mime);
      if (c && 'kind' in c && c.kind === 'direct' && !c.audioOnly && !url.username && !url.password) {
        return { url: url.href, height: qualityHeight(label) ?? resolutionHint(url.href).height, mime };
      }
    } catch { /* Not a literal media URL. */ }
  };
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (token.startsWith('//') || token.startsWith('/*')) continue;
    const scope = stack.at(-1);
    if ((token === ',' || token === '}') && fieldValue !== undefined && scope && scope.fields.size < 150) {
      scope.fields.set(key, fieldValue);
    }
    fieldValue = undefined;
    if (token === '{' || token === '[') {
      if (stack.length >= 128) break;
      const isSources = token === '[' && previous === ':' && /^(sources|qualities|renditions|formats)$/i.test(key);
      stack.push({ fields: new Map(), list: isSources ? [] : undefined });
    } else if (token === '}' || token === ']') {
      const closed = stack.pop();
      if (closed?.list) result.push(...groupSources(closed.list));
      if (closed && token === '}') {
        const fields = closed.fields;
        const alternatives = [];
        for (const [name, value] of fields) {
          if (!/^video_(?:alt_)?url\d*$/.test(name)) continue;
          const candidate = source(value, fields.get(name + '_text'));
          if (candidate) alternatives.push(candidate);
        }
        if (alternatives.length) result.push(...groupSources(alternatives));
        const list = stack.at(-1)?.list;
        const url = fields.get('file') ?? fields.get('src') ?? fields.get('url');
        if (list && list.length < 80 && url) {
          const candidate = source(url, fields.get('height') ?? fields.get('label') ?? fields.get('quality') ?? fields.get('res'), fields.get('type'));
          if (candidate) list.push(candidate);
        }
      }
    } else if (token === ':') {
      key = previous.replace(/^["']|["']$/g, '').toLowerCase();
    } else if (previous === ':' && /^(?:["']|\d+$)/.test(token)) {
      fieldValue = /^["']/.test(token) ? token.slice(1, -1) : token;
    }
    previous = token;
    if (result.length >= 200) break;
  }
  return result.slice(0, 200);
}
