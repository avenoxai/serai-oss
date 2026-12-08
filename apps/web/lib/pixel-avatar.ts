// Deterministic pixel-avatar generator.
//
// Every user gets a stable, unique little pixel critter (a cute animal or a
// humanoid) derived purely from a seed string — same seed always yields the
// same avatar, on every device, with zero network calls. The look stays
// "always cute, never weird" because the sprites are hand-authored and
// mirror-symmetric, and the colours come from a constrained harmonic HSL
// algorithm rather than raw randomness (random RGB is exactly how you get
// muddy, weird palettes).
//
// Pure module: no React, no DOM, no Node APIs. Safe to import on the server,
// in the browser, and in unit tests.

export type PixelAvatarKind = "animal" | "human";

export type PixelAvatarPalette = {
  /** Soft pastel circle background. */
  bg: string;
  /** Dark, hue-tinted silhouette outline (added automatically around sprites). */
  outline: string;
  /** Primary fill (animal coat / human skin). */
  body: string;
  /** Darker body tone for depth. */
  shade: string;
  /** Lighter body tone (belly, muzzle, forehead). */
  light: string;
  /** Eyes — near-black but hue-tinted so it reads soft, not harsh. */
  eye: string;
  /** Accent (nose, cheeks, beak, blush, inner ear). */
  accent: string;
  /** Hair (humanoids only). */
  hair: string;
  /** Highlight / sparkle. */
  white: string;
};

export type PixelAvatarCell = { x: number; y: number; fill: string };

export type PixelAvatar = {
  species: string;
  kind: PixelAvatarKind;
  /** Grid edge length in logical pixels. */
  size: number;
  palette: PixelAvatarPalette;
  /** Final role grid (post mirror + auto-outline), `size` rows × `size` cols. */
  grid: string[];
  /** Flattened paintable cells (transparent cells omitted). */
  cells: PixelAvatarCell[];
};

export const PIXEL_AVATAR_SIZE = 12;
/** Transparent margin around the sprite so the critter "floats" inside the circle. */
export const PIXEL_AVATAR_PAD = 2;
/** Full render canvas edge (sprite + padding on both sides). */
export const PIXEL_AVATAR_CANVAS = PIXEL_AVATAR_SIZE + PIXEL_AVATAR_PAD * 2;

// ---------------------------------------------------------------------------
// Seeded RNG — xmur3 to hash the seed string into a 32-bit state, mulberry32
// to stream deterministic floats. Tiny, fast, well-distributed, dependency-free.
// ---------------------------------------------------------------------------

function xmur3(str: string): number {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i += 1) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^= h >>> 16) >>> 0;
}

type Rng = {
  next: () => number;
  int: (maxExclusive: number) => number;
  pick: <T>(items: readonly T[]) => T;
};

function makeRng(seed: string): Rng {
  let a = xmur3(seed);
  const next = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (maxExclusive: number) => Math.floor(next() * maxExclusive),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!
  };
}

// ---------------------------------------------------------------------------
// Colour — HSL keeps the palette algorithm "logical": we move along the colour
// wheel in harmonic steps and keep saturation/lightness inside tasteful bands,
// so any seed lands on a coherent scheme instead of arbitrary RGB noise.
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 100) / 100;
  const lit = clamp(l, 0, 100) / 100;
  const c = (1 - Math.abs(2 * lit - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lit - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const toHex = (v: number) =>
    Math.round((v + m) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

// Hue offsets that always read as harmonious against the base: complementary,
// split-complementary, and analogous. We never pick a clashing near-miss.
const HARMONIC_OFFSETS = [30, -30, 150, 180, 210, 330] as const;

// Natural-looking human skin tones as [hue, sat, lightness] — kept in a warm
// band so humanoids never come out green/blue/"weird".
const SKIN_TONES: ReadonlyArray<readonly [number, number, number]> = [
  [28, 62, 87],
  [27, 58, 79],
  [26, 56, 71],
  [24, 52, 62],
  [22, 48, 52],
  [20, 44, 43],
  [18, 40, 34]
];

// Hair tones: mostly natural (black → platinum), with a few playful dye colours
// at the end. All cute, none weird.
const HAIR_TONES: ReadonlyArray<readonly [number, number, number]> = [
  [25, 28, 14],
  [28, 44, 24],
  [30, 50, 36],
  [33, 54, 52],
  [42, 60, 68],
  [45, 55, 82],
  [0, 0, 78],
  [350, 58, 54],
  [265, 42, 56],
  [205, 55, 55]
];

function animalPalette(rng: Rng): PixelAvatarPalette {
  const baseHue = rng.int(360);
  const sat = 58 + rng.next() * 20; // 58–78
  const bodyL = 55 + rng.next() * 9; // 55–64
  const accentHue = baseHue + rng.pick(HARMONIC_OFFSETS);
  const bgHue = baseHue + rng.pick(HARMONIC_OFFSETS);
  return {
    bg: hslToHex(bgHue, 48, 89),
    outline: hslToHex(baseHue, 35, 19),
    body: hslToHex(baseHue, sat, bodyL),
    shade: hslToHex(baseHue, sat, bodyL - 16),
    light: hslToHex(baseHue, sat * 0.45, Math.min(94, bodyL + 30)),
    eye: hslToHex(baseHue, 25, 17),
    accent: hslToHex(accentHue, 72, 64),
    hair: hslToHex(baseHue, sat, bodyL), // unused by animals; keep shape stable
    white: hslToHex(baseHue, 15, 98)
  };
}

function humanPalette(rng: Rng): PixelAvatarPalette {
  const [sh, ss, sl] = rng.pick(SKIN_TONES);
  const [hh, hs, hl] = rng.pick(HAIR_TONES);
  const bgHue = rng.int(360);
  return {
    bg: hslToHex(bgHue, 45, 89),
    outline: hslToHex(25, 30, 22),
    body: hslToHex(sh, ss, sl),
    shade: hslToHex(sh, ss, sl - 12),
    light: hslToHex(sh, ss * 0.8, Math.min(96, sl + 9)),
    eye: hslToHex(25, 24, 18),
    accent: hslToHex(350, 64, Math.min(86, sl + 6)), // blush, tuned to skin
    hair: hslToHex(hh, hs, hl),
    white: "#ffffff"
  };
}

// ---------------------------------------------------------------------------
// Sprites — authored as the LEFT half (6 columns) of a 12×12 grid and mirrored
// at build time, which guarantees perfect symmetry (the #1 reason generated
// pixel critters look intentional instead of glitchy). Role chars:
//   '.' transparent   'b' body      's' shade    'l' light/belly
//   'e' eye           'a' accent    'h' hair     'k' skin   'w' white
// Outlines are added automatically, so sprites only describe their fill.
// ---------------------------------------------------------------------------

type SpriteTemplate = { id: string; kind: PixelAvatarKind; left: string[] };

const SPRITES: readonly SpriteTemplate[] = [
  {
    id: "cat",
    kind: "animal",
    left: [
      "......",
      "..b...",
      "..bbb.",
      ".bbbbb",
      ".bbbbb",
      ".bebbb",
      ".bebbb",
      ".bbbll",
      ".bbbla",
      ".bbbbb",
      "..bbbb",
      "......"
    ]
  },
  {
    id: "fox",
    kind: "animal",
    left: [
      "......",
      ".bb...",
      ".bbb..",
      ".bbbbb",
      ".bbbbb",
      "lbebbb",
      "lbbbbb",
      ".bbbbl",
      ".bbbla",
      ".bbbll",
      "..bbbb",
      "......"
    ]
  },
  {
    id: "bear",
    kind: "animal",
    left: [
      "......",
      "bb....",
      "bbb...",
      ".bbbbb",
      ".bbbbb",
      ".bebbb",
      ".bbbbb",
      ".bblll",
      ".bblal",
      ".bblll",
      "..bbbb",
      "......"
    ]
  },
  {
    id: "bunny",
    kind: "animal",
    left: [
      "...bb.",
      "...ba.",
      "...ba.",
      ".bbbbb",
      ".bbbbb",
      ".bebbb",
      ".bbbbb",
      ".bbbll",
      ".bbbla",
      ".bbbbb",
      "..bbbb",
      "......"
    ]
  },
  {
    id: "mouse",
    kind: "animal",
    left: [
      "......",
      "baab..",
      "baaab.",
      "bbbbb.",
      ".bbbbb",
      ".bbbbb",
      ".bebbb",
      ".bbbll",
      ".bbbla",
      ".bbbbb",
      "..bbb.",
      "......"
    ]
  },
  {
    id: "frog",
    kind: "animal",
    left: [
      "..ww..",
      ".weew.",
      "bbbbbb",
      "bbbbbb",
      "bbbbbb",
      ".bbbbb",
      ".bllll",
      ".lllll",
      "..llll",
      "...ee.",
      "......",
      "......"
    ]
  },
  {
    id: "owl",
    kind: "animal",
    left: [
      ".b....",
      ".bb...",
      ".bbbbb",
      "bllbbb",
      "blelbb",
      "bllbbb",
      ".bbbba",
      ".bbbll",
      ".bllll",
      ".bllll",
      "..bbb.",
      "......"
    ]
  },
  {
    id: "person-short",
    kind: "human",
    left: [
      "......",
      ".hhhhh",
      "hhhhhh",
      "hkkkkh",
      ".kkkkk",
      ".kkekk",
      ".kkkkk",
      ".akkkk",
      ".kkkka",
      ".kkkkk",
      "..kkk.",
      "......"
    ]
  },
  {
    id: "person-long",
    kind: "human",
    left: [
      "......",
      ".hhhhh",
      "hhhhhh",
      "hhkkkk",
      "hkkkkk",
      "hkkekk",
      "hkkkkk",
      "hakkkk",
      "hkkkka",
      ".kkkkk",
      "..kkk.",
      "......"
    ]
  }
];

const FILLED = new Set(["b", "s", "l", "e", "a", "h", "k", "w"]);

function mirrorRow(left: string): string {
  return left + left.split("").reverse().join("");
}

/** Expand a left-half template into a full mirrored role grid. */
function expand(template: SpriteTemplate): string[] {
  return template.left.map(mirrorRow);
}

/**
 * Wrap the sprite silhouette in a 1px outline by promoting any transparent
 * cell that orthogonally touches a filled cell. Reads from the source grid so
 * outlines never cascade. This gives every critter a crisp, consistent edge
 * without authoring it by hand.
 */
function addOutline(grid: string[]): string[] {
  const rows = grid.length;
  const cols = grid[0]?.length ?? 0;
  const isFilled = (r: number, c: number) =>
    r >= 0 && r < rows && c >= 0 && c < cols && FILLED.has(grid[r]![c]!);
  return grid.map((row, r) =>
    row
      .split("")
      .map((cell, c) => {
        if (cell !== ".") return cell;
        if (isFilled(r - 1, c) || isFilled(r + 1, c) || isFilled(r, c - 1) || isFilled(r, c + 1)) {
          return "o";
        }
        return ".";
      })
      .join("")
  );
}

function colorForRole(role: string, palette: PixelAvatarPalette): string | null {
  switch (role) {
    case ".":
      return null;
    case "o":
      return palette.outline;
    case "b":
    case "k": // human skin shares the body slot
      return palette.body;
    case "s":
      return palette.shade;
    case "l":
      return palette.light;
    case "e":
      return palette.eye;
    case "a":
      return palette.accent;
    case "h":
      return palette.hair;
    case "w":
      return palette.white;
    default:
      return null;
  }
}

/** All sprite ids, exported for tests and tooling. */
export const PIXEL_AVATAR_SPECIES: readonly string[] = SPRITES.map((s) => s.id);

/**
 * Build a deterministic pixel avatar for a seed. Same seed → identical result.
 * Draw order is fixed (species, then palette) so the mapping never drifts.
 */
export function buildPixelAvatar(seed: string): PixelAvatar {
  const rng = makeRng(seed || "anon");
  const template = rng.pick(SPRITES);
  const palette = template.kind === "human" ? humanPalette(rng) : animalPalette(rng);
  const grid = addOutline(expand(template));

  const cells: PixelAvatarCell[] = [];
  grid.forEach((row, y) => {
    row.split("").forEach((role, x) => {
      const fill = colorForRole(role, palette);
      // Offset onto the padded canvas so the critter floats inside the circle.
      if (fill) cells.push({ x: x + PIXEL_AVATAR_PAD, y: y + PIXEL_AVATAR_PAD, fill });
    });
  });

  return {
    species: template.id,
    kind: template.kind,
    size: PIXEL_AVATAR_CANVAS,
    palette,
    grid,
    cells
  };
}

/**
 * Render an avatar to a standalone SVG string. Used by tooling/tests; the React
 * component renders the same cells natively. `px` is the rendered edge length.
 */
export function pixelAvatarSvg(seed: string, px = 96): string {
  const avatar = buildPixelAvatar(seed);
  const n = avatar.size;
  const rects = avatar.cells
    .map((c) => `<rect x="${c.x}" y="${c.y}" width="1" height="1" fill="${c.fill}"/>`)
    .join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" ` +
    `viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img">` +
    `<rect width="${n}" height="${n}" fill="${avatar.palette.bg}"/>${rects}</svg>`
  );
}
