import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  isThermiteError,
  MAX_THEME_CSS_BYTES,
  parsePluginManifest,
  ThemeMetaSchema,
  validateAndSanitizeThemeCss,
} from "../src/index.ts";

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
