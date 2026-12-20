import type { ToolDef } from '../../../types';
import { B, I, N, O, S, fail, gcdInt, optNumber, reqNumber, reqString, round, own } from '../util';

type RGB = { r: number; g: number; b: number };
type HSL = { h: number; s: number; l: number };

export function parseColor(raw: string): RGB {
  const s = raw.trim().toLowerCase();
  const named: Record<string, string> = { black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', gray: '#808080', grey: '#808080', yellow: '#ffff00', orange: '#ffa500', purple: '#800080' };
  const hex = own(named, s) ?? s;
  let m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(hex);
  if (m) {
    const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
  }
  m = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*(?:[,/]\s*[\d.]+%?\s*)?\)$/.exec(s);
  if (m) {
    const [r, g, b] = [m[1], m[2], m[3]].map(Number);
    if ([r, g, b].some((v) => v > 255)) fail('RGB components must be 0-255');
    return { r, g, b };
  }
  m = /^hsla?\(\s*(-?[\d.]+)(?:deg)?\s*[, ]\s*([\d.]+)%\s*[, ]\s*([\d.]+)%\s*(?:[,/]\s*[\d.]+%?\s*)?\)$/.exec(s);
  if (m) return hslToRgb({ h: Number(m[1]), s: Number(m[2]), l: Number(m[3]) });
  fail(`Unrecognized color "${raw}" (use #rrggbb, #rgb, rgb(r,g,b), hsl(h,s%,l%) or a basic name)`);
}

function rgbToHsl({ r, g, b }: RGB): HSL {
  const [R, G, Bv] = [r / 255, g / 255, b / 255];
  const max = Math.max(R, G, Bv);
  const min = Math.min(R, G, Bv);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  let s = 0;
  if (d !== 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (max === R) h = ((G - Bv) / d) % 6;
    else if (max === G) h = (Bv - R) / d + 2;
    else h = (R - G) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h: Math.round(h), s: Math.round(s * 100), l: Math.round(l * 100) };
}

function hslToRgb({ h, s, l }: HSL): RGB {
  if (s > 100 || l > 100) fail('HSL saturation and lightness must be 0-100%');
  const S2 = s / 100;
  const L = l / 100;
  const c = (1 - Math.abs(2 * L - 1)) * S2;
  const hh = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hh % 2) - 1));
  const [r1, g1, b1] = hh < 1 ? [c, x, 0] : hh < 2 ? [x, c, 0] : hh < 3 ? [0, c, x] : hh < 4 ? [0, x, c] : hh < 5 ? [x, 0, c] : [c, 0, x];
  const m = L - c / 2;
  return { r: Math.round((r1 + m) * 255), g: Math.round((g1 + m) * 255), b: Math.round((b1 + m) * 255) };
}

const toHex = ({ r, g, b }: RGB) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;

function luminance({ r, g, b }: RGB): number {
  const f = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

const MIME: Record<string, [string, string]> = {
  png: ['image/png', 'image'], jpg: ['image/jpeg', 'image'], jpeg: ['image/jpeg', 'image'], gif: ['image/gif', 'image'], webp: ['image/webp', 'image'],
  svg: ['image/svg+xml', 'image'], ico: ['image/x-icon', 'image'], avif: ['image/avif', 'image'], bmp: ['image/bmp', 'image'], tiff: ['image/tiff', 'image'],
  mp4: ['video/mp4', 'video'], webm: ['video/webm', 'video'], mov: ['video/quicktime', 'video'], mkv: ['video/x-matroska', 'video'], avi: ['video/x-msvideo', 'video'],
  mp3: ['audio/mpeg', 'audio'], wav: ['audio/wav', 'audio'], ogg: ['audio/ogg', 'audio'], m4a: ['audio/mp4', 'audio'], flac: ['audio/flac', 'audio'],
  txt: ['text/plain', 'text'], md: ['text/markdown', 'text'], csv: ['text/csv', 'text'], html: ['text/html', 'text'], htm: ['text/html', 'text'], css: ['text/css', 'text'],
  js: ['text/javascript', 'text'], mjs: ['text/javascript', 'text'], ts: ['text/typescript', 'text'], xml: ['application/xml', 'application'], yaml: ['application/yaml', 'application'], yml: ['application/yaml', 'application'],
  json: ['application/json', 'application'], pdf: ['application/pdf', 'document'], zip: ['application/zip', 'archive'], gz: ['application/gzip', 'archive'], tar: ['application/x-tar', 'archive'],
  doc: ['application/msword', 'document'], docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'document'],
  xls: ['application/vnd.ms-excel', 'document'], xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'document'],
  ppt: ['application/vnd.ms-powerpoint', 'document'], pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'document'],
  woff: ['font/woff', 'font'], woff2: ['font/woff2', 'font'], ttf: ['font/ttf', 'font'], otf: ['font/otf', 'font'], wasm: ['application/wasm', 'application'],
};

export const mediaTools: ToolDef[] = [
  {
    id: 'media-color-convert',
    name: 'Color Convert',
    description: 'Converts a color between HEX, RGB and HSL (accepts #rgb, #rrggbb, rgb(), hsl() or a basic name). Use it when styling UIs, charts or brand assets that need a specific color format.',
    category: 'media', risk: 'low', mode: 'local',
    input: O({ color: S('Color, e.g. #3366cc, rgb(51,102,204), hsl(220,60%,50%)') }, ['color']),
    output: O({
      hex: S('#rrggbb'), rgb: O({ r: I('Red'), g: I('Green'), b: I('Blue') }), hsl: O({ h: I('Hue'), s: I('Saturation %'), l: I('Lightness %') }),
      css: O({ rgb: S('rgb() string'), hsl: S('hsl() string') }),
    }),
    examples: [
      { input: { color: '#3366CC' }, output: { hex: '#3366cc', rgb: { r: 51, g: 102, b: 204 }, hsl: { h: 220, s: 60, l: 50 }, css: { rgb: 'rgb(51, 102, 204)', hsl: 'hsl(220, 60%, 50%)' } } },
      { input: { color: 'hsl(0, 100%, 50%)' }, output: { hex: '#ff0000', rgb: { r: 255, g: 0, b: 0 }, hsl: { h: 0, s: 100, l: 50 }, css: { rgb: 'rgb(255, 0, 0)', hsl: 'hsl(0, 100%, 50%)' } } },
    ],
    run: (input) => {
      const rgb = parseColor(reqString(input, 'color', { max: 100 }));
      const hsl = rgbToHsl(rgb);
      return { hex: toHex(rgb), rgb, hsl, css: { rgb: `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`, hsl: `hsl(${hsl.h}, ${hsl.s}%, ${hsl.l}%)` } };
    },
  },
  {
    id: 'media-contrast-ratio',
    name: 'Contrast Ratio (WCAG)',
    description: 'Calculates the WCAG 2.x contrast ratio between text and background colors and whether it passes AA/AAA. Use it to check accessibility of UI colors, charts or slides.',
    category: 'media', risk: 'low', mode: 'local',
    input: O({ foreground: S('Text color'), background: S('Background color') }, ['foreground', 'background']),
    output: O({ ratio: N('Contrast ratio (1-21)'), aa: B('AA normal text (>= 4.5)'), aaLarge: B('AA large text (>= 3)'), aaa: B('AAA normal text (>= 7)'), aaaLarge: B('AAA large text (>= 4.5)') }),
    examples: [
      { input: { foreground: '#000', background: '#fff' }, output: { ratio: 21, aa: true, aaLarge: true, aaa: true, aaaLarge: true } },
      { input: { foreground: '#777777', background: '#ffffff' }, output: { ratio: 4.48, aa: false, aaLarge: true, aaa: false, aaaLarge: false } },
    ],
    run: (input) => {
      const a = luminance(parseColor(reqString(input, 'foreground', { max: 100 })));
      const b = luminance(parseColor(reqString(input, 'background', { max: 100 })));
      const raw = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      return { ratio: round(raw, 2), aa: raw >= 4.5, aaLarge: raw >= 3, aaa: raw >= 7, aaaLarge: raw >= 4.5 };
    },
  },
  {
    id: 'media-aspect-ratio',
    name: 'Aspect Ratio & Resize',
    description: 'Reduces width × height to an aspect ratio (e.g. 16:9) and computes the other side when resizing to a target width or height. Use it for video/image exports such as Shorts (9:16) or thumbnails.',
    category: 'media', risk: 'low', mode: 'local',
    input: O({ width: I('Width in px'), height: I('Height in px'), targetWidth: I('Resize to this width'), targetHeight: I('Resize to this height') }, ['width', 'height']),
    output: O({ ratio: S('W:H'), decimal: N('width / height'), orientation: S('landscape | portrait | square'), scaled: O({ width: I('Width'), height: I('Height') }, [], 'Present when a target is given') }),
    examples: [
      { input: { width: 1920, height: 1080, targetWidth: 1280 }, output: { ratio: '16:9', decimal: 1.7778, orientation: 'landscape', scaled: { width: 1280, height: 720 } } },
      { input: { width: 1080, height: 1920, targetHeight: 1280 }, output: { ratio: '9:16', decimal: 0.5625, orientation: 'portrait', scaled: { width: 720, height: 1280 } } },
    ],
    run: (input) => {
      const w = reqNumber(input, 'width', { min: 1, max: 1e6, integer: true });
      const h = reqNumber(input, 'height', { min: 1, max: 1e6, integer: true });
      const g = gcdInt(w, h);
      const out: Record<string, unknown> = { ratio: `${w / g}:${h / g}`, decimal: round(w / h, 4), orientation: w > h ? 'landscape' : w < h ? 'portrait' : 'square' };
      const tw = optNumber(input, 'targetWidth', 0, { min: 0, max: 1e6, integer: true });
      const th = optNumber(input, 'targetHeight', 0, { min: 0, max: 1e6, integer: true });
      if (tw) out.scaled = { width: tw, height: Math.round((tw * h) / w) };
      else if (th) out.scaled = { width: Math.round((th * w) / h), height: th };
      return out;
    },
  },
  {
    id: 'media-mime-lookup',
    name: 'MIME Type Lookup',
    description: 'Returns the MIME type and media category for a file name or extension. Use it when uploading files, setting Content-Type headers or validating attachments.',
    category: 'media', risk: 'low', mode: 'local',
    input: O({ filename: S('File name or extension, e.g. report.pdf or .png') }, ['filename']),
    output: O({ extension: S('Lower-case extension'), mimeType: S('MIME type'), category: S('image | video | audio | text | document | archive | font | application | unknown'), known: B('Whether the extension is known') }),
    examples: [
      { input: { filename: 'Quarterly Report.PDF' }, output: { extension: 'pdf', mimeType: 'application/pdf', category: 'document', known: true } },
      { input: { filename: '.webp' }, output: { extension: 'webp', mimeType: 'image/webp', category: 'image', known: true } },
      { input: { filename: 'data.xyz' }, output: { extension: 'xyz', mimeType: 'application/octet-stream', category: 'unknown', known: false } },
    ],
    run: (input) => {
      const name = reqString(input, 'filename', { max: 1000 }).trim();
      const m = /\.([A-Za-z0-9]+)$/.exec(name) ?? /^([A-Za-z0-9]+)$/.exec(name);
      if (!m) fail('Could not find a file extension');
      const ext = m[1].toLowerCase();
      const hit = own(MIME, ext);
      return hit ? { extension: ext, mimeType: hit[0], category: hit[1], known: true } : { extension: ext, mimeType: 'application/octet-stream', category: 'unknown', known: false };
    },
  },
];
