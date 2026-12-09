/* ==========================================================================
   Thermite v1 State Machine & Architecture Audit Suite — Interactive Toolkit
   Zero external dependencies. Provides:
     - Multi-page navigation shell, sticky TOC scroll-spy, Light/Dark theme
     - ThermiteDiagrams.mountStateGraph(el, spec)
     - ThermiteDiagrams.mountSequence(el, spec)
     - ThermiteDiagrams.mountStepper(el, specOrSteps)
     - Declarative filterable tables ([data-filter-table]), filterable lists
       ([data-filter-list]), tabs ([data-tabs]), and copyable citations (.cite-pill)
   ========================================================================== */
(function (global) {
  "use strict";

  var SVG_NS = "http://www.w3.org/2000/svg";
  var THEME_KEY = "thermite-sm-theme";

  var PAGES = [
    { id: "index", href: "index.html", title: "Overview & Risk Ledger", shortTitle: "Overview" },
    { id: "core", href: "core-reducer.html", title: "Core Reducer & Breakers", shortTitle: "Core & Breakers" },
    { id: "modes", href: "modes.html", title: "Modes, Judging & Loops", shortTitle: "Modes & Loops" },
    { id: "wire", href: "control-runner.html", title: "Control <-> NATS <-> Runner", shortTitle: "Control <-> Runner" },
    { id: "advisors", href: "advisors-needs-ui.html", title: "Advisors, Needs & UI", shortTitle: "Advisors & UI" },
    { id: "plan", href: "remediation-plan.html", title: "Zero-Dep Effect Plan", shortTitle: "Fix Plan" }
  ];

  var TONES = ["neutral", "good", "working", "needs", "wrong", "accent"];

  function resolveEl(elOrSelector) {
    if (!elOrSelector) return null;
    if (typeof elOrSelector === "string") return document.querySelector(elOrSelector);
    return elOrSelector;
  }

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function svgEl(tag, attrs, text) {
    var node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (var k in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, k) && attrs[k] !== undefined && attrs[k] !== null) {
          node.setAttribute(k, String(attrs[k]));
        }
      }
    }
    if (text !== undefined && text !== null) {
      node.textContent = String(text);
    }
    return node;
  }

  function toneDotClass(tone) {
    if (tone === "good" || tone === "ok" || tone === "verified") return "dot-ok";
    if (tone === "working" || tone === "medium") return "dot-working";
    if (tone === "needs" || tone === "high") return "dot-needs";
    if (tone === "wrong" || tone === "critical") return "dot-wrong";
    if (tone === "accent") return "dot-accent";
    return "dot-neutral";
  }

  function toneTagClass(tone) {
    if (tone === "good" || tone === "ok" || tone === "verified") return "tag-good";
    if (tone === "working" || tone === "medium") return "tag-working";
    if (tone === "needs" || tone === "high") return "tag-needs";
    if (tone === "wrong" || tone === "critical") return "tag-wrong";
    if (tone === "accent") return "tag-accent";
    return "tag-neutral";
  }

  function toneStrokeColor(tone) {
    if (tone === "good" || tone === "ok") return "var(--good)";
    if (tone === "working") return "var(--working)";
    if (tone === "needs") return "var(--needs)";
    if (tone === "wrong") return "var(--wrong)";
    if (tone === "accent") return "var(--brand-accent)";
    return "var(--muted-foreground)";
  }

  /* ========================================================================
     Theme Persistence (Light / Dark Parity)
     ======================================================================== */

  function getPreferredTheme() {
    try {
      var saved = global.localStorage.getItem(THEME_KEY);
      if (saved === "light" || saved === "dark") return saved;
    } catch (_e) {}
    if (global.matchMedia && global.matchMedia("(prefers-color-scheme: dark)").matches) {
      return "dark";
    }
    return "light";
  }

  function applyTheme(mode) {
    var resolved = mode === "dark" ? "dark" : "light";
    var root = document.documentElement;
    root.classList.remove("light", "dark");
    root.classList.add(resolved);
    try {
      global.localStorage.setItem(THEME_KEY, resolved);
    } catch (_e) {}
    var btns = document.querySelectorAll("[data-theme-toggle]");
    for (var i = 0; i < btns.length; i++) {
      btns[i].textContent = resolved === "dark" ? "Light mode" : "Dark mode";
      btns[i].setAttribute("aria-pressed", resolved === "dark" ? "true" : "false");
    }
    return resolved;
  }

  function toggleTheme() {
    var isDark = document.documentElement.classList.contains("dark");
    return applyTheme(isDark ? "light" : "dark");
  }

  // Apply theme immediately as soon as script loads to prevent FOUC
  applyTheme(getPreferredTheme());

  /* ========================================================================
     Toast & Copyable file:line Citations
     ======================================================================== */

  var toastEl = null;
  var toastTimer = null;

  function showToast(msg) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = "sm-toast";
      toastEl.setAttribute("role", "status");
      toastEl.setAttribute("aria-live", "polite");
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add("visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      if (toastEl) toastEl.classList.remove("visible");
    }, 2000);
  }

  function copyCitation(text) {
    var clean = String(text || "").trim();
    if (!clean) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(clean).then(
        function () { showToast("Copied " + clean); },
        function () { fallbackCopy(clean); }
      );
    } else {
      fallbackCopy(clean);
    }
  }

  function fallbackCopy(text) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      showToast("Copied " + text);
    } catch (_e) {
      showToast(text);
    }
  }

  document.addEventListener("click", function (e) {
    var target = e.target;
    if (!target || !target.closest) return;
    var pill = target.closest(".cite-pill, [data-cite]");
    if (pill) {
      var cite = pill.getAttribute("data-cite") || pill.textContent;
      copyCitation(cite);
    }
    var themeBtn = target.closest("[data-theme-toggle]");
    if (themeBtn) {
      toggleTheme();
    }
  });

  function renderCitationsHtml(citations) {
    if (!citations || !citations.length) return "";
    var out = '<div class="cite-list">';
    for (var i = 0; i < citations.length; i++) {
      var c = String(citations[i]);
      out += '<button type="button" class="cite-pill" data-cite="' + esc(c) + '" title="Copy citation">' + esc(c) + "</button>";
    }
    out += "</div>";
    return out;
  }

  /* ========================================================================
     Multi-Page Shell, Navigation, Mobile Drawer & TOC Scroll-Spy
     ======================================================================== */

  function detectActivePage() {
    var declared = document.body && document.body.getAttribute("data-page");
    if (declared) return declared;
    var path = (global.location && global.location.pathname) || "";
    for (var i = 0; i < PAGES.length; i++) {
      if (path.indexOf(PAGES[i].href) !== -1) return PAGES[i].id;
    }
    return "index";
  }

  function initShell(opts) {
    var cfg = opts || {};
    var activeId = cfg.activePage || detectActivePage();
    var isDark = document.documentElement.classList.contains("dark");

    // 1. Hydrate topbar if [data-shell-nav] exists and is empty
    var header = document.querySelector("[data-shell-nav]");
    if (header && !header.getAttribute("data-shell-hydrated")) {
      header.setAttribute("data-shell-hydrated", "true");
      header.className = "topbar";
      var navLinksHtml = "";
      var mobileLinksHtml = "";
      for (var i = 0; i < PAGES.length; i++) {
        var p = PAGES[i];
        var isActive = p.id === activeId;
        navLinksHtml +=
          '<a class="nav-link' + (isActive ? " active" : "") + '" href="' + esc(p.href) + '"' +
          (isActive ? ' aria-current="page"' : "") + ">" + esc(p.title) + "</a>";
        mobileLinksHtml +=
          '<a class="mobile-nav-link' + (isActive ? " active" : "") + '" href="' + esc(p.href) + '"' +
          (isActive ? ' aria-current="page"' : "") + "><span>" + esc(p.title) + "</span></a>";
      }

      header.innerHTML =
        '<div class="topbar-left">' +
          '<a class="brand-link" href="index.html">' +
            '<span class="brand-mark-box" aria-hidden="true">' +
              '<svg viewBox="0 0 16 16" fill="none"><path d="M8 2L13 13H3L8 2Z" fill="#ffffff"/></svg>' +
            "</span>" +
            '<span>Thermite v1</span>' +
            '<span class="brand-sub">State Machine Audit</span>' +
          "</a>" +
          '<nav class="nav-links" aria-label="Audit documentation pages">' + navLinksHtml + "</nav>" +
        "</div>" +
        '<div class="topbar-right">' +
          '<button type="button" class="btn btn-sm" data-theme-toggle aria-pressed="' + (isDark ? "true" : "false") + '">' +
            (isDark ? "Light mode" : "Dark mode") +
          "</button>" +
          '<button type="button" class="btn btn-sm nav-toggle" data-mobile-nav-toggle aria-expanded="false" aria-controls="mobile-nav-drawer">Pages</button>' +
        "</div>";

      var existingDrawer = document.getElementById("mobile-nav-drawer");
      if (!existingDrawer) {
        var drawer = document.createElement("nav");
        drawer.id = "mobile-nav-drawer";
        drawer.className = "mobile-nav";
        drawer.setAttribute("aria-label", "Mobile page navigation");
        drawer.innerHTML = '<div class="mobile-nav-list">' + mobileLinksHtml + "</div>";
        header.parentNode.insertBefore(drawer, header.nextSibling);
      }

      var toggleBtn = header.querySelector("[data-mobile-nav-toggle]");
      if (toggleBtn) {
        toggleBtn.addEventListener("click", function () {
          var dr = document.getElementById("mobile-nav-drawer");
          if (!dr) return;
          var open = dr.classList.toggle("open");
          toggleBtn.setAttribute("aria-expanded", open ? "true" : "false");
        });
      }
    }

    // 2. Hydrate desktop & mobile TOC from section[id]
    var tocAside = document.querySelector("[data-shell-toc]");
    var tocMobile = document.querySelector("[data-shell-toc-mobile]");
    var sections = Array.prototype.slice.call(document.querySelectorAll("main section[id]"));
    if (sections.length && (tocAside || tocMobile)) {
      var tocItems = [];
      for (var s = 0; s < sections.length; s++) {
        var sec = sections[s];
        var label = sec.getAttribute("data-toc-label");
        if (!label) {
          var h2 = sec.querySelector("h2");
          label = h2 ? h2.textContent.trim() : sec.id;
        }
        tocItems.push({ id: sec.id, label: label, el: sec });
      }

      if (tocAside && !tocAside.getAttribute("data-toc-hydrated")) {
        tocAside.setAttribute("data-toc-hydrated", "true");
        var listHtml = '<div class="toc-title">On This Page</div><ul class="toc-list">';
        for (var t = 0; t < tocItems.length; t++) {
          listHtml +=
            '<li><a class="toc-link' + (t === 0 ? " active" : "") + '" href="#' + esc(tocItems[t].id) +
            '" data-toc-target="' + esc(tocItems[t].id) + '">' + esc(tocItems[t].label) + "</a></li>";
        }
        listHtml += "</ul>";
        tocAside.innerHTML = listHtml;
      }

      if (tocMobile && !tocMobile.getAttribute("data-toc-hydrated")) {
        tocMobile.setAttribute("data-toc-hydrated", "true");
        var mobHtml = '<div class="toc-mobile-links">';
        for (var m = 0; m < tocItems.length; m++) {
          mobHtml +=
            '<a class="toc-mobile-link' + (m === 0 ? " active" : "") + '" href="#' + esc(tocItems[m].id) +
            '" data-toc-target="' + esc(tocItems[m].id) + '">' + esc(tocItems[m].label) + "</a>";
        }
        mobHtml += "</div>";
        tocMobile.innerHTML = mobHtml;
      }

      var setActiveToc = function (id) {
        var all = document.querySelectorAll("[data-toc-target]");
        for (var a = 0; a < all.length; a++) {
          all[a].classList.toggle("active", all[a].getAttribute("data-toc-target") === id);
        }
      };

      if ("IntersectionObserver" in global) {
        var obs = new IntersectionObserver(
          function (entries) {
            for (var e = 0; e < entries.length; e++) {
              if (entries[e].isIntersecting) {
                setActiveToc(entries[e].target.id);
                break;
              }
            }
          },
          { rootMargin: "-70px 0px -68% 0px", threshold: 0 }
        );
        for (var k = 0; k < tocItems.length; k++) obs.observe(tocItems[k].el);
      }
    }

    // 3. Hydrate page footer with prev/next links
    var footer = document.querySelector("[data-shell-footer]");
    if (footer && !footer.getAttribute("data-footer-hydrated")) {
      footer.setAttribute("data-footer-hydrated", "true");
      footer.className = "page-footer";
      var idx = 0;
      for (var pIdx = 0; pIdx < PAGES.length; pIdx++) {
        if (PAGES[pIdx].id === activeId) { idx = pIdx; break; }
      }
      var prev = idx > 0 ? PAGES[idx - 1] : null;
      var next = idx < PAGES.length - 1 ? PAGES[idx + 1] : null;
      footer.innerHTML =
        '<div>Thermite v1 Architecture Audit Suite &middot; Static offline documentation &middot; Branch <code>v1</code></div>' +
        '<div class="footer-nav">' +
          (prev ? '<a class="btn btn-sm" href="' + esc(prev.href) + '">&larr; ' + esc(prev.shortTitle) + "</a>" : "") +
          (next ? '<a class="btn btn-sm" href="' + esc(next.href) + '">' + esc(next.shortTitle) + " &rarr;</a>" : "") +
        "</div>";
    }
  }

  /* ========================================================================
     SVG Geometry Helpers for State Graphs
     ======================================================================== */

  function boxAnchor(node, targetX, targetY) {
    var cx = node.x + node.w / 2;
    var cy = node.y + node.h / 2;
    var dx = targetX - cx;
    var dy = targetY - cy;
    if (dx === 0 && dy === 0) return { x: cx, y: cy };
    var hw = node.w / 2;
    var hh = node.h / 2;
    var scaleX = dx !== 0 ? hw / Math.abs(dx) : Infinity;
    var scaleY = dy !== 0 ? hh / Math.abs(dy) : Infinity;
    var t = Math.min(scaleX, scaleY);
    return { x: cx + dx * t, y: cy + dy * t };
  }

  function buildEdgeGeometry(fromNode, toNode, edge) {
    if (fromNode.id === toNode.id) {
      var side = edge.selfLoop || "top";
      var cx = fromNode.x + fromNode.w / 2;
      var cy = fromNode.y + fromNode.h / 2;
      var loopSize = 38;
      var d, lx, ly;
      if (side === "bottom") {
        var bx1 = cx - 18, bx2 = cx + 18, by = fromNode.y + fromNode.h;
        d = "M " + bx1 + " " + by + " C " + (bx1 - 12) + " " + (by + loopSize) + ", " + (bx2 + 12) + " " + (by + loopSize) + ", " + bx2 + " " + by;
        lx = cx; ly = by + loopSize - 4;
      } else if (side === "right") {
        var rx = fromNode.x + fromNode.w, ry1 = cy - 12, ry2 = cy + 12;
        d = "M " + rx + " " + ry1 + " C " + (rx + loopSize + 8) + " " + (ry1 - 14) + ", " + (rx + loopSize + 8) + " " + (ry2 + 14) + ", " + rx + " " + ry2;
        lx = rx + loopSize + 12; ly = cy;
      } else if (side === "left") {
        var lfx = fromNode.x, lfy1 = cy - 12, lfy2 = cy + 12;
        d = "M " + lfx + " " + lfy1 + " C " + (lfx - loopSize - 8) + " " + (lfy1 - 14) + ", " + (lfx - loopSize - 8) + " " + (lfy2 + 14) + ", " + lfx + " " + lfy2;
        lx = lfx - loopSize - 12; ly = cy;
      } else {
        var tx1 = cx - 18, tx2 = cx + 18, ty = fromNode.y;
        d = "M " + tx1 + " " + ty + " C " + (tx1 - 12) + " " + (ty - loopSize) + ", " + (tx2 + 12) + " " + (ty - loopSize) + ", " + tx2 + " " + ty;
        lx = cx; ly = ty - loopSize + 4;
      }
      var off = edge.labelOffset || [0, 0];
      return { d: d, lx: lx + off[0], ly: ly + off[1] };
    }

    var fc = { x: fromNode.x + fromNode.w / 2, y: fromNode.y + fromNode.h / 2 };
    var tc = { x: toNode.x + toNode.w / 2, y: toNode.y + toNode.h / 2 };
    var curve = typeof edge.curve === "number" ? edge.curve : 0;

    var mx = (fc.x + tc.x) / 2;
    var my = (fc.y + tc.y) / 2;
    var dx = tc.x - fc.x;
    var dy = tc.y - fc.y;
    var len = Math.hypot(dx, dy) || 1;
    var nx = -dy / len;
    var ny = dx / len;
    var qx = mx + nx * curve;
    var qy = my + ny * curve;

    var start = boxAnchor(fromNode, curve !== 0 ? qx : tc.x, curve !== 0 ? qy : tc.y);
    var end = boxAnchor(toNode, curve !== 0 ? qx : fc.x, curve !== 0 ? qy : fc.y);

    // Pull end back slightly by 3px so arrowhead sits crisp against box border
    var edx = end.x - (curve !== 0 ? qx : start.x);
    var edy = end.y - (curve !== 0 ? qy : start.y);
    var elen = Math.hypot(edx, edy) || 1;
    var endAdj = { x: end.x - (edx / elen) * 3, y: end.y - (edy / elen) * 3 };

    var pathD =
      curve !== 0
        ? "M " + start.x.toFixed(1) + " " + start.y.toFixed(1) + " Q " + qx.toFixed(1) + " " + qy.toFixed(1) + " " + endAdj.x.toFixed(1) + " " + endAdj.y.toFixed(1)
        : "M " + start.x.toFixed(1) + " " + start.y.toFixed(1) + " L " + endAdj.x.toFixed(1) + " " + endAdj.y.toFixed(1);

    // Label midpoint on quadratic curve (t = 0.5)
    var midX = curve !== 0 ? 0.25 * start.x + 0.5 * qx + 0.25 * endAdj.x : (start.x + endAdj.x) / 2;
    var midY = curve !== 0 ? 0.25 * start.y + 0.5 * qy + 0.25 * endAdj.y : (start.y + endAdj.y) / 2;
    var lOff = edge.labelOffset || [0, 0];
    return { d: pathD, lx: midX + lOff[0], ly: midY + lOff[1] };
  }

  function addArrowDefs(svg, prefix) {
    var defs = svgEl("defs");
    var allTones = TONES.concat(["selected"]);
    for (var i = 0; i < allTones.length; i++) {
      var t = allTones[i];
      var marker = svgEl("marker", {
        id: prefix + "-arrow-" + t,
        viewBox: "0 0 10 10",
        refX: 8.5,
        refY: 5,
        markerWidth: 6.5,
        markerHeight: 6.5,
        orient: "auto-start-reverse"
      });
      var color = t === "selected" ? "var(--brand-accent)" : toneStrokeColor(t);
      marker.appendChild(svgEl("path", { d: "M 0 1.2 L 9 5 L 0 8.8 z", fill: color }));
      defs.appendChild(marker);
    }
    svg.appendChild(defs);
  }

  /* ========================================================================
     1. Interactive State Graph Component: mountStateGraph(el, spec)
     ======================================================================== */

  var graphCounter = 0;

  function mountStateGraph(elOrSelector, spec) {
    var container = resolveEl(elOrSelector);
    if (!container || !spec) return null;
    var uid = "sg" + ++graphCounter;

    var nodes = (spec.nodes || []).map(function (n) {
      return {
        id: n.id,
        label: n.label || n.id,
        sublabel: n.sublabel || "",
        x: n.x || 0,
        y: n.y || 0,
        w: n.w || 144,
        h: n.h || 50,
        tone: n.tone || "neutral",
        shape: n.shape || "rect",
        badge: n.badge || "",
        dot: n.dot !== false,
        details: n.details || {}
      };
    });

    var nodeMap = {};
    for (var ni = 0; ni < nodes.length; ni++) nodeMap[nodes[ni].id] = nodes[ni];

    var edges = (spec.edges || []).map(function (e, idx) {
      return {
        id: e.id || "e" + (idx + 1),
        from: e.from,
        to: e.to,
        label: e.label || "",
        tone: e.tone || "neutral",
        dashed: Boolean(e.dashed),
        curve: typeof e.curve === "number" ? e.curve : 0,
        labelOffset: e.labelOffset || [0, 0],
        selfLoop: e.selfLoop || "top",
        details: e.details || {}
      };
    });

    var edgeMap = {};
    for (var ei = 0; ei < edges.length; ei++) edgeMap[edges[ei].id] = edges[ei];

    // Compute viewBox if not specified
    var vb = spec.viewBox;
    if (!vb) {
      var minX = 0, minY = 0, maxX = 760, maxY = 340;
      if (nodes.length) {
        minX = Infinity; minY = Infinity; maxX = -Infinity; maxY = -Infinity;
        for (var i = 0; i < nodes.length; i++) {
          minX = Math.min(minX, nodes[i].x - 30);
          minY = Math.min(minY, nodes[i].y - 36);
          maxX = Math.max(maxX, nodes[i].x + nodes[i].w + 30);
          maxY = Math.max(maxY, nodes[i].y + nodes[i].h + 36);
        }
        var groups = spec.groups || [];
        for (var g = 0; g < groups.length; g++) {
          minX = Math.min(minX, groups[g].x - 16);
          minY = Math.min(minY, groups[g].y - 16);
          maxX = Math.max(maxX, groups[g].x + groups[g].w + 16);
          maxY = Math.max(maxY, groups[g].y + groups[g].h + 16);
        }
      }
      vb = [Math.floor(minX), Math.floor(minY), Math.ceil(maxX - minX), Math.ceil(maxY - minY)];
    }

    container.innerHTML =
      '<div class="diagram-shell">' +
        '<div class="diagram-pane">' +
          '<div class="diagram-toolbar">' +
            '<div class="diagram-toolbar-title">' +
              "<strong>" + esc(spec.title || "State Graph") + "</strong>" +
              (spec.subtitle ? "<span>" + esc(spec.subtitle) + "</span>" : "") +
            "</div>" +
            '<div class="diagram-toolbar-actions">' +
              '<button type="button" class="btn btn-sm" data-sg-reset>Reset view</button>' +
            "</div>" +
          "</div>" +
          '<div class="diagram-canvas" data-sg-canvas></div>' +
          '<div class="diagram-legend">' +
            '<span class="legend-item"><span class="dot dot-ok"></span>Active / Verified</span>' +
            '<span class="legend-item"><span class="dot dot-working"></span>In-Progress / Async</span>' +
            '<span class="legend-item"><span class="dot dot-needs"></span>Held / Paused / Warning</span>' +
            '<span class="legend-item"><span class="dot dot-wrong"></span>Terminal / Risk / Error</span>' +
            '<span class="legend-item">Dashed = Ephemeral / Implicit / Hazard</span>' +
          "</div>" +
        "</div>" +
        '<div class="inspector-pane" aria-live="polite">' +
          '<div class="insp-head">' +
            '<span class="insp-head-label" data-sg-insp-kind>Inspector</span>' +
            '<span class="tag tag-neutral" data-sg-insp-badge>Click node or edge</span>' +
          "</div>" +
          '<div class="insp-body" data-sg-insp-body>' +
            '<div class="insp-empty">Select any state node or transition arrow in the diagram to inspect guards, emitted effects, PG projections, risks, and exact <code>file:line</code> citations.</div>' +
          "</div>" +
        "</div>" +
      "</div>";

    var canvas = container.querySelector("[data-sg-canvas]");
    var inspKind = container.querySelector("[data-sg-insp-kind]");
    var inspBadge = container.querySelector("[data-sg-insp-badge]");
    var inspBody = container.querySelector("[data-sg-insp-body]");
    var resetBtn = container.querySelector("[data-sg-reset]");

    var svg = svgEl("svg", {
      class: "diagram-svg",
      viewBox: vb.join(" "),
      role: "img",
      "aria-label": spec.title || "Interactive state machine diagram"
    });
    addArrowDefs(svg, uid);

    // Background click target to reset
    var bgRect = svgEl("rect", {
      x: vb[0], y: vb[1], width: vb[2], height: vb[3],
      fill: "transparent"
    });
    svg.appendChild(bgRect);

    // Swimlane / subsystem groups
    var groupLayer = svgEl("g");
    var specGroups = spec.groups || [];
    for (var gi = 0; gi < specGroups.length; gi++) {
      var grp = specGroups[gi];
      groupLayer.appendChild(svgEl("rect", {
        class: "sg-group-rect",
        x: grp.x, y: grp.y, width: grp.w, height: grp.h, rx: 6
      }));
      if (grp.label) {
        groupLayer.appendChild(svgEl("text", {
          class: "sg-group-label",
          x: grp.x + 10, y: grp.y + 16
        }, grp.label));
      }
    }
    svg.appendChild(groupLayer);

    // Edges layer
    var edgeLayer = svgEl("g");
    var edgeEls = {};
    for (var eIdx = 0; eIdx < edges.length; eIdx++) {
      var ed = edges[eIdx];
      var fn = nodeMap[ed.from];
      var tn = nodeMap[ed.to];
      if (!fn || !tn) continue;

      var geom = buildEdgeGeometry(fn, tn, ed);
      var eg = svgEl("g", {
        class: "sg-edge",
        "data-edge-id": ed.id,
        "data-tone": ed.tone,
        "data-dashed": ed.dashed ? "true" : "false",
        tabindex: "0",
        role: "button",
        "aria-label": "Transition " + ed.from + " to " + ed.to + (ed.label ? ": " + ed.label : "")
      });

      eg.appendChild(svgEl("path", { class: "sg-edge-hit", d: geom.d }));
      var visPath = svgEl("path", {
        class: "sg-edge-path",
        d: geom.d,
        "marker-end": "url(#" + uid + "-arrow-" + (TONES.indexOf(ed.tone) >= 0 ? ed.tone : "neutral") + ")"
      });
      eg.appendChild(visPath);

      if (ed.label) {
        var approxW = Math.max(44, ed.label.length * 6.2 + 12);
        var boxH = 18;
        eg.appendChild(svgEl("rect", {
          class: "sg-edge-label-bg",
          x: (geom.lx - approxW / 2).toFixed(1),
          y: (geom.ly - boxH / 2).toFixed(1),
          width: approxW.toFixed(1),
          height: boxH,
          rx: 4
        }));
        eg.appendChild(svgEl("text", {
          class: "sg-edge-label",
          x: geom.lx.toFixed(1),
          y: (geom.ly + 3.5).toFixed(1),
          "text-anchor": "middle"
        }, ed.label));
      }

      edgeLayer.appendChild(eg);
      edgeEls[ed.id] = { g: eg, path: visPath, edge: ed };
    }
    svg.appendChild(edgeLayer);

    // Nodes layer
    var nodeLayer = svgEl("g");
    var nodeEls = {};
    for (var nIdx = 0; nIdx < nodes.length; nIdx++) {
      var nd = nodes[nIdx];
      var ng = svgEl("g", {
        class: "sg-node",
        "data-node-id": nd.id,
        "data-tone": nd.tone,
        "data-shape": nd.shape,
        tabindex: "0",
        role: "button",
        "aria-label": "State " + nd.label
      });

      var rx = nd.shape === "pill" ? Math.round(nd.h / 2) : 6;
      ng.appendChild(svgEl("rect", {
        class: "sg-node-box",
        x: nd.x, y: nd.y, width: nd.w, height: nd.h, rx: rx
      }));

      if (nd.shape === "terminal") {
        ng.appendChild(svgEl("rect", {
          class: "sg-node-inner",
          x: nd.x + 3.5, y: nd.y + 3.5, width: nd.w - 7, height: nd.h - 7, rx: Math.max(2, rx - 2)
        }));
      }

      if (nd.dot) {
        ng.appendChild(svgEl("circle", {
          cx: nd.x + 12,
          cy: nd.y + (nd.sublabel ? 18 : nd.h / 2),
          r: 3.2,
          fill: toneStrokeColor(nd.tone)
        }));
      }

      var textX = nd.x + nd.w / 2 + (nd.dot ? 4 : 0);
      ng.appendChild(svgEl("text", {
        class: "sg-node-title",
        x: textX,
        y: nd.sublabel ? nd.y + 21 : nd.y + nd.h / 2 + 4.5,
        "text-anchor": "middle"
      }, nd.label));

      if (nd.sublabel) {
        ng.appendChild(svgEl("text", {
          class: "sg-node-sub",
          x: nd.x + nd.w / 2,
          y: nd.y + 37,
          "text-anchor": "middle"
        }, nd.sublabel));
      }

      if (nd.badge) {
        var bw = Math.max(40, nd.badge.length * 5.6 + 10);
        ng.appendChild(svgEl("rect", {
          class: "sg-node-badge-bg",
          x: nd.x + nd.w - bw - 4,
          y: nd.y - 8,
          width: bw,
          height: 15,
          rx: 3
        }));
        ng.appendChild(svgEl("text", {
          class: "sg-node-badge-txt",
          x: nd.x + nd.w - bw / 2 - 4,
          y: nd.y + 2.5,
          "text-anchor": "middle"
        }, nd.badge));
      }

      nodeLayer.appendChild(ng);
      nodeEls[nd.id] = { g: ng, node: nd };
    }
    svg.appendChild(nodeLayer);
    canvas.appendChild(svg);

    function resetHighlight() {
      for (var k in nodeEls) {
        nodeEls[k].g.classList.remove("selected", "connected", "dimmed");
      }
      for (var j in edgeEls) {
        var entry = edgeEls[j];
        entry.g.classList.remove("selected", "dimmed");
        var toneKey = TONES.indexOf(entry.edge.tone) >= 0 ? entry.edge.tone : "neutral";
        entry.path.setAttribute("marker-end", "url(#" + uid + "-arrow-" + toneKey + ")");
      }
      inspKind.textContent = "Inspector";
      inspBadge.className = "tag tag-neutral";
      inspBadge.textContent = "Click node or edge";
      inspBody.innerHTML =
        '<div class="insp-empty">Select any state node or transition arrow in the diagram to inspect guards, emitted effects, PG projections, risks, and exact <code>file:line</code> citations.</div>';
    }

    function renderListBlock(title, items) {
      if (!items || !items.length) return "";
      var h = '<div class="insp-block"><div class="insp-block-label">' + esc(title) + '</div><ul class="insp-list">';
      for (var i = 0; i < items.length; i++) h += "<li>" + esc(items[i]) + "</li>";
      h += "</ul></div>";
      return h;
    }

    function renderTagBlock(title, items, tagClass) {
      if (!items || !items.length) return "";
      var h = '<div class="insp-block"><div class="insp-block-label">' + esc(title) + '</div><div class="insp-jump-list">';
      for (var i = 0; i < items.length; i++) {
        h += '<span class="tag ' + tagClass + '">' + esc(items[i]) + "</span>";
      }
      h += "</div></div>";
      return h;
    }

    function selectNode(nodeId) {
      var target = nodeEls[nodeId];
      if (!target) return;
      var nd = target.node;

      var connectedNodes = {};
      connectedNodes[nodeId] = true;
      var incoming = [];
      var outgoing = [];

      for (var ei = 0; ei < edges.length; ei++) {
        var e = edges[ei];
        var isOut = e.from === nodeId;
        var isIn = e.to === nodeId;
        var entry = edgeEls[e.id];
        if (!entry) continue;
        if (isOut || isIn) {
          connectedNodes[e.from] = true;
          connectedNodes[e.to] = true;
          entry.g.classList.remove("dimmed", "selected");
          if (isIn) incoming.push(e);
          if (isOut) outgoing.push(e);
        } else {
          entry.g.classList.add("dimmed");
          entry.g.classList.remove("selected");
        }
        var toneKey = TONES.indexOf(e.tone) >= 0 ? e.tone : "neutral";
        entry.path.setAttribute("marker-end", "url(#" + uid + "-arrow-" + toneKey + ")");
      }

      for (var nk in nodeEls) {
        var ne = nodeEls[nk].g;
        ne.classList.remove("selected", "connected", "dimmed");
        if (nk === nodeId) ne.classList.add("selected");
        else if (connectedNodes[nk]) ne.classList.add("connected");
        else ne.classList.add("dimmed");
      }

      var det = nd.details || {};
      inspKind.textContent = "State / Node";
      inspBadge.className = "tag " + toneTagClass(nd.tone);
      inspBadge.innerHTML = '<span class="dot ' + toneDotClass(nd.tone) + '"></span>' + esc(nd.badge || nd.tone);

      var html = '<div class="insp-title">' + esc(nd.label) + "</div>";
      if (det.summary) html += '<div class="insp-summary">' + esc(det.summary) + "</div>";
      if (det.storage) {
        html += '<div class="insp-block"><div class="insp-block-label">Storage / Owner</div><div><code>' + esc(det.storage) + "</code></div></div>";
      }
      if (det.machines && det.machines.length) {
        html += renderListBlock("State Machines Owned", det.machines);
      }
      if (det.invariants && det.invariants.length) {
        html += renderListBlock("Invariants & Notes", det.invariants);
      }
      if (det.risks && det.risks.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Audit Risks</div>';
        for (var r = 0; r < det.risks.length; r++) {
          html += '<div class="callout callout-wrong" style="margin-bottom:6px;padding:8px 10px;font-size:12px;"><span class="dot dot-wrong callout-dot"></span><div class="callout-body">' + esc(det.risks[r]) + "</div></div>";
        }
        html += "</div>";
      }
      if (outgoing.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Outgoing Transitions (' + outgoing.length + ')</div><div class="insp-jump-list">';
        for (var o = 0; o < outgoing.length; o++) {
          html += '<button type="button" class="insp-jump-btn" data-jump-edge="' + esc(outgoing[o].id) + '">' +
            esc(outgoing[o].label || outgoing[o].id) + " &rarr; " + esc(outgoing[o].to) + "</button>";
        }
        html += "</div></div>";
      }
      if (incoming.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Incoming Transitions (' + incoming.length + ')</div><div class="insp-jump-list">';
        for (var ic = 0; ic < incoming.length; ic++) {
          html += '<button type="button" class="insp-jump-btn" data-jump-edge="' + esc(incoming[ic].id) + '">' +
            esc(incoming[ic].from) + " &rarr; " + esc(incoming[ic].label || incoming[ic].id) + "</button>";
        }
        html += "</div></div>";
      }
      if (det.citations && det.citations.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Source Citations (click to copy)</div>' + renderCitationsHtml(det.citations) + "</div>";
      }
      if (det.links && det.links.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Deep-Dive Pages</div><div class="insp-jump-list">';
        for (var lk = 0; lk < det.links.length; lk++) {
          html += '<a class="btn btn-sm" href="' + esc(det.links[lk].href) + '">' + esc(det.links[lk].label) + "</a>";
        }
        html += "</div></div>";
      }
      inspBody.innerHTML = html;
    }

    function selectEdge(edgeId) {
      var target = edgeEls[edgeId];
      if (!target) return;
      var ed = target.edge;

      for (var ek in edgeEls) {
        var entry = edgeEls[ek];
        if (ek === edgeId) {
          entry.g.classList.add("selected");
          entry.g.classList.remove("dimmed");
          entry.path.setAttribute("marker-end", "url(#" + uid + "-arrow-selected)");
        } else {
          entry.g.classList.add("dimmed");
          entry.g.classList.remove("selected");
          var tk = TONES.indexOf(entry.edge.tone) >= 0 ? entry.edge.tone : "neutral";
          entry.path.setAttribute("marker-end", "url(#" + uid + "-arrow-" + tk + ")");
        }
      }

      for (var nk in nodeEls) {
        var ng = nodeEls[nk].g;
        ng.classList.remove("selected", "connected", "dimmed");
        if (nk === ed.from || nk === ed.to) ng.classList.add("connected");
        else ng.classList.add("dimmed");
      }

      var det = ed.details || {};
      inspKind.textContent = "Transition / Edge";
      inspBadge.className = "tag " + toneTagClass(ed.tone);
      inspBadge.innerHTML = '<span class="dot ' + toneDotClass(ed.tone) + '"></span>' + esc(ed.dashed ? "implicit / hazard" : ed.tone);

      var html = '<div class="insp-title">' + esc(det.trigger || ed.label || ed.id) + "</div>";
      html +=
        '<div class="insp-jump-list">' +
          '<button type="button" class="insp-jump-btn" data-jump-node="' + esc(ed.from) + '">' + esc(ed.from) + "</button>" +
          '<span style="align-self:center;color:var(--muted-foreground)">&rarr;</span>' +
          '<button type="button" class="insp-jump-btn" data-jump-node="' + esc(ed.to) + '">' + esc(ed.to) + "</button>" +
        "</div>";

      if (det.summary) html += '<div class="insp-summary">' + esc(det.summary) + "</div>";
      if (det.guards && det.guards.length) html += renderListBlock("Guards / Preconditions", det.guards);
      if (det.mutations && det.mutations.length) html += renderListBlock("State Mutations", det.mutations);
      if (det.effects && det.effects.length) html += renderTagBlock("Emitted Effects", det.effects, "tag-working");
      if (det.projections && det.projections.length) html += renderTagBlock("PG Projections", det.projections, "tag-neutral");
      if (det.risks && det.risks.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Audit Risks</div>';
        for (var r = 0; r < det.risks.length; r++) {
          html += '<div class="callout callout-wrong" style="margin-bottom:6px;padding:8px 10px;font-size:12px;"><span class="dot dot-wrong callout-dot"></span><div class="callout-body">' + esc(det.risks[r]) + "</div></div>";
        }
        html += "</div>";
      }
      if (det.citations && det.citations.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Source Citations (click to copy)</div>' + renderCitationsHtml(det.citations) + "</div>";
      }
      if (det.links && det.links.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Deep-Dive Pages</div><div class="insp-jump-list">';
        for (var lk = 0; lk < det.links.length; lk++) {
          html += '<a class="btn btn-sm" href="' + esc(det.links[lk].href) + '">' + esc(det.links[lk].label) + "</a>";
        }
        html += "</div></div>";
      }
      inspBody.innerHTML = html;
    }

    svg.addEventListener("click", function (e) {
      var nEl = e.target.closest ? e.target.closest(".sg-node") : null;
      if (nEl) { selectNode(nEl.getAttribute("data-node-id")); return; }
      var eEl = e.target.closest ? e.target.closest(".sg-edge") : null;
      if (eEl) { selectEdge(eEl.getAttribute("data-edge-id")); return; }
      resetHighlight();
    });

    svg.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" && e.key !== " ") return;
      var nEl = e.target.closest ? e.target.closest(".sg-node") : null;
      if (nEl) { e.preventDefault(); selectNode(nEl.getAttribute("data-node-id")); return; }
      var eEl = e.target.closest ? e.target.closest(".sg-edge") : null;
      if (eEl) { e.preventDefault(); selectEdge(eEl.getAttribute("data-edge-id")); }
    });

    inspBody.addEventListener("click", function (e) {
      var je = e.target.closest ? e.target.closest("[data-jump-edge]") : null;
      if (je) { selectEdge(je.getAttribute("data-jump-edge")); return; }
      var jn = e.target.closest ? e.target.closest("[data-jump-node]") : null;
      if (jn) { selectNode(jn.getAttribute("data-jump-node")); }
    });

    if (resetBtn) resetBtn.addEventListener("click", resetHighlight);

    if (spec.initialSelection) {
      if (spec.initialSelection.type === "edge") selectEdge(spec.initialSelection.id);
      else if (spec.initialSelection.type === "node") selectNode(spec.initialSelection.id);
    }

    return { selectNode: selectNode, selectEdge: selectEdge, reset: resetHighlight };
  }

  /* ========================================================================
     2. Interactive Sequence Diagram Component: mountSequence(el, spec)
     ======================================================================== */

  var seqCounter = 0;

  function mountSequence(elOrSelector, spec) {
    var container = resolveEl(elOrSelector);
    if (!container || !spec) return null;
    var uid = "sq" + ++seqCounter;

    var participants = spec.participants || [];
    var messages = (spec.messages || []).map(function (m, idx) {
      return {
        id: m.id || "m" + (idx + 1),
        from: m.from,
        to: m.to,
        label: m.label || "",
        sublabel: m.sublabel || "",
        tone: m.tone || "neutral",
        dashed: Boolean(m.dashed),
        group: m.group || "",
        details: m.details || {}
      };
    });

    var pCount = Math.max(participants.length, 2);
    var colW = Math.max(138, Math.min(180, Math.floor(820 / pCount)));
    var padX = 36;
    var svgW = padX * 2 + colW * pCount;
    var headerY = 14;
    var headerH = 44;

    var pX = {};
    for (var pi = 0; pi < participants.length; pi++) {
      pX[participants[pi].id] = padX + pi * colW + colW / 2;
    }

    // Precompute vertical row layout
    var curY = headerY + headerH + 18;
    var rowLayouts = [];
    for (var mi = 0; mi < messages.length; mi++) {
      var msg = messages[mi];
      var groupY = null;
      if (msg.group) {
        groupY = curY;
        curY += 26;
      }
      var rowH = msg.from === msg.to ? 48 : (msg.sublabel ? 46 : 38);
      rowLayouts.push({ msg: msg, index: mi, groupY: groupY, y: curY, h: rowH });
      curY += rowH;
    }
    var svgH = curY + 24;

    container.innerHTML =
      '<div class="diagram-shell">' +
        '<div class="diagram-pane">' +
          '<div class="diagram-toolbar">' +
            '<div class="diagram-toolbar-title">' +
              "<strong>" + esc(spec.title || "Sequence Flow") + "</strong>" +
              (spec.subtitle ? "<span>" + esc(spec.subtitle) + "</span>" : "") +
            "</div>" +
            '<div class="diagram-toolbar-actions">' +
              '<button type="button" class="btn btn-sm" data-sq-prev>&larr; Prev</button>' +
              '<button type="button" class="btn btn-sm" data-sq-next>Next &rarr;</button>' +
            "</div>" +
          "</div>" +
          '<div class="diagram-canvas" data-sq-canvas></div>' +
          '<div class="diagram-legend">' +
            '<span class="legend-item">Click any message row or use Prev/Next to step through the wire sequence.</span>' +
          "</div>" +
        "</div>" +
        '<div class="inspector-pane" aria-live="polite">' +
          '<div class="insp-head">' +
            '<span class="insp-head-label" data-sq-insp-step>Sequence Step</span>' +
            '<span class="tag tag-neutral" data-sq-insp-badge>Select a step</span>' +
          "</div>" +
          '<div class="insp-body" data-sq-insp-body>' +
            '<div class="insp-empty">Click any message arrow to inspect subjects, payload fields, guards, effects, risks, and exact source citations.</div>' +
          "</div>" +
        "</div>" +
      "</div>";

    var canvas = container.querySelector("[data-sq-canvas]");
    var inspStep = container.querySelector("[data-sq-insp-step]");
    var inspBadge = container.querySelector("[data-sq-insp-badge]");
    var inspBody = container.querySelector("[data-sq-insp-body]");
    var prevBtn = container.querySelector("[data-sq-prev]");
    var nextBtn = container.querySelector("[data-sq-next]");

    var svg = svgEl("svg", {
      class: "diagram-svg",
      viewBox: "0 0 " + svgW + " " + svgH,
      role: "img",
      "aria-label": spec.title || "Interactive sequence diagram"
    });
    addArrowDefs(svg, uid);

    // Lifelines & Participant headers
    for (var i = 0; i < participants.length; i++) {
      var part = participants[i];
      var cx = pX[part.id];
      svg.appendChild(svgEl("line", {
        class: "seq-lifeline",
        x1: cx, y1: headerY + headerH, x2: cx, y2: svgH - 12
      }));
      var pw = Math.min(colW - 14, 152);
      var pg = svgEl("g", { class: "sg-node", "data-tone": part.tone || "neutral" });
      pg.appendChild(svgEl("rect", {
        class: "sg-node-box",
        x: cx - pw / 2, y: headerY, width: pw, height: headerH, rx: 6
      }));
      pg.appendChild(svgEl("text", {
        class: "sg-node-title",
        x: cx, y: part.sublabel ? headerY + 19 : headerY + 26,
        "text-anchor": "middle"
      }, part.label));
      if (part.sublabel) {
        pg.appendChild(svgEl("text", {
          class: "sg-node-sub",
          x: cx, y: headerY + 34,
          "text-anchor": "middle"
        }, part.sublabel));
      }
      svg.appendChild(pg);
    }

    // Message rows
    var rowEls = [];
    for (var ri = 0; ri < rowLayouts.length; ri++) {
      var rl = rowLayouts[ri];
      var m = rl.msg;
      if (rl.groupY !== null) {
        svg.appendChild(svgEl("rect", {
          class: "seq-phase-bg",
          x: 12, y: rl.groupY, width: svgW - 24, height: 20, rx: 4
        }));
        svg.appendChild(svgEl("text", {
          class: "seq-phase-txt",
          x: 20, y: rl.groupY + 13.5
        }, m.group));
      }

      var x1 = pX[m.from] !== undefined ? pX[m.from] : padX;
      var x2 = pX[m.to] !== undefined ? pX[m.to] : padX + colW;
      var arrowY = rl.y + 22;

      var rg = svgEl("g", {
        class: "seq-row",
        "data-seq-idx": ri,
        tabindex: "0",
        role: "button",
        "aria-label": "Step " + (ri + 1) + ": " + m.label
      });

      rg.appendChild(svgEl("rect", {
        class: "seq-row-band",
        x: 8, y: rl.y, width: svgW - 16, height: rl.h, rx: 4
      }));

      rg.appendChild(svgEl("text", {
        class: "seq-step-num",
        x: 16, y: arrowY + 3.5
      }, String(ri + 1).padStart(2, "0")));

      var toneKey = TONES.indexOf(m.tone) >= 0 ? m.tone : "neutral";
      var stroke = toneStrokeColor(toneKey);
      var pathD;
      if (m.from === m.to) {
        pathD = "M " + x1 + " " + (arrowY - 4) + " L " + (x1 + 42) + " " + (arrowY - 4) + " L " + (x1 + 42) + " " + (arrowY + 14) + " L " + (x1 + 4) + " " + (arrowY + 14);
      } else {
        var dir = x2 > x1 ? 1 : -1;
        pathD = "M " + x1 + " " + arrowY + " L " + (x2 - dir * 5) + " " + arrowY;
      }

      var mPath = svgEl("path", {
        d: pathD,
        fill: "none",
        stroke: stroke,
        "stroke-width": 1.6,
        "stroke-dasharray": m.dashed ? "5 3.5" : null,
        "marker-end": "url(#" + uid + "-arrow-" + toneKey + ")"
      });
      rg.appendChild(mPath);

      var lblX = m.from === m.to ? x1 + 48 : (x1 + x2) / 2;
      var anchor = m.from === m.to ? "start" : "middle";
      rg.appendChild(svgEl("text", {
        class: "sg-edge-label",
        x: lblX, y: m.from === m.to ? arrowY + 4 : arrowY - 6,
        "text-anchor": anchor
      }, m.label));

      if (m.sublabel) {
        rg.appendChild(svgEl("text", {
          class: "sg-node-sub",
          x: lblX, y: m.from === m.to ? arrowY + 18 : arrowY + 14,
          "text-anchor": anchor
        }, m.sublabel));
      }

      svg.appendChild(rg);
      rowEls.push({ g: rg, path: mPath, msg: m, toneKey: toneKey });
    }
    canvas.appendChild(svg);

    var currentIdx = -1;

    function selectIndex(idx) {
      if (idx < 0 || idx >= rowEls.length) return;
      currentIdx = idx;
      for (var i = 0; i < rowEls.length; i++) {
        var isSel = i === idx;
        rowEls[i].g.classList.toggle("selected", isSel);
        rowEls[i].path.setAttribute("stroke", isSel ? "var(--brand-accent)" : toneStrokeColor(rowEls[i].toneKey));
        rowEls[i].path.setAttribute("stroke-width", isSel ? "2.4" : "1.6");
        rowEls[i].path.setAttribute("marker-end", "url(#" + uid + "-arrow-" + (isSel ? "selected" : rowEls[i].toneKey) + ")");
      }
      if (prevBtn) prevBtn.disabled = idx <= 0;
      if (nextBtn) nextBtn.disabled = idx >= rowEls.length - 1;

      var m = rowEls[idx].msg;
      var det = m.details || {};
      inspStep.textContent = "Step " + (idx + 1) + " of " + rowEls.length;
      inspBadge.className = "tag " + toneTagClass(m.tone);
      inspBadge.innerHTML = '<span class="dot ' + toneDotClass(m.tone) + '"></span>' + esc(det.plane || m.tone);

      var html = '<div class="insp-title">' + esc(m.label) + "</div>";
      html += '<div class="insp-summary"><code>' + esc(m.from) + "</code> &rarr; <code>" + esc(m.to) + "</code>" +
        (det.subject ? ' on <code>' + esc(det.subject) + "</code>" : "") + "</div>";
      if (det.summary) html += '<div class="insp-summary">' + esc(det.summary) + "</div>";
      if (det.payload) {
        html += '<div class="insp-block"><div class="insp-block-label">Payload / Fields</div><pre class="code-block">' + esc(det.payload) + "</pre></div>";
      }
      if (det.guards && det.guards.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Guards & Checks</div><ul class="insp-list">';
        for (var g = 0; g < det.guards.length; g++) html += "<li>" + esc(det.guards[g]) + "</li>";
        html += "</ul></div>";
      }
      if (det.effects && det.effects.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Side Effects</div><div class="insp-jump-list">';
        for (var ef = 0; ef < det.effects.length; ef++) html += '<span class="tag tag-working">' + esc(det.effects[ef]) + "</span>";
        html += "</div></div>";
      }
      if (det.risks && det.risks.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Audit Risks</div>';
        for (var r = 0; r < det.risks.length; r++) {
          html += '<div class="callout callout-wrong" style="margin-bottom:6px;padding:8px 10px;font-size:12px;"><span class="dot dot-wrong callout-dot"></span><div class="callout-body">' + esc(det.risks[r]) + "</div></div>";
        }
        html += "</div>";
      }
      if (det.citations && det.citations.length) {
        html += '<div class="insp-block"><div class="insp-block-label">Source Citations (click to copy)</div>' + renderCitationsHtml(det.citations) + "</div>";
      }
      inspBody.innerHTML = html;
    }

    svg.addEventListener("click", function (e) {
      var row = e.target.closest ? e.target.closest(".seq-row") : null;
      if (row) selectIndex(parseInt(row.getAttribute("data-seq-idx"), 10));
    });

    svg.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" && e.key !== " ") return;
      var row = e.target.closest ? e.target.closest(".seq-row") : null;
      if (row) { e.preventDefault(); selectIndex(parseInt(row.getAttribute("data-seq-idx"), 10)); }
    });

    if (prevBtn) prevBtn.addEventListener("click", function () { selectIndex(Math.max(0, currentIdx - 1)); });
    if (nextBtn) nextBtn.addEventListener("click", function () { selectIndex(Math.min(rowEls.length - 1, currentIdx + 1)); });

    if (spec.initialSelection) {
      for (var si = 0; si < messages.length; si++) {
        if (messages[si].id === spec.initialSelection) { selectIndex(si); break; }
      }
    } else if (messages.length) {
      selectIndex(0);
    }

    return { selectIndex: selectIndex };
  }

  /* ========================================================================
     3. Interactive Trace Scenario Stepper: mountStepper(el, specOrSteps)
     ======================================================================== */

  function mountStepper(elOrSelector, specOrSteps) {
    var container = resolveEl(elOrSelector);
    if (!container || !specOrSteps) return null;
    var spec = Array.isArray(specOrSteps) ? { title: "Trace Scenario", steps: specOrSteps } : specOrSteps;
    var steps = spec.steps || [];
    if (!steps.length) return null;

    var cur = 0;

    container.innerHTML =
      '<div class="stepper">' +
        '<div class="stepper-head">' +
          "<div>" +
            '<div class="stepper-title">' + esc(spec.title || "Trace Scenario") + "</div>" +
            (spec.subtitle ? '<div class="stepper-sub">' + esc(spec.subtitle) + "</div>" : "") +
          "</div>" +
          '<div class="stepper-controls">' +
            '<button type="button" class="btn btn-sm" data-st-prev>&larr; Prev</button>' +
            '<span class="stepper-counter" data-st-counter></span>' +
            '<button type="button" class="btn btn-sm" data-st-next>Next &rarr;</button>' +
            '<button type="button" class="btn btn-sm" data-st-reset>Reset</button>' +
          "</div>" +
        "</div>" +
        '<div class="stepper-rail" data-st-rail></div>' +
        '<div class="stepper-body" data-st-body aria-live="polite"></div>' +
      "</div>";

    var rail = container.querySelector("[data-st-rail]");
    var body = container.querySelector("[data-st-body]");
    var counter = container.querySelector("[data-st-counter]");
    var prevBtn = container.querySelector("[data-st-prev]");
    var nextBtn = container.querySelector("[data-st-next]");
    var resetBtn = container.querySelector("[data-st-reset]");

    var railHtml = "";
    for (var i = 0; i < steps.length; i++) {
      var st = steps[i];
      railHtml +=
        '<button type="button" class="stepper-step-btn" data-st-idx="' + i + '">' +
          '<span class="dot ' + toneDotClass(st.tone || "neutral") + '"></span>' +
          "<span>" + (i + 1) + ". " + esc(st.shortTitle || st.title || "Step " + (i + 1)) + "</span>" +
        "</button>";
    }
    rail.innerHTML = railHtml;

    function render(idx) {
      cur = Math.max(0, Math.min(steps.length - 1, idx));
      var st = steps[cur];
      counter.textContent = "Step " + (cur + 1) + " / " + steps.length;
      prevBtn.disabled = cur === 0;
      nextBtn.disabled = cur === steps.length - 1;

      var btns = rail.querySelectorAll("[data-st-idx]");
      for (var b = 0; b < btns.length; b++) {
        btns[b].classList.toggle("active", b === cur);
      }

      var left = "<div>";
      left += '<div class="stepper-meta">';
      if (st.subsystem) left += '<span class="tag tag-neutral">' + esc(st.subsystem) + "</span>";
      if (st.transition) left += '<span class="tag ' + toneTagClass(st.tone || "working") + '">' + esc(st.transition) + "</span>";
      if (st.event) left += '<span class="tag tag-accent">' + esc(st.event) + "</span>";
      left += "</div>";
      left += '<div class="stepper-step-title">' + esc(st.title || "Step " + (cur + 1)) + "</div>";
      if (st.body) left += '<p style="font-size:13.5px;color:var(--soft);line-height:1.55;">' + esc(st.body) + "</p>";
      if (st.risk) {
        left +=
          '<div class="callout callout-wrong" style="margin-top:10px;">' +
            '<span class="dot dot-wrong callout-dot"></span>' +
            '<div class="callout-body"><div class="callout-title">Audit Hazard Triggered</div>' + esc(st.risk) + "</div>" +
          "</div>";
      }
      if (st.citations && st.citations.length) {
        left += '<div style="margin-top:12px;">' + renderCitationsHtml(st.citations) + "</div>";
      }
      left += "</div>";

      var right = "<div>";
      if (st.snapshot || st.code) {
        right += '<div class="insp-block-label" style="margin-bottom:6px;">' + esc(st.codeLabel || "State / Wire Snapshot") + "</div>";
        right += '<pre class="code-block">' + esc(st.snapshot || st.code) + "</pre>";
      } else {
        right += '<div class="callout callout-working"><span class="dot dot-working callout-dot"></span><div class="callout-body"><div class="callout-title">Step Summary</div>No state delta recorded on this step.</div></div>';
      }
      right += "</div>";

      body.innerHTML = left + right;
    }

    rail.addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-st-idx]") : null;
      if (btn) render(parseInt(btn.getAttribute("data-st-idx"), 10));
    });
    prevBtn.addEventListener("click", function () { render(cur - 1); });
    nextBtn.addEventListener("click", function () { render(cur + 1); });
    resetBtn.addEventListener("click", function () { render(0); });

    render(0);
    return { goTo: render };
  }

  /* ========================================================================
     4. Declarative Filterable Tables, Filterable Lists & Tabs
     ======================================================================== */

  function bindFilterContainer(root, itemSelector, countSelector, isTable) {
    if (typeof root._smApplyFilter === "function") {
      root._smApplyFilter();
      return;
    }

    var searchInput = root.querySelector("[data-table-search]");
    var countEl = root.querySelector(countSelector);
    var groups = Array.prototype.slice.call(root.querySelectorAll("[data-filter-group]"));

    var activeFilters = {};
    for (var gi = 0; gi < groups.length; gi++) {
      var gKey = groups[gi].getAttribute("data-filter-group");
      var initActive = groups[gi].querySelector(".chip-btn.active");
      activeFilters[gKey] = initActive ? initActive.getAttribute("data-filter-value") : "all";
    }

    var emptyEl = root.querySelector("[data-filter-empty]");

    function applyFilter() {
      var items = Array.prototype.slice.call(root.querySelectorAll(itemSelector));
      var q = searchInput ? searchInput.value.trim().toLowerCase() : "";
      var visible = 0;

      for (var i = 0; i < items.length; i++) {
        var item = items[i];
        var match = true;

        for (var fk in activeFilters) {
          var want = activeFilters[fk];
          if (want && want !== "all") {
            var rawVal = (item.getAttribute("data-" + fk) || "").toLowerCase();
            var tokens = rawVal.split(/\s+/).filter(Boolean);
            if (tokens.indexOf(want.toLowerCase()) === -1) {
              match = false;
              break;
            }
          }
        }

        if (match && q) {
          var hay = (item.getAttribute("data-search") || item.textContent || "").toLowerCase();
          if (hay.indexOf(q) === -1) match = false;
        }

        item.classList.toggle("is-hidden", !match);
        if (match) visible++;
      }

      if (countEl) {
        countEl.textContent = "Showing " + visible + " of " + items.length;
      }
      if (emptyEl) {
        emptyEl.style.display = visible === 0 && items.length > 0 ? "" : "none";
      } else if (isTable && visible === 0 && items.length > 0) {
        var tbody = root.querySelector("tbody");
        if (tbody && !tbody.querySelector(".empty-filter-row")) {
          var cols = root.querySelectorAll("thead th").length || 1;
          var tr = document.createElement("tr");
          tr.className = "empty-filter-row";
          tr.innerHTML = '<td colspan="' + cols + '">No matching rows. Clear the search query or switch filters to see all entries.</td>';
          tbody.appendChild(tr);
        }
      } else if (isTable && (visible > 0 || items.length === 0)) {
        var staleEmpty = root.querySelector(".empty-filter-row");
        if (staleEmpty) staleEmpty.parentNode.removeChild(staleEmpty);
      }
    }

    root._smApplyFilter = applyFilter;

    if (searchInput) searchInput.addEventListener("input", applyFilter);

    for (var g = 0; g < groups.length; g++) {
      (function (grp) {
        var key = grp.getAttribute("data-filter-group");
        grp.addEventListener("click", function (e) {
          var btn = e.target.closest ? e.target.closest("[data-filter-value]") : null;
          if (!btn) return;
          var val = btn.getAttribute("data-filter-value");
          activeFilters[key] = val;
          var siblings = grp.querySelectorAll("[data-filter-value]");
          for (var s = 0; s < siblings.length; s++) {
            siblings[s].classList.toggle("active", siblings[s] === btn);
            siblings[s].setAttribute("aria-pressed", siblings[s] === btn ? "true" : "false");
          }
          applyFilter();
        });
      })(groups[g]);
    }

    applyFilter();
  }

  function initTabs(root) {
    var tabContainers = (root || document).querySelectorAll("[data-tabs]");
    for (var i = 0; i < tabContainers.length; i++) {
      var tc = tabContainers[i];
      if (tc.getAttribute("data-tabs-bound")) continue;
      tc.setAttribute("data-tabs-bound", "true");

      (function (container) {
        var buttons = Array.prototype.slice.call(container.querySelectorAll(":scope > .tabs-bar [data-tab-btn]"));
        var panels = Array.prototype.slice.call(container.querySelectorAll(":scope > [data-tab-panel]"));

        function activate(id) {
          for (var b = 0; b < buttons.length; b++) {
            var isAct = buttons[b].getAttribute("data-tab-btn") === id;
            buttons[b].classList.toggle("active", isAct);
            buttons[b].setAttribute("aria-selected", isAct ? "true" : "false");
          }
          for (var p = 0; p < panels.length; p++) {
            var pAct = panels[p].getAttribute("data-tab-panel") === id;
            panels[p].classList.toggle("active", pAct);
          }
        }

        container.addEventListener("click", function (e) {
          var btn = e.target.closest ? e.target.closest("[data-tab-btn]") : null;
          if (!btn || buttons.indexOf(btn) === -1) return;
          activate(btn.getAttribute("data-tab-btn"));
        });
      })(tc);
    }
  }

  function initDeclarative(root) {
    var scope = root || document;
    var tables = scope.querySelectorAll("[data-filter-table]");
    for (var i = 0; i < tables.length; i++) {
      bindFilterContainer(tables[i], "tbody tr:not(.empty-filter-row)", "[data-table-count]", true);
    }
    var lists = scope.querySelectorAll("[data-filter-list]");
    for (var j = 0; j < lists.length; j++) {
      bindFilterContainer(lists[j], "[data-filter-item]", "[data-list-count]", false);
    }
    initTabs(scope);
  }

  function autoBoot() {
    initShell();
    initDeclarative();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", autoBoot);
  } else {
    autoBoot();
  }

  global.ThermiteDiagrams = {
    PAGES: PAGES,
    applyTheme: applyTheme,
    toggleTheme: toggleTheme,
    initShell: initShell,
    initDeclarative: initDeclarative,
    mountStateGraph: mountStateGraph,
    mountSequence: mountSequence,
    mountStepper: mountStepper,
    copyCitation: copyCitation,
    toast: showToast
  };
})(window);
