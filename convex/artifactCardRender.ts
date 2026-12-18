"use node";

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { v } from 'convex/values';
import { initWasm, Resvg, type ResvgRenderOptions } from '@resvg/resvg-wasm';
import { internal } from './_generated/api';
import { env, internalAction } from './_generated/server';
import { CARD_FONTS, CARD_SCAN_BYTES, cardSvg, displayTitle, pageCardText, type Measure } from './artifactCard';
import { escapeHtml } from './shareCard';

// Fonts and the bear come from the website's own files (web/public), which
// static hosting serves on this deployment's site URL.
const ASSETS = ['/fonts/allo/Allo-Bold.otf', '/fonts/allo/Allo-Regular.otf', '/fonts/Caveat-Bold.ttf'] as const;

let ready: Promise<{ options: ResvgRenderOptions; icon?: string }> | undefined;

async function load() {
  const wasm = await readFile(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'));
  await initWasm(wasm);
  const site = env.CONVEX_SITE_URL;
  const get = async (path: string) => {
    const res = await fetch(new URL(path, site));
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  };
  const fontBuffers = await Promise.all(ASSETS.map(get));
  const icon = await get('/icon.png').then(
    (png) => `data:image/png;base64,${Buffer.from(png).toString('base64')}`,
    () => undefined,
  );
  return { options: { font: { fontBuffers, loadSystemFonts: false, defaultFontFamily: CARD_FONTS.title } }, icon };
}

export const render = internalAction({
  args: { slug: v.string() },
  returns: v.union(v.null(), v.bytes()),
  handler: async (ctx, { slug }): Promise<ArrayBuffer | null> => {
    const source = await ctx.runQuery(internal.artifacts.cardFor, { slug });
    if (!source) return null;
    if (source.png) return source.png;

    let head = source.html?.slice(0, CARD_SCAN_BYTES) ?? '';
    if (source.storageId) head = (await (await ctx.storage.get(source.storageId))?.slice(0, CARD_SCAN_BYTES).text()) ?? '';
    const text = pageCardText(head);

    ready ??= load().catch((error: unknown) => {
      ready = undefined;
      throw error;
    });
    const { options, icon } = await ready;
    const measure: Measure = (s, font) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="200"><text x="0" y="150" font-family="${CARD_FONTS.title}" font-weight="${font.weight}" font-size="${font.size}">${escapeHtml(s)}</text></svg>`;
      const r = new Resvg(svg, options);
      try {
        return r.getBBox()?.width ?? 0;
      } finally {
        r.free();
      }
    };
    const svg = cardSvg({ title: displayTitle(source.title, text), ...(text.description ? { description: text.description } : {}) }, measure, icon);
    const r = new Resvg(svg, options);
    let png: Uint8Array;
    try {
      png = r.render().asPng();
    } finally {
      r.free();
    }
    const bytes = png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer;
    await ctx.runMutation(internal.artifacts.saveCard, { slug, key: source.key, png: bytes });
    return bytes;
  },
});
