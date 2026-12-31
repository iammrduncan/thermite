import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  isThermiteError,
  MAX_THEME_CSS_BYTES,
  parsePluginManifest,
  ThemeMetaSchema,
  validateAndSanitizeThemeCss,
} from "../src/index.ts";

const PLUGINS_DIR = fileURLToPath(new URL("../../../plugins", import.meta.url));

function extractRuleDecls(css: string, headerPrefix: string): Map<string, string> {
  const idx = css.indexOf(headerPrefix);
  assert.ok(idx >= 0, `Missing expected CSS rule starting with "${headerPrefix}"`);
  const open = css.indexOf("{", idx + headerPrefix.length - 1);
  assert.ok(open >= 0, `Missing opening brace for "${headerPrefix}"`);
  let depth = 1;
  let i = open + 1;
  while (i < css.length && depth > 0) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") depth -= 1;
    i += 1;
  }
  assert.equal(depth, 0, `Unclosed CSS rule for "${headerPrefix}"`);
  let body = css.slice(open + 1, i - 1);
  if (headerPrefix.startsWith("@media")) {
    const innerOpen = body.indexOf("{");
    const innerClose = body.lastIndexOf("}");
    assert.ok(
      innerOpen >= 0 && innerClose > innerOpen,
      "Expected inner :root rule in @media block",
    );
    body = body.slice(innerOpen + 1, innerClose);
  }
  const map = new Map<string, string>();
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("--")) continue;
    const colon = trimmed.indexOf(":");
    assert.ok(colon > 0, `Expected declaration in "${trimmed}"`);
    const prop = trimmed.slice(0, colon).trim();
    const val = trimmed
      .slice(colon + 1)
      .replace(/;$/, "")
      .trim();
    map.set(prop, val);
  }
  return map;
}

function assertValidationError(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    if (!isThermiteError(err)) {
      assert.fail(`Expected ThermiteError, got: ${String(err)}`);
    }
    assert.equal(err.code, "VALIDATION_ERROR");
    if (pattern) {
      assert.match(err.message, pattern);
    }
    return true;
  });
}

test("ThemeMetaSchema and manifest refinement enforce css presence and strict fields", () => {
  const valid = parsePluginManifest({
    name: "theme-dracula",
    version: "1.0.0",
    description: "Official Dracula palette for Thermite.",
    license: "MIT",
    extensions: {
      "com.usethermite": {
        minThermite: "1.0.0-alpha.0",
        css: "./theme.css",
        theme: {
          label: "Dracula",
          modes: ["dark"],
          swatches: { bg: "#282a36", fg: "#f8f8f2", accent: "#bd93f9", card: "#44475a" },
          author: "Dracula Theme",
        },
      },
    },
  });

  assert.equal(valid.extensions["com.usethermite"].css, "./theme.css");
  assert.equal(valid.extensions["com.usethermite"].theme?.label, "Dracula");
  assert.deepEqual(valid.extensions["com.usethermite"].theme?.modes, ["dark"]);

  // theme without css MUST fail
  assertValidationError(() =>
    parsePluginManifest({
      name: "theme-broken",
      version: "1.0.0",
      description: "Missing css entry.",
      extensions: {
        "com.usethermite": {
          minThermite: "1.0.0",
          theme: { label: "Broken" },
        },
      },
    }),
  );

  // Invalid swatches, label length, author length, and modes
  assert.equal(ThemeMetaSchema.safeParse({ label: "" }).success, false);
  assert.equal(ThemeMetaSchema.safeParse({ label: "a".repeat(65) }).success, false);
  assert.equal(ThemeMetaSchema.safeParse({ label: "Ok", author: "a".repeat(81) }).success, false);
  assert.equal(ThemeMetaSchema.safeParse({ label: "Ok", modes: [] }).success, false);
  assert.equal(ThemeMetaSchema.safeParse({ label: "Ok", modes: ["dark", "dark"] }).success, false);
  assert.equal(
    ThemeMetaSchema.safeParse({
      label: "Ok",
      swatches: { bg: "rgb(0,0,0)", fg: "#fff", accent: "#f00" },
    }).success,
    false,
  );
  assert.equal(
    ThemeMetaSchema.safeParse({
      label: "Ok",
      swatches: { bg: "#12345", fg: "#fff", accent: "#f00" },
    }).success,
    false,
  );
  assert.equal(
    ThemeMetaSchema.safeParse({
      label: "Ok",
      modes: ["light", "dark"],
      swatches: { bg: "#fff", fg: "#0a0a0a", accent: "#b83c0a" },
    }).success,
    true,
  );

  // gpuEffect accepts boolean or undefined and rejects non-booleans
  assert.equal(ThemeMetaSchema.safeParse({ label: "Ok", gpuEffect: true }).success, true);
  assert.equal(ThemeMetaSchema.safeParse({ label: "Ok", gpuEffect: false }).success, true);
  assert.equal(ThemeMetaSchema.safeParse({ label: "Ok", gpuEffect: "yes" }).success, false);
  assert.equal(ThemeMetaSchema.safeParse({ label: "Ok", gpuEffect: 1 }).success, false);
  assert.equal(ThemeMetaSchema.safeParse({ label: "Ok", gpuEffect: null }).success, false);

  // database: false parses cleanly alongside control + gpuEffect theme metadata
  const noDbTheme = parsePluginManifest({
    name: "theme-canvas",
    version: "1.0.0",
    description: "Optional canvas theme with no database schema.",
    extensions: {
      "com.usethermite": {
        minThermite: "1.0.0",
        control: "./index.js",
        css: "./theme.css",
        database: false,
        theme: {
          label: "Canvas",
          modes: ["dark"],
          gpuEffect: true,
        },
      },
    },
  });
  assert.equal(noDbTheme.extensions["com.usethermite"].database, false);
  assert.equal(noDbTheme.extensions["com.usethermite"].theme?.gpuEffect, true);

  // database: false combined with migrations MUST fail validation
  assert.throws(
    () =>
      parsePluginManifest({
        name: "bad-no-db",
        version: "1.0.0",
        description: "Contradictory database: false + migrations.",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            control: "./index.js",
            database: false,
            migrations: "./migrations",
          },
        },
      }),
    (err: unknown) => {
      assert.equal(isThermiteError(err), true);
      if (!isThermiteError(err)) return false;
      assert.equal(err.code, "VALIDATION_ERROR");
      const issues = Array.isArray(err.details) ? (err.details as Array<{ message?: string }>) : [];
      assert.ok(
        issues.some((i) =>
          i.message?.includes("database: false cannot be combined with migrations"),
        ),
        `Expected migrations contradiction message, got ${JSON.stringify(err.details)}`,
      );
      return true;
    },
  );
});

test("validateAndSanitizeThemeCss accepts valid token CSS, @media, [data-theme], and .lucide", () => {
  const raw = `
    /* Dracula license comment with link: https://draculatheme.com */
    :root,
    html {
      color-scheme: light dark;
      --background: oklch(1 0 0);
      --foreground: #111111;
      --sans-font: "Geist Variable", ui-sans-serif, system-ui, sans-serif;
      --border: oklch(1 0 0 / 14%);
      --elev-md: 0 8px 24px rgb(0 0 0 / 0.32);
      --r-sm: calc(var(--radius) * 0.6);
    }

    :root.light,
    html.light {
      color-scheme: light;
      --surface-header: oklch(0.96 0 0);
    }

    :root.dark,
    html.dark {
      color-scheme: dark;
      --surface-header: oklch(0.245 0 0);
    }

    :root[data-theme="theme-slate"] {
      --primary: #4f46e5;
    }

    :root[data-theme='theme-slate'].dark {
      --primary: #818cf8;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --background: #0f172a;
      }
    }

    @media (prefers-color-scheme: light) {
      :root[data-theme="theme-slate"].light {
        --background: #f8fafc;
      }
    }

    .lucide {
      stroke-width: 1.5;
    }
  `;

  const result = validateAndSanitizeThemeCss(raw, "theme-slate");
  assert.match(result.hash, /^[0-9a-f]{12}$/);
  assert.equal(
    result.hash,
    createHash("sha256").update(result.css, "utf8").digest("hex").slice(0, 12),
  );
  assert.equal(result.css.includes("https://draculatheme.com"), false);
  assert.equal(result.css.includes(":root, html {"), true);
  assert.equal(result.css.includes(':root[data-theme="theme-slate"].dark {'), true);
  assert.equal(result.css.includes("@media (prefers-color-scheme: dark) {"), true);
  assert.equal(result.css.includes(".lucide {\n  stroke-width: 1.5;\n}"), true);

  // Deterministic hash across whitespace/comment differences
  const compact = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\n\s+/g, " ");
  const result2 = validateAndSanitizeThemeCss(compact, "theme-slate");
  assert.equal(result2.css, result.css);
  assert.equal(result2.hash, result.hash);

  // Hash changes when a token value changes
  const changed = validateAndSanitizeThemeCss(
    raw.replace("--primary: #4f46e5;", "--primary: #6366f1;"),
    "theme-slate",
  );
  assert.notEqual(changed.hash, result.hash);
});

test("validateAndSanitizeThemeCss accepts var() in .lucide stroke-width and exact 64 KiB boundary", () => {
  const lucideVar = validateAndSanitizeThemeCss(
    ".lucide { stroke-width: var(--icon-stroke); }",
    "my-theme",
  );
  assert.equal(lucideVar.css, ".lucide {\n  stroke-width: var(--icon-stroke);\n}\n");

  // Exact 64 KiB payload succeeds; 64 KiB + 1 byte fails
  const prefix = ":root { --x: #fff; }\n";
  const exact = prefix + " ".repeat(MAX_THEME_CSS_BYTES - prefix.length);
  assert.equal(Buffer.byteLength(exact, "utf8"), MAX_THEME_CSS_BYTES);
  const ok = validateAndSanitizeThemeCss(exact, "my-theme");
  assert.equal(ok.css, ":root {\n  --x: #fff;\n}\n");

  const over = `${exact} `;
  assertValidationError(() => validateAndSanitizeThemeCss(over, "my-theme"), /65536 byte limit/);
});

test("validateAndSanitizeThemeCss rejects URLs, escapes, comment-splitting, and dangerous values", () => {
  const vectors = [
    ":root { --bg: url(https://evil.example/a.png); }",
    ':root { --bg: url("foo.png"); }',
    ":root { --bg: \\75\\72\\6c(https://evil.example/a.png); }",
    ":root { --bg: \\75 \\72 \\6c (foo.png); }",
    ":root { --bg: \\000075\\000072\\00006c(foo.png); }",
    ":root { --bg: \\u\\r\\l(foo.png); }",
    ":root { --bg: u/**/rl(foo.png); }",
    ":root { --bg: u/* hide */rl(https://evil.example/a.png); }",
    ':root { --bg: image-set("a.png" 1x); }',
    ':root { --bg: src("a.png"); }',
    ":root { --bg: cross-fade(red, blue); }",
    ":root { --bg: element(#secret); }",
    ":root { --bg: expression(alert(1)); }",
    ":root { --bg: javascript:alert(1); }",
    ":root { --bg: vbscript:msgbox(1); }",
    ":root { --bg: data:text/css,body{display:none}; }",
    ":root { --bg: http://evil.example/x; }",
    ":root { --bg: https://evil.example/x; }",
    ":root { --bg: //evil.example/x; }",
    ":root { --bg: behavior:foo; }",
    ":root { --bg: -moz-binding; }",
    ":root { --bg: </style><script>alert(1)</script>; }",
    "/* </style><script>alert(1)</script> */ :root { --bg: #000; }",
    ":root { --bg: <!-- html comment; }",
    ":root { --bg: \\0; }",
    ":root { --bg: #fff\0; }",
    ":root { --bg: #fff\x07; }",
    '@import "https://evil.example/x.css";',
    '@im/**/port "x.css";',
    ":root { --bg: @import; }",
  ];

  for (const css of vectors) {
    assertValidationError(() => validateAndSanitizeThemeCss(css, "my-theme"));
  }
});

test("validateAndSanitizeThemeCss rejects disallowed selectors, properties, at-rules, and malformed CSS", () => {
  const vectors = [
    'input[value^="thm_"] { --leak: 1; }',
    ".btn { --primary: #000; }",
    "body { --primary: #000; }",
    ":root .dark { --primary: #000; }",
    ':root[data-theme="other-theme"] { --primary: #000; }',
    ":root, .lucide { --primary: #000; }",
    ":root { position: fixed; }",
    ":root { background: red; }",
    ":root { stroke-width: 2; }",
    ":root { color-scheme: invalid; }",
    ".lucide { color: red; }",
    ".lucide { --primary: #000; }",
    ".lucide { stroke-width: calc(1 + 1); }",
    "@font-face { font-family: Evil; }",
    "@keyframes spin { from { --a: 0; } to { --a: 1; } }",
    "@media screen { :root { --a: 1; } }",
    "@media (prefers-color-scheme: dark) { @media (prefers-color-scheme: light) { :root { --a: 1; } } }",
    "/* unclosed comment :root { --a: 1; }",
    ':root { --a: "unclosed string; }',
    ":root { --a: #fff;",
    ":root { --a: #fff; } }",
  ];

  for (const css of vectors) {
    assertValidationError(() => validateAndSanitizeThemeCss(css, "my-theme"));
  }

  // Invalid plugin slug rejected
  assertValidationError(() => validateAndSanitizeThemeCss(":root { --a: 1; }", "Bad_Slug"));
});

test("validateAndSanitizeThemeCss accepts Cozy/Glass gradient tokens and still rejects url() inside gradients", () => {
  const safe = `
    :root,
    :root.light {
      --cozy-canvas-bg: radial-gradient(64rem 36rem at 14% -10%, oklch(0.945 0.024 242 / 0.62), transparent 62%), oklch(0.962 0.006 248);
      --glass-canvas-bg: radial-gradient(38rem 30rem at 8% 14%, oklch(0.84 0.098 240 / 0.76), transparent 64%), linear-gradient(135deg, oklch(0.905 0.048 242) 0%, oklch(0.95 0.024 244) 100%);
      --glass-blur: 0px;
      --scrollbar-thumb: rgb(12 52 108 / 0.18);
    }
  `;
  const res = validateAndSanitizeThemeCss(safe, "theme-cobalt");
  assert.ok(res.css.includes("--cozy-canvas-bg: radial-gradient("));
  assert.ok(res.css.includes("--glass-canvas-bg: radial-gradient("));
  assert.ok(res.css.includes("--glass-blur: 0px;"));
  assert.ok(res.css.includes("--scrollbar-thumb: rgb(12 52 108 / 0.18);"));

  // Disallowed url() embedded inside a layered gradient MUST still be rejected
  assertValidationError(() =>
    validateAndSanitizeThemeCss(
      `:root { --glass-canvas-bg: radial-gradient(circle, red, transparent), url(https://evil.example/bg.png); }`,
      "theme-cobalt",
    ),
  );
});

test("all 4 bundled theme plugins pass strict token validation with Light/Dark parity and Cozy/Glass/scrollbar harmony", async () => {
  const bundled = [
    { slug: "theme-cobalt", label: "Cobalt" },
    { slug: "theme-dracula", label: "Dracula" },
    { slug: "theme-slate", label: "Slate" },
    { slug: "theme-high-contrast", label: "High Contrast" },
  ] as const;

  const requiredHarmonyTokens = [
    "--cozy-canvas-bg",
    "--cozy-card",
    "--cozy-sidebar",
    "--cozy-surface-header",
    "--glass-canvas-bg",
    "--scrollbar-thumb",
    "--scrollbar-thumb-hover",
    "--scrollbar-thumb-active",
  ] as const;

  for (const { slug, label } of bundled) {
    const manifestRaw = JSON.parse(await readFile(join(PLUGINS_DIR, slug, "plugin.json"), "utf8"));
    const manifest = parsePluginManifest(manifestRaw);
    assert.equal(manifest.name, slug);
    assert.equal(manifest.extensions["com.usethermite"].css, "./theme.css");
    assert.equal(manifest.extensions["com.usethermite"].control, undefined);
    assert.equal(manifest.extensions["com.usethermite"].theme?.label, label);
    assert.deepEqual([...(manifest.extensions["com.usethermite"].theme?.modes ?? [])].sort(), [
      "dark",
      "light",
    ]);

    const rawCss = await readFile(join(PLUGINS_DIR, slug, "theme.css"), "utf8");
    const sanitized = validateAndSanitizeThemeCss(rawCss, slug);
    assert.match(sanitized.hash, /^[0-9a-f]{12}$/);

    const lightDecls = extractRuleDecls(sanitized.css, ":root, :root.light {");
    const mediaDarkDecls = extractRuleDecls(sanitized.css, "@media (prefers-color-scheme: dark) {");
    const classDarkDecls = extractRuleDecls(sanitized.css, ":root.dark {");

    const lightKeys = [...lightDecls.keys()].sort();
    const mediaDarkKeys = [...mediaDarkDecls.keys()].sort();
    const classDarkKeys = [...classDarkDecls.keys()].sort();

    assert.deepEqual(
      mediaDarkKeys,
      lightKeys,
      `${slug}: @media (prefers-color-scheme: dark) token set must match Light token set`,
    );
    assert.deepEqual(
      classDarkKeys,
      lightKeys,
      `${slug}: :root.dark token set must match Light token set`,
    );
    for (const key of mediaDarkKeys) {
      assert.equal(
        classDarkDecls.get(key),
        mediaDarkDecls.get(key),
        `${slug}: :root.dark value for ${key} must match @media (prefers-color-scheme: dark)`,
      );
    }

    for (const token of requiredHarmonyTokens) {
      assert.ok(lightDecls.has(token), `${slug}: missing Light token ${token}`);
      assert.ok(mediaDarkDecls.has(token), `${slug}: missing @media dark token ${token}`);
      assert.ok(classDarkDecls.has(token), `${slug}: missing :root.dark token ${token}`);
    }

    if (slug === "theme-cobalt") {
      assert.equal(lightDecls.get("--primary"), "#0c5db9");
      assert.equal(lightDecls.get("--primary-foreground"), "#ffffff");
      assert.equal(lightDecls.get("--sidebar-primary"), "#0c5db9");
      assert.equal(lightDecls.get("--brand-accent"), "#0c5db9");
      assert.equal(lightDecls.get("--ring"), "#0c5db9");
      assert.equal(lightDecls.get("--sidebar-ring"), "#0c5db9");
      assert.equal(lightDecls.get("--brand-accent-tint"), "#e8f3ff");
      assert.equal(lightDecls.get("--brand-mark"), "#2589f5");
      assert.equal(lightDecls.get("--working"), "#4f46e5");
      assert.equal(lightDecls.get("--working-tint"), "#eef0ff");

      assert.equal(classDarkDecls.get("--primary"), "#38b2f6");
      assert.equal(classDarkDecls.get("--primary-foreground"), "#08101c");
      assert.equal(classDarkDecls.get("--sidebar-primary"), "#38b2f6");
      assert.equal(classDarkDecls.get("--brand-accent"), "#5cb8ff");
      assert.equal(classDarkDecls.get("--ring"), "#5cb8ff");
      assert.equal(classDarkDecls.get("--sidebar-ring"), "#5cb8ff");
      assert.equal(classDarkDecls.get("--brand-accent-tint"), "#112744");
      assert.equal(classDarkDecls.get("--brand-mark"), "#38bdf8");
      assert.equal(classDarkDecls.get("--working"), "#818cf8");
      assert.equal(classDarkDecls.get("--working-tint"), "#1c1e42");
    }

    if (slug === "theme-high-contrast") {
      for (const [modeName, decls] of [
        ["light", lightDecls],
        ["@media dark", mediaDarkDecls],
        [":root.dark", classDarkDecls],
      ] as const) {
        assert.equal(decls.get("--glass-blur"), "0px", `theme-high-contrast (${modeName})`);
        assert.equal(decls.get("--glass-saturate"), "100%", `theme-high-contrast (${modeName})`);
        assert.equal(decls.get("--glass-sheen"), "none", `theme-high-contrast (${modeName})`);
        assert.equal(
          decls.get("--glass-canvas-bg"),
          "var(--background)",
          `theme-high-contrast (${modeName})`,
        );
        assert.equal(
          decls.get("--glass-edge"),
          "var(--border)",
          `theme-high-contrast (${modeName})`,
        );
        assert.ok(
          decls.get("--glass-background")?.startsWith("#"),
          `theme-high-contrast (${modeName}) must set concrete opaque --glass-background`,
        );
        assert.ok(
          decls.get("--glass-border")?.startsWith("#"),
          `theme-high-contrast (${modeName}) must set concrete opaque --glass-border`,
        );
      }
    }
  }
});
