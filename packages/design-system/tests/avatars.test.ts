import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const viteUrl = import.meta.resolve("vite");
const tsxLoader = `
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { transformWithOxc } from ${JSON.stringify(viteUrl)};
export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && url.endsWith(".tsx")) {
    const file = fileURLToPath(url);
    const src = await readFile(file, "utf8");
    const { code } = await transformWithOxc(src, file, { jsx: { runtime: "automatic" } });
    return { format: "module", shortCircuit: true, source: code };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(tsxLoader)}`, import.meta.url);

const {
  AVATAR_COLORS,
  AVATAR_FACES,
  AVATAR_HEADS,
  AVATAR_MOODS,
  AVATAR_OUTFITS,
  AVATAR_OUTLINES,
  AVATAR_SHAPES,
  AVATAR_TINTS,
  AVATAR_TONES,
  Blob,
  drawBlob,
  FLAME_AVATAR_LOOK,
  feeling,
  fits,
  glintShows,
  LookEditor,
  layout,
  normalizeAvatarLook,
  PLAIN_AVATAR_LOOK,
  surpriseAvatarLook,
} = await import("@iammrduncan/magnesium/avatars");

const ORIGINAL_FXBOT_SHAPES = [
  "circle",
  "cloud",
  "squircle",
  "star",
  "clover",
  "heart",
  "flower",
  "egg",
  "bean",
  "triangle",
  "diamond",
  "sparkle",
  "hexagon",
  "pumpkin",
  "mochi",
  "gumdrop",
  "toast",
  "arch",
  "pill",
  "drop",
  "peanut",
  "puff",
  "mushroom",
  "bear",
  "cat",
  "mouse",
  "bunny",
  "frog",
  "imp",
  "bot",
  "ghost",
  "sprout",
] as const;

const ORIGINAL_FXBOT_COLORS = [
  "blue",
  "teal",
  "green",
  "amber",
  "orange",
  "red",
  "pink",
  "purple",
  "brown",
  "gray",
  "black",
] as const;

function assertValidSvgMarkup(svg: string, context: string) {
  assert.ok(svg.includes("<defs>"), `${context}: missing <defs>`);
  assert.ok(svg.includes('class="blob-body"'), `${context}: missing .blob-body`);
  assert.ok(svg.includes('class="blob-eye blob-eye-l"'), `${context}: missing left eye`);
  assert.ok(svg.includes('class="blob-eye blob-eye-r"'), `${context}: missing right eye`);
  assert.equal(svg.includes("NaN"), false, `${context}: SVG contains NaN`);
  assert.equal(svg.includes("Infinity"), false, `${context}: SVG contains Infinity`);
  assert.equal(svg.includes("undefined"), false, `${context}: SVG contains undefined`);
  assert.equal(
    /<img\b|data:image\/(?:png|jpeg|webp)/i.test(svg),
    false,
    `${context}: raster image`,
  );
}

describe("@iammrduncan/magnesium/avatars dataset", () => {
  it("ships all 34 shapes (32 fxbot + flame & flame_sleek) with valid geometry", () => {
    assert.equal(AVATAR_SHAPES.length, 34);
    assert.equal(new Set(AVATAR_SHAPES).size, 34);
    assert.ok(AVATAR_SHAPES.includes("flame"));
    assert.ok(AVATAR_SHAPES.includes("flame_sleek"));
    for (const shape of ORIGINAL_FXBOT_SHAPES) {
      assert.ok(AVATAR_SHAPES.includes(shape), `missing original fxbot shape ${shape}`);
    }

    for (const shape of AVATAR_SHAPES) {
      const outline = AVATAR_OUTLINES[shape];
      assert.ok(outline, `missing outline data for ${shape}`);
      const [cx, cy] = outline.face;
      assert.ok(cx > 0 && cx < 100 && cy > 0 && cy < 100, `out-of-bounds face for ${shape}`);
      const nums = outline.points.trim().split(/\s+/).map(Number);
      assert.equal(nums.length % 2, 0, `odd coordinate count for ${shape}`);
      assert.ok(nums.length >= 64, `expected smooth contour points for ${shape}`);
      assert.ok(
        nums.every((n) => Number.isFinite(n)),
        `non-finite point in ${shape}`,
      );
    }
  });

  it("marks flame, flame_sleek, and frog hatless while allowing headphones", () => {
    for (const pointed of ["flame", "flame_sleek", "frog"] as const) {
      assert.equal(AVATAR_OUTLINES[pointed]?.hatless, true, `${pointed} should be hatless`);
      assert.equal(fits(pointed, "none"), true);
      assert.equal(fits(pointed, "headphones"), true);
      for (const hat of ["beanie", "cap", "beret", "headband", "swoop"] as const) {
        assert.equal(fits(pointed, hat), false, `${hat} should not fit hatless ${pointed}`);
      }
    }
    for (const head of AVATAR_HEADS) {
      assert.equal(fits("circle", head), true, `${head} should fit circle`);
    }
  });

  it("ships all 12 colors (11 fxbot + cobalt) with 8-stop hex ramps", () => {
    assert.equal(AVATAR_COLORS.length, 12);
    assert.equal(new Set(AVATAR_COLORS).size, 12);
    assert.ok(AVATAR_COLORS.includes("cobalt"));
    for (const color of ORIGINAL_FXBOT_COLORS) {
      assert.ok(AVATAR_COLORS.includes(color), `missing original fxbot color ${color}`);
    }
    for (const color of AVATAR_COLORS) {
      const ramp = AVATAR_TONES[color];
      assert.ok(ramp, `missing tone ramp for ${color}`);
      assert.equal(ramp.length, 8, `expected 8 stops for ${color}`);
      for (const hex of ramp) {
        assert.match(hex, /^#[0-9a-f]{6}$/i, `invalid hex ${hex} in ${color}`);
      }
    }
  });

  it("defaults FLAME_AVATAR_LOOK to Blue Flame Thermy and validates persisted overrides", () => {
    assert.deepEqual(FLAME_AVATAR_LOOK, {
      shape: "flame",
      color: "blue",
      mood: "bright",
      head: "none",
      face: "none",
      outfit: "none",
      tint: "own",
    });
    assert.equal(PLAIN_AVATAR_LOOK.shape, "circle");
    assert.deepEqual(normalizeAvatarLook(null), FLAME_AVATAR_LOOK);
    assert.deepEqual(
      normalizeAvatarLook({
        shape: "flame_sleek",
        color: "cobalt",
        mood: "focus",
        head: "headphones",
        face: "glasses",
        outfit: "scarf",
        tint: "black",
      }),
      {
        shape: "flame_sleek",
        color: "cobalt",
        mood: "focus",
        head: "headphones",
        face: "glasses",
        outfit: "scarf",
        tint: "black",
      },
    );
    assert.deepEqual(
      normalizeAvatarLook({
        shape: "not-a-shape",
        color: "neon-slop",
        mood: "invalid",
        head: "crown",
        face: "monocle",
        outfit: "cape",
        tint: "gold",
      }),
      FLAME_AVATAR_LOOK,
    );
    const random = surpriseAvatarLook({ color: "cobalt" });
    assert.equal(random.color, "cobalt");
    assert.ok(AVATAR_SHAPES.includes(random.shape));
    assert.ok(AVATAR_MOODS.includes(random.mood));
  });
});

describe("drawBlob pure SVG rendering", () => {
  it("renders valid pure SVG for every one of the 34 shapes", () => {
    for (const shape of AVATAR_SHAPES) {
      const id = `shape_${shape}_`;
      const svg = drawBlob({ shape, color: "blue" }, "bright", 40, id);
      assertValidSvgMarkup(svg, `shape=${shape}`);
      assert.ok(svg.includes(`id="${id}g"`), `missing namespaced gradient for ${shape}`);
      assert.ok(svg.includes(`url(#${id}g)`), `missing gradient fill for ${shape}`);
    }

    const flameFull = drawBlob({ shape: "flame", color: "blue" }, "bright", 40, "fl40");
    assert.ok(flameFull.includes('cx="88" cy="13" r="3.6"'), "full flame should include spark");

    const flameHeadphones = drawBlob(
      { shape: "flame", color: "blue", head: "headphones" },
      "bright",
      40,
      "flhp",
    );
    assert.equal(
      flameHeadphones.includes('cx="88" cy="13" r="3.6"'),
      false,
      "flame with headphones should suppress floating spark",
    );
    assert.ok(flameHeadphones.includes('rx="5.2"'), "flame with headphones must render ear cups");

    const flameBeanie = drawBlob(
      { shape: "flame", color: "blue", head: "beanie" },
      "bright",
      40,
      "flbn",
    );
    assert.equal(
      flameBeanie.includes('r="6" fill="url(#flbni)"'),
      false,
      "hatless flame must omit beanie pom",
    );
  });

  it("renders exact gradient stops for all 12 colors, cobalt inner glow, and black dark-body ink", () => {
    for (const color of AVATAR_COLORS) {
      const svg = drawBlob({ shape: "flame", color }, "bright", 40, `col_${color}_`);
      assertValidSvgMarkup(svg, `color=${color}`);
      const ramp = AVATAR_TONES[color];
      assert.ok(ramp, `missing ramp for ${color}`);
      assert.ok(svg.includes(`stop-color:${ramp[0]}`), `${color} missing stop 0`);
      assert.ok(svg.includes(`stop-color:${ramp[1]}`), `${color} missing stop 1`);
      assert.ok(svg.includes(`stop-color:${ramp[2]}`), `${color} missing stop 2`);
    }

    const cobaltFlame = drawBlob({ shape: "flame", color: "cobalt" }, "bright", 40, "cob1");
    const cobaltSleek = drawBlob({ shape: "flame_sleek", color: "cobalt" }, "bright", 40, "cob2");
    const blueFlame = drawBlob({ shape: "flame", color: "blue" }, "bright", 40, "blu1");
    assert.ok(cobaltFlame.includes('fill="#eefaff"'), "cobalt flame should render luminous core");
    assert.ok(
      cobaltSleek.includes('fill="#eefaff"'),
      "cobalt flame_sleek should render luminous core",
    );
    assert.equal(blueFlame.includes('fill="#eefaff"'), false, "soft blue flame has no cobalt glow");

    const blackAvatar = drawBlob({ shape: "circle", color: "black" }, "bright", 40, "blk1");
    assert.ok(blackAvatar.includes('fill="#fafafa"'), "black body must use light eye ink");
    assert.equal(blackAvatar.includes("blob-glint-l"), false, "black body omits white glints");
    assert.ok(blackAvatar.includes('stroke-opacity=".16"'), "black body renders subtle rim stroke");
  });

  it("renders all 8 moods plus asleep with distinct eye geometry and glint visibility", () => {
    const renderedPaths = new Map<string, string>();
    for (const mood of [...AVATAR_MOODS, "asleep"] as const) {
      const svg = drawBlob(FLAME_AVATAR_LOOK, mood, 40, `m_${mood}_`);
      assertValidSvgMarkup(svg, `mood=${mood}`);
      const eyes = [...svg.matchAll(/class="blob-eye blob-eye-[lr]" d="([^"]+)"/g)].map(
        (m) => m[1],
      );
      assert.equal(eyes.length, 2, `expected 2 eyes for ${mood}`);
      renderedPaths.set(mood, `${eyes[0]}|${eyes[1]}`);
    }

    // Distinct expressions must produce distinct eye path geometry.
    assert.notEqual(renderedPaths.get("bright"), renderedPaths.get("happy"));
    assert.notEqual(renderedPaths.get("bright"), renderedPaths.get("focus"));
    assert.notEqual(renderedPaths.get("bright"), renderedPaths.get("wow"));
    assert.notEqual(renderedPaths.get("bright"), renderedPaths.get("asleep"));
    assert.notEqual(renderedPaths.get("bright"), renderedPaths.get("wink"));

    const wink = feeling("wink", 1);
    assert.notEqual(wink.l.cb, wink.r.cb, "wink eyes must be asymmetric");
    const happy = feeling("happy", 1);
    assert.equal(happy.glint, 0);
    assert.equal(glintShows(happy.l), 0);
    const asleep = feeling("asleep", 1);
    assert.equal(asleep.glint, 0);
    assert.equal(asleep.l.lt, 0.5);
    assert.equal(asleep.l.lb, 0.5);
    const wow = feeling("wow", 1);
    assert.ok(wow.l.h > feeling("bright", 1).l.h);
    assert.ok(wow.glint > feeling("bright", 1).glint);
  });

  it("applies optical small-size redraw at <= 28 px (wider gap, bolder eyes, no tiny glints or spark)", () => {
    const regular = layout(FLAME_AVATAR_LOOK, 40);
    const at28 = layout(FLAME_AVATAR_LOOK, 28);
    const at20 = layout(FLAME_AVATAR_LOOK, 20);
    assert.deepEqual(regular, { cx: 50, cy: 64, gap: 21, k: 1, small: false });
    assert.deepEqual(at28, { cx: 50, cy: 64, gap: 23, k: 1.14, small: true });
    assert.deepEqual(at20, { cx: 50, cy: 64, gap: 23, k: 1.14, small: true });

    const frogRegular = layout({ shape: "frog", color: "green" }, 40);
    const frogSmall = layout({ shape: "frog", color: "green" }, 24);
    assert.equal(frogRegular.gap, 46);
    assert.equal(frogSmall.gap, 48);
    assert.ok(frogSmall.k > frogRegular.k);

    const glasses = layout({ shape: "flame", color: "blue", face: "glasses" }, 40);
    const shades = layout({ shape: "flame", color: "blue", face: "shades" }, 40);
    assert.deepEqual([glasses.gap, glasses.k], [25, 0.84]);
    assert.deepEqual([shades.gap, shades.k], [24, 0.62]);

    const fullSvg = drawBlob(FLAME_AVATAR_LOOK, "bright", 40, "opt40");
    const smallSvg = drawBlob(FLAME_AVATAR_LOOK, "bright", 24, "opt24");
    assert.ok(fullSvg.includes("blob-glint-l"), "40px avatar should draw left glint");
    assert.ok(fullSvg.includes("blob-glint-r"), "40px avatar should draw right glint");
    assert.ok(fullSvg.includes('cx="88" cy="13" r="3.6"'), "40px flame should draw spark");
    assert.equal(smallSvg.includes("blob-glint-l"), false, "24px avatar must drop tiny glints");
    assert.equal(smallSvg.includes("blob-glint-r"), false, "24px avatar must drop tiny glints");
    assert.equal(
      smallSvg.includes('cx="88" cy="13" r="3.6"'),
      false,
      "24px flame must drop tiny spark",
    );
  });

  it("renders all accessories across tints and falls back safely for unknown look fields", () => {
    for (const head of AVATAR_HEADS) {
      const svg = drawBlob({ shape: "circle", color: "blue", head }, "bright", 40, `h_${head}_`);
      assertValidSvgMarkup(svg, `head=${head}`);
    }
    for (const face of AVATAR_FACES) {
      const svg = drawBlob({ shape: "flame", color: "blue", face }, "bright", 40, `f_${face}_`);
      assertValidSvgMarkup(svg, `face=${face}`);
    }
    for (const outfit of AVATAR_OUTFITS) {
      const svg = drawBlob({ shape: "flame", color: "blue", outfit }, "bright", 40, `o_${outfit}_`);
      assertValidSvgMarkup(svg, `outfit=${outfit}`);
    }
    for (const tint of AVATAR_TINTS) {
      const svg = drawBlob(
        { shape: "circle", color: "blue", head: "cap", outfit: "hoodie", tint },
        "bright",
        40,
        `t_${tint}_`,
      );
      assertValidSvgMarkup(svg, `tint=${tint}`);
      if (tint === "black") {
        assert.ok(svg.includes("var(--blob-ink)"), "black tint should reference --blob-ink tokens");
      }
    }

    const fallback = drawBlob({ shape: "unknown", color: "unknown" }, "unknown", 40, "fb_");
    assertValidSvgMarkup(fallback, "unknown fallback");
    const blueStop0 = AVATAR_TONES.blue?.[0];
    assert.ok(blueStop0);
    assert.ok(fallback.includes(`stop-color:${blueStop0}`), "unknown color falls back to blue");
  });
});

describe("<Blob /> and <LookEditor /> React SSR output", () => {
  it("renders default Blue Flame <Blob /> with accessible attributes and asleep flag", () => {
    const unmarked = renderToStaticMarkup(createElement(Blob));
    assert.ok(unmarked.includes('viewBox="0 0 100 100"'));
    assert.ok(unmarked.includes('width="40"'));
    assert.ok(unmarked.includes('height="40"'));
    assert.ok(unmarked.includes('data-shape="flame"'));
    assert.ok(unmarked.includes('aria-hidden="true"'));
    assert.ok(unmarked.includes("stop-color:#c2ecfe"));
    assert.ok(unmarked.includes("stop-color:#79c8fa"));
    assert.ok(unmarked.includes("stop-color:#4ca0f1"));

    const labeled = renderToStaticMarkup(
      createElement(Blob, { size: 128, label: "Thermy", provider: "" }),
    );
    assert.ok(labeled.includes('role="img"'));
    assert.ok(labeled.includes('aria-label="Thermy"'));
    assert.ok(labeled.includes('width="128"'));
    assert.ok(labeled.includes('data-asleep="true"'));
  });

  it("renders <LookEditor /> with 6 tabs, no-scrollbar overflow-y-hidden tab list, and all 34 shapes", () => {
    const html = renderToStaticMarkup(
      createElement(LookEditor, {
        look: FLAME_AVATAR_LOOK,
        onChange: () => {},
        name: "Thermy",
      }),
    );
    for (const label of ["Shape", "Color", "Feeling", "Head", "Face", "Body"]) {
      assert.ok(html.includes(`>${label}</button>`), `missing LookEditor tab ${label}`);
    }
    assert.ok(html.includes("no-scrollbar"), "LookEditor TabsList must include no-scrollbar");
    assert.ok(
      html.includes("overflow-y-hidden"),
      "LookEditor TabsList must include overflow-y-hidden",
    );
    assert.ok(html.includes("Surprise me"));
    assert.ok(html.includes('aria-label="Flame"'));
    assert.ok(html.includes('aria-label="Sleek flame"'));
    const shapeButtons = html.match(/aria-pressed="(?:true|false)"/g) ?? [];
    assert.equal(shapeButtons.length, 34, "Shape tab should render all 34 shape choices");
  });
});
