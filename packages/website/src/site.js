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

// Project a set of smooth peaks into rows. Each nearer row hides the slopes behind it.
function landscape() {
  const peak = (x, z, x0, z0, width, depth) =>
    Math.exp(-(((x - x0) / width) ** 2 + ((z - z0) / depth) ** 2));
  const group = find("#terrain");
  for (let row = 0; row <= 78; row++) {
    const z = row / 78;
    const points = [];
    for (let x = -70; x <= 710; x += 3) {
      const h =
        192 * peak(x, z, 394, 0.36, 88, 0.24) +
        92 * peak(x, z, 208, 0.54, 78, 0.21) +
        64 * peak(x, z, 512, 0.78, 74, 0.21) +
        48 * peak(x, z, 550, 0.19, 70, 0.2) +
        16 * Math.sin(x / 54 + z * 7);
      const y = 158 + z * 190 + x * 0.015 - h;
      points.push(`${x},${y.toFixed(1)}`);
    }
    const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
    line.setAttribute("d", `M${points.join(" ")} V500 H-70Z`);
    line.setAttribute("fill", "var(--paper)");
    line.setAttribute("stroke", "currentColor");
    line.setAttribute("stroke-width", "1.1");
    line.setAttribute("stroke-opacity", Math.min(1, row / 18, (79 - row) / 18));
    group.append(line);
  }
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
