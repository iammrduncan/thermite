import { initSearch } from "./search.js";
import {
  climbPoints,
  icon,
  meter,
  sparkCost,
  sparkDecision,
  sparkRuns,
  sparkScore,
  walkthroughs,
} from "./shared.mjs";

const find = (s) => document.querySelector(s);
const mobileNav = find("#hamburger");
const page = find("main");
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const setMenu = (open) => {
  mobileNav.setAttribute("aria-expanded", open);
  find("#links").classList.toggle("expanded", open);
};
function pressChoice(key, i, area) {
  for (const b of area.querySelectorAll(`[data-${key}]`))
    b.setAttribute("aria-pressed", Number(b.dataset[key]) === i);
}
function showVerdict(detail) {
  find("#example").classList.toggle("detail", detail);
  find("#overview").setAttribute("aria-pressed", !detail);
  find("#verdict").setAttribute("aria-pressed", detail);
  find(".readout").hidden = !detail;
  find(".note").hidden = detail;
}

// Project a set of smooth peaks into rows, then layer an animated hill-climb ascent over the same surface.
function landscape() {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const svgEl = (tag, attrs = {}) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  };
  const peak = (x, z, x0, z0, width, depth) =>
    Math.exp(-(((x - x0) / width) ** 2 + ((z - z0) / depth) ** 2));
  const heightAt = (x, z) =>
    192 * peak(x, z, 394, 0.36, 88, 0.24) +
    92 * peak(x, z, 208, 0.54, 78, 0.21) +
    64 * peak(x, z, 512, 0.78, 74, 0.21) +
    48 * peak(x, z, 550, 0.19, 70, 0.2) +
    16 * Math.sin(x / 54 + z * 7);
  const project = (x, z) => [x, 158 + z * 190 + x * 0.015 - heightAt(x, z)];

  const group = find("#terrain");
  for (let row = 0; row <= 78; row++) {
    const z = row / 78;
    const points = [];
    for (let x = -70; x <= 710; x += 3) {
      const [, y] = project(x, z);
      points.push(`${x},${y.toFixed(1)}`);
    }
    group.append(
      svgEl("path", {
        d: `M${points.join(" ")} V500 H-70Z`,
        fill: "var(--paper)",
        stroke: "currentColor",
        "stroke-width": "1.1",
        "stroke-opacity": Math.min(1, row / 18, (79 - row) / 18),
      }),
    );
  }

  const climb = find("#climb");
  if (!climb) return;

  const samplePolyline = (from, to, steps = 22) => {
    const pts = [];
    const lens = [0];
    let total = 0;
    for (let i = 0; i <= steps; i++) {
      const f = i / steps;
      const pt = project(from[0] + (to[0] - from[0]) * f, from[1] + (to[1] - from[1]) * f);
      if (i > 0) {
        total += Math.hypot(pt[0] - pts[i - 1][0], pt[1] - pts[i - 1][1]);
        lens.push(total);
      }
      pts.push(pt);
    }
    return { pts, lens, total };
  };

  const slicePolyline = (poly, progress) => {
    if (progress <= 0) return { d: "", tip: poly.pts[0] };
    if (progress >= 1) {
      return {
        d: `M${poly.pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" L")}`,
        tip: poly.pts.at(-1),
      };
    }
    const target = poly.total * progress;
    const out = [poly.pts[0]];
    let tip = poly.pts[0];
    for (let i = 1; i < poly.pts.length; i++) {
      if (poly.lens[i] < target) {
        out.push(poly.pts[i]);
      } else {
        const span = poly.lens[i] - poly.lens[i - 1] || 1;
        const frac = (target - poly.lens[i - 1]) / span;
        const a = poly.pts[i - 1];
        const b = poly.pts[i];
        tip = [a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac];
        out.push(tip);
        break;
      }
    }
    return {
      d: `M${out.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" L")}`,
      tip,
    };
  };

  const ease = (u) =>
    u <= 0 ? 0 : u >= 1 ? 1 : u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2;

  // Two visible surface-hugging hill-climb lanes converging on the global summit (388, 0.34).
  const laneSpecs = [
    {
      secondary: false,
      haloWidth: 4.6,
      strokeWidth: 2.3,
      dotRadius: 3.1,
      headRadius: 4.3,
      steps: [
        { from: [102, 0.8], to: [144, 0.7], start: 0.3, dur: 0.65 },
        { from: [144, 0.7], to: [180, 0.61], start: 1.15, dur: 0.68 },
        { from: [180, 0.61], to: [212, 0.54], start: 1.98, dur: 0.65 },
        { from: [212, 0.54], to: [272, 0.55], start: 3.1, dur: 0.6, bridge: true },
        { from: [272, 0.55], to: [316, 0.5], start: 3.7, dur: 0.55, bridge: true },
        { from: [316, 0.5], to: [346, 0.44], start: 4.32, dur: 0.62 },
        { from: [346, 0.44], to: [368, 0.39], start: 5.08, dur: 0.58 },
        { from: [368, 0.39], to: [388, 0.34], start: 5.76, dur: 0.54 },
      ],
      probes: [
        { from: [144, 0.7], to: [116, 0.62], start: 0.96, dur: 0.36 },
        { from: [212, 0.54], to: [236, 0.66], start: 2.68, dur: 0.38 },
        { from: [346, 0.44], to: [312, 0.38], start: 4.96, dur: 0.34 },
        { from: [368, 0.39], to: [340, 0.33], start: 5.66, dur: 0.34 },
      ],
    },
    {
      secondary: true,
      haloWidth: 3.8,
      strokeWidth: 1.75,
      dotRadius: 2.5,
      headRadius: 3.5,
      steps: [
        { from: [568, 0.88], to: [534, 0.81], start: 0.8, dur: 0.7 },
        { from: [534, 0.81], to: [502, 0.75], start: 1.65, dur: 0.68 },
        { from: [502, 0.75], to: [468, 0.62], start: 2.88, dur: 0.62, bridge: true },
        { from: [468, 0.62], to: [440, 0.5], start: 3.58, dur: 0.68 },
        { from: [440, 0.5], to: [414, 0.41], start: 4.44, dur: 0.72 },
        { from: [414, 0.41], to: [388, 0.34], start: 5.3, dur: 0.64 },
      ],
      probes: [
        { from: [502, 0.75], to: [540, 0.68], start: 2.4, dur: 0.38 },
        { from: [440, 0.5], to: [478, 0.46], start: 4.28, dur: 0.34 },
      ],
    },
  ];

  const probeLayer = svgEl("g");
  const trailLayer = svgEl("g");
  const nodeLayer = svgEl("g");
  const headLayer = svgEl("g");
  climb.append(probeLayer, trailLayer, nodeLayer, headLayer);

  const lanes = laneSpecs.map((spec) => {
    const trailGroup = svgEl("g", spec.secondary ? { class: "climbSecondary" } : {});
    const nodeGroup = svgEl("g", spec.secondary ? { class: "climbSecondary" } : {});
    trailLayer.append(trailGroup);
    nodeLayer.append(nodeGroup);

    const originPt = project(spec.steps[0].from[0], spec.steps[0].from[1]);
    const originDot = svgEl("circle", {
      class: "climbStep",
      cx: originPt[0].toFixed(1),
      cy: originPt[1].toFixed(1),
      r: spec.dotRadius,
      opacity: "0",
    });
    nodeGroup.append(originDot);

    const segs = spec.steps.map((s) => {
      const poly = samplePolyline(s.from, s.to, 22);
      const halo = svgEl("path", {
        class: "climbHalo",
        "stroke-width": spec.haloWidth,
        d: "",
      });
      const stroke = svgEl("path", {
        class: s.bridge ? "climbPath climbBridge" : "climbPath",
        "stroke-width": spec.strokeWidth,
        d: "",
      });
      const end = poly.pts.at(-1);
      const dot = s.bridge
        ? null
        : svgEl("circle", {
            class: "climbStep",
            cx: end[0].toFixed(1),
            cy: end[1].toFixed(1),
            r: spec.dotRadius,
            opacity: "0",
          });
      trailGroup.append(halo, stroke);
      if (dot) nodeGroup.append(dot);
      return { ...s, poly, halo, stroke, dot };
    });

    const probes = spec.probes.map((p) => {
      const poly = samplePolyline(p.from, p.to, 12);
      const halo = svgEl("path", { class: "climbProbeHalo", d: "" });
      const line = svgEl("path", { class: "climbProbe", d: "" });
      const end = poly.pts.at(-1);
      const dot = svgEl("circle", {
        class: "climbProbeDot",
        cx: end[0].toFixed(1),
        cy: end[1].toFixed(1),
        r: "2.1",
        opacity: "0",
      });
      probeLayer.append(halo, line, dot);
      return { ...p, poly, halo, line, dot };
    });

    const head = svgEl("circle", {
      class: "climbHead",
      cx: originPt[0].toFixed(1),
      cy: originPt[1].toFixed(1),
      r: spec.headRadius,
      opacity: "0",
    });
    headLayer.append(head);

    return {
      ...spec,
      startAt: spec.steps[0].start - 0.2,
      endAt: spec.steps.at(-1).start + spec.steps.at(-1).dur,
      originPt,
      originDot,
      segs,
      probes,
      head,
    };
  });

  const [summitX, summitY] = project(388, 0.34);
  const summitGlow = svgEl("circle", {
    class: "climbSummitGlow",
    cx: summitX.toFixed(1),
    cy: summitY.toFixed(1),
    r: "10.5",
    opacity: "0",
  });
  const summitRing = svgEl("circle", {
    class: "climbSummitRing",
    cx: summitX.toFixed(1),
    cy: summitY.toFixed(1),
    r: "4.5",
    opacity: "0",
  });
  const summitCore = svgEl("circle", {
    class: "climbHead",
    cx: summitX.toFixed(1),
    cy: summitY.toFixed(1),
    r: "4.4",
    opacity: "0",
  });
  headLayer.append(summitGlow, summitRing, summitCore);

  const SUMMIT_AT = 6.3;
  const HOLD_UNTIL = 9.7;
  const CYCLE = 10.4;

  const renderAt = (t) => {
    const fadeOut = t > HOLD_UNTIL ? Math.max(0, 1 - (t - HOLD_UNTIL) / (CYCLE - HOLD_UNTIL)) : 1;
    climb.style.opacity = fadeOut.toFixed(3);

    for (const lane of lanes) {
      const originVis = t >= lane.startAt ? Math.min(1, (t - lane.startAt) / 0.22) : 0;
      lane.originDot.setAttribute("opacity", originVis.toFixed(2));

      let headPos = lane.originPt;
      let headVisible = originVis > 0;
      for (const s of lane.segs) {
        const raw = (t - s.start) / s.dur;
        const p = ease(raw);
        if (p <= 0) {
          s.halo.setAttribute("d", "");
          s.stroke.setAttribute("d", "");
          s.dot?.setAttribute("opacity", "0");
        } else {
          const { d, tip } = slicePolyline(s.poly, p);
          s.halo.setAttribute("d", d);
          s.stroke.setAttribute("d", d);
          headPos = tip;
          if (s.dot) {
            const dotOp = raw >= 0.94 ? Math.min(1, (t - (s.start + s.dur * 0.94)) / 0.16) : 0;
            s.dot.setAttribute("opacity", dotOp.toFixed(2));
          }
        }
      }

      for (const pr of lane.probes) {
        const raw = (t - pr.start) / pr.dur;
        const p = ease(raw);
        if (p <= 0) {
          pr.halo.setAttribute("d", "");
          pr.line.setAttribute("d", "");
          pr.dot.setAttribute("opacity", "0");
        } else {
          const { d } = slicePolyline(pr.poly, p);
          pr.halo.setAttribute("d", d);
          pr.line.setAttribute("d", d);
          pr.dot.setAttribute("opacity", raw >= 0.95 ? "0.75" : "0");
        }
      }

      if (t >= lane.endAt && t >= SUMMIT_AT) headVisible = false;
      lane.head.setAttribute("cx", headPos[0].toFixed(1));
      lane.head.setAttribute("cy", headPos[1].toFixed(1));
      lane.head.setAttribute("opacity", headVisible ? (lane.secondary ? "0.68" : "1") : "0");
    }

    if (t >= SUMMIT_AT) {
      const dt = t - SUMMIT_AT;
      const arrive = Math.min(1, dt / 0.25);
      summitCore.setAttribute("opacity", arrive.toFixed(2));
      summitGlow.setAttribute("opacity", (0.16 * arrive).toFixed(3));
      const wave = Math.min(1, dt / 0.9);
      summitRing.setAttribute("r", (4.5 + 8.5 * ease(wave)).toFixed(1));
      summitRing.setAttribute("opacity", (0.85 * (1 - wave)).toFixed(2));
    } else {
      summitCore.setAttribute("opacity", "0");
      summitGlow.setAttribute("opacity", "0");
      summitRing.setAttribute("opacity", "0");
    }
  };

  let raf = 0;
  let elapsed = 0;
  let lastTs = 0;
  let inView = true;

  const stop = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    lastTs = 0;
  };

  const tick = (ts) => {
    if (!lastTs) lastTs = ts;
    elapsed = (elapsed + Math.min(0.1, (ts - lastTs) / 1000)) % CYCLE;
    lastTs = ts;
    renderAt(elapsed);
    raf = requestAnimationFrame(tick);
  };

  const syncPlayback = () => {
    if (reduceMotion.matches) {
      stop();
      renderAt(SUMMIT_AT + 1.1);
      return;
    }
    if (inView && !document.hidden) {
      if (!raf) raf = requestAnimationFrame(tick);
    } else {
      stop();
    }
  };

  const svg = find("#landscape");
  if (svg && "IntersectionObserver" in window) {
    const observer = new IntersectionObserver(([entry]) => {
      inView = Boolean(entry?.isIntersecting);
      syncPlayback();
    });
    observer.observe(svg);
  }
  document.addEventListener("visibilitychange", syncPlayback);
  reduceMotion.addEventListener("change", syncPlayback);
  syncPlayback();
}
function startTour(part) {
  const video = find("#appTour video"),
    play = find("#tourPlay"),
    seek = find("#tourTime"),
    expand = find("#tourExpand");
  const phone = matchMedia("(max-width: 640px)");
  const clean = new AbortController();
  const listen = (el, event, fn) => el.addEventListener(event, fn, { signal: clean.signal });
  let chosen = 0;
  const time = (t) => `0:${String(Math.floor(t || 0)).padStart(2, "0")}`;
  function refresh() {
    const label = video.ended ? "Replay" : video.paused ? "Play" : "Pause";
    if (play.textContent !== label)
      play.innerHTML =
        icon(
          video.ended
            ? "M3 10a9 9 0 1 1 1 7M3 4v6h6"
            : video.paused
              ? "M6 4l13 8-13 8z"
              : "M7 4v16M17 4v16",
          16,
        ) + label;
    seek.value = video.duration ? Math.round((video.currentTime / video.duration) * 1000) : 0;
    seek.setAttribute("aria-valuetext", `${time(video.currentTime)} of ${time(video.duration)}`);
    find("#tourDuration").textContent = `${time(video.currentTime)} / ${time(video.duration)}`;
  }
  function show(i, autoplay) {
    chosen = i;
    find(".playback").hidden = false;
    const [key, label, description, where] = walkthroughs[i];
    const variant = (phone.matches ? "phone-" : "wide-") + key;
    pressChoice("scene", i, page);
    page.querySelectorAll(".tourChoices p").forEach((el, j) => {
      el.hidden = j !== i;
    });
    video.setAttribute("aria-label", `${label} in Thermite`);
    video.poster = `/media/${variant}-poster.png`;
    video.src = `/media/${variant}-clip.webm`;
    video.muted = true;
    find("#tourCaption").innerHTML =
      `<strong>${where}</strong> · Thermite v1<span>${description}</span>`;
    refresh();
    if (autoplay && !reduceMotion.matches) video.play().catch(() => {});
  }
  function toggle() {
    if (!video.paused) {
      video.pause();
      return;
    }
    if (video.ended || video.duration - video.currentTime < 0.1) video.currentTime = 0;
    video.play().catch(() => {});
  }
  for (const e of ["loadedmetadata", "pause", "play", "timeupdate", "ended", "seeked"])
    listen(video, e, refresh);
  listen(seek, "input", () => {
    if (video.duration) video.currentTime = (video.duration * seek.value) / 1000;
  });
  listen(play, "click", toggle);
  listen(video, "click", toggle);
  listen(expand, "click", () => {
    if (video.requestFullscreen) video.requestFullscreen().catch(() => {});
    else video.webkitEnterFullscreen?.();
  });
  if (!video.requestFullscreen && !video.webkitEnterFullscreen) expand.hidden = true;
  listen(video, "fullscreenchange", () => (video.controls = document.fullscreenElement === video));
  listen(video, "error", () => {
    if (!video.hasAttribute("src")) return;
    find(".playback").hidden = true;
    video.removeAttribute("src");
    video.load();
  });
  for (const b of page.querySelectorAll("[data-scene]"))
    listen(b, "click", () => show(Number(b.dataset.scene), true));
  listen(phone, "change", () => show(chosen, !video.paused));
  listen(reduceMotion, "change", () => video.pause());
  listen(document, "visibilitychange", () => {
    if (document.hidden) video.pause();
  });
  for (const button of page.querySelectorAll("[data-prompt]"))
    listen(button, "click", () => {
      const detail = page.querySelectorAll(".skillList details")[Number(button.dataset.prompt)];
      detail.open = true;
      detail.querySelector("summary").focus({ preventScroll: true });
      detail.scrollIntoView({ block: "nearest" });
    });
  const view = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) video.pause();
  });
  view.observe(video);
  show(
    Math.max(
      0,
      walkthroughs.findIndex(([key]) => key === part),
    ),
    true,
  );
}
function startCase(p) {
  const range = find("#promotion");
  if (!range) return;
  const c = p.climb,
    pts = climbPoints(c),
    first = Date.parse(pts[0].when);
  const top = Math.ceil(pts.at(-1).value / 4) * 4;
  range.oninput = () => {
    const n = Number(range.value),
      step = pts[n],
      dot = find("[data-cursor]");
    dot.setAttribute("cx", (600 * (Date.parse(step.when) - first)) / (Date.parse(c.until) - first));
    dot.setAttribute("cy", 207 - (195 * step.value) / top);
    const date = new Date(step.when).toLocaleString("en-GB", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "UTC",
    });
    const text = `${n ? `Promotion ${n}` : "Baseline"} · ${date} UTC · ≈ ${step.value.toFixed(2)} ${c.unit}${n ? ` (+${step.gain}%)` : ""}`;
    range.setAttribute("aria-valuetext", text);
    find(".history output").textContent = text;
  };
  range.oninput();
}
function setSpark(i) {
  const [, minutes, rate, valid] = sparkRuns[i + 1];
  pressChoice("run", i, page);
  find("#duration").value = minutes;
  find("#hourly").value = rate;
  find("[data-output]").setAttribute("aria-pressed", String(!valid));
  updateSpark();
}
function updateSpark() {
  const minutes = Number(find("#duration").value);
  const rate = Number(find("#hourly").value);
  const button = find("[data-output]");
  const valid = button.getAttribute("aria-pressed") === "false";
  const run = ["Candidate", minutes, rate, valid];
  find("#minutes").textContent = `${minutes} min`;
  find("#dollars").textContent = `$${rate}/h`;
  button.textContent = valid ? "Simulate missing rows" : "Restore all rows";
  const points = valid ? sparkScore(run) : 0;
  const high = Math.max(50, points);
  find(".outcome").innerHTML = `<strong>Validated GB per dollar</strong>
    ${meter("Starting job · $12.00", 50, high, "50.0")}
    ${meter(`Candidate · $${sparkCost(run).toFixed(2)}`, points, high, valid ? points.toFixed(1) : "Invalid")}
    <p>${sparkDecision(run)}</p>`;
}
function filter() {
  const input = find("#filter");
  const word = input.value.toLowerCase().trim();
  const kind = find("[data-filter][aria-pressed=true]")?.dataset.filter || "all";
  const category = find("[data-category][aria-pressed=true]")?.dataset.category || "all";
  const format = Number(find("[data-format][aria-pressed=true]")?.dataset.format || 0);
  const rows = [...page.querySelectorAll("[data-row]")];
  let visible = 0;
  for (const row of rows) {
    const content = `${row.textContent} ${row.dataset.keywords || ""}`.toLowerCase();
    const fits = !format || row.dataset.formatName === (format === 1 ? "brief" : "template");
    const rowKinds = (row.dataset.kind || "").split(/\s+/).filter(Boolean);
    row.hidden = !(
      fits &&
      content.includes(word) &&
      (kind === "all" || rowKinds.includes(kind)) &&
      (category === "all" || row.dataset.categoryName === category)
    );
    if (!row.hidden) visible++;
  }
  find(".count").innerHTML =
    (visible ? `${visible} of ${rows.length} ${page.dataset.section}` : "No matches") +
    (visible === rows.length ? "" : ' <button class="link" data-reset>Clear filters</button>');
}
function setFilter(button, axis) {
  for (const b of page.querySelectorAll(`[${axis}]`)) b.setAttribute("aria-pressed", b === button);
  filter();
}
async function copy(button) {
  const key = button.dataset.copy;
  try {
    const value =
      key === "code"
        ? button.closest(".snippet").querySelector("code").textContent
        : await fetch(key).then((res) => {
            if (!res.ok) throw Error(res.status);
            return res.text();
          });
    await navigator.clipboard.writeText(value);
    button.dataset.idle ||= button.innerHTML;
    button.textContent = "Copied";
    clearTimeout(button.timer);
    button.timer = setTimeout(() => (button.innerHTML = button.dataset.idle), 3000);
  } catch {
    if (key !== "code") {
      location.href = key;
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(button.closest(".snippet,.file").querySelector("pre"));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    button.textContent = "Text selected";
  }
}

const openSearch = initSearch();
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") setMenu(false);
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openSearch();
  }
});
document.addEventListener("click", (e) => {
  if (!e.target.closest("nav")) setMenu(false);
  const b = e.target.closest("button");
  if (!b) return;
  if (b === mobileNav) setMenu(b.getAttribute("aria-expanded") !== "true");
  if (b.hasAttribute("data-search")) openSearch();
  if (b.hasAttribute("data-close")) b.closest("dialog").close();

  for (const key of ["audience", "mode", "baseline"]) {
    if (!b.hasAttribute(`data-${key}`)) continue;
    const index = Number(b.dataset[key]);
    pressChoice(key, index, page);
    for (const panel of page.querySelectorAll(`[data-show-${key}]`))
      panel.hidden = Number(panel.getAttribute(`data-show-${key}`)) !== index;
  }
  if (b.hasAttribute("data-filter")) setFilter(b, "data-filter");
  if (b.hasAttribute("data-category")) setFilter(b, "data-category");
  if (b.hasAttribute("data-reset")) {
    find("#filter").value = "";
    for (const attr of ["data-filter", "data-category", "data-format"])
      if (find(`[${attr}]`)) setFilter(find(`[${attr}]`), attr);
    filter();
    find("#filter").focus();
  }
  if (b.hasAttribute("data-run")) setSpark(Number(b.dataset.run));
  if (b.hasAttribute("data-format")) setFilter(b, "data-format");
  if (b.hasAttribute("data-output")) {
    b.setAttribute("aria-pressed", b.getAttribute("aria-pressed") !== "true");
    pressChoice("run", -1, page);
    updateSpark();
  }
  if (b.dataset.copy) void copy(b);
});
if (find("#landing")) {
  find("#overview").onclick = () => showVerdict(false);
  find("#verdict").onclick = () => showVerdict(true);

  landscape();
}
if (find("#appTour")) startTour(location.hash.slice(1));
if (find("#promotion")) startCase({ climb: JSON.parse(find(".history").dataset.climb) });
if (find("#duration")) {
  setSpark(0);
  for (const s of ["#duration", "#hourly"])
    find(s).oninput = () => {
      pressChoice("run", -1, page);
      updateSpark();
    };
}
if (find("#filter")) {
  find("#filter").oninput = filter;
  filter();
}
if (navigator.platform.includes("Mac")) find("kbd").textContent = "⌘ K";
