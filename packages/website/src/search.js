// Pagefind indexes both the product pages and Starlight after Astro renders them.
// Classify URLs into clear section badges and weight Docs/Guides ahead of verbose API endpoints
// unless the query explicitly targets an API action or path.
function classifyResult(url, title, query) {
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  const q = query.trim().toLowerCase();
  const titleLower = (title || "").toLowerCase();
  const isApiLikeQuery =
    q.includes(".") || q.includes("_") || q.startsWith("/v1/") || q.startsWith("v1/");

  if (path.startsWith("/docs/tutorials/")) return { badge: "Tutorial", weight: 1.35 };
  if (path.startsWith("/docs/how-to/")) return { badge: "How-to", weight: 1.3 };
  if (path.startsWith("/docs/explanation/")) return { badge: "Explanation", weight: 1.24 };
  if (path.startsWith("/docs/reference/")) return { badge: "Reference", weight: 1.2 };
  if (path.startsWith("/docs/")) return { badge: "Docs", weight: 1.22 };
  if (path.startsWith("/examples/") || path.startsWith("/studies/")) {
    return { badge: "Examples", weight: 1.1 };
  }
  if (path.startsWith("/plugins/")) return { badge: "Plugins", weight: 1.08 };
  if (path === "/api/" || path === "/api/authentication-and-protocols/" || path === "/api/cli/") {
    return { badge: "API", weight: isApiLikeQuery ? 1.25 : 0.96 };
  }
  if (path.startsWith("/api/")) {
    const exactAction = q.length >= 3 && (titleLower === q || titleLower.includes(q));
    return { badge: "API Endpoint", weight: isApiLikeQuery || exactAction ? 1.4 : 0.7 };
  }
  return { badge: "Product", weight: 1.12 };
}

export function initSearch() {
  const dialog = document.querySelector("#search");
  const input = dialog.querySelector("input");
  const hits = dialog.querySelector("#hits");
  const path = "/pagefind/pagefind.js";
  let generation = 0;
  async function search() {
    const id = ++generation;
    const query = input.value.trim();
    if (!query) {
      hits.innerHTML =
        '<p>Search the site, docs and API reference.</p><a href="/docs/tutorials/install/">Install Thermite</a><a href="/docs/tutorials/first-campaign/">Your first campaign</a><a href="/api/">REST, MCP &amp; CLI API reference</a><a href="/examples/">Case studies and examples</a>';
      return;
    }
    try {
      const index = await import(/* @vite-ignore */ path);
      const { results } = await index.search(query);
      const rawMatches = await Promise.all(
        results.slice(0, 35).map(async (hit, idx) => ({
          data: await hit.data(),
          rawScore: typeof hit.score === "number" ? hit.score : Math.max(0.01, 1 - idx * 0.02),
        })),
      );
      if (id !== generation) return;
      const ranked = rawMatches
        .map(({ data, rawScore }) => {
          const title = data.meta.title || data.url;
          const { badge, weight } = classifyResult(data.url, title, query);
          return { data, title, badge, weightedScore: rawScore * weight };
        })
        .sort((a, b) => b.weightedScore - a.weightedScore)
        .slice(0, 20);

      const status = document.createElement("p");
      status.setAttribute("role", "status");
      status.textContent =
        results.length > 20 ? `Top 20 of ${results.length} results` : `${results.length} results`;
      hits.replaceChildren(status);
      for (const { data: result, title, badge } of ranked) {
        const link = document.createElement("a");
        link.href = result.url;
        const head = document.createElement("div");
        head.className = "hitHead";
        const heading = document.createElement("strong");
        heading.textContent = title;
        const pill = document.createElement("span");
        pill.className = "hitBadge";
        pill.textContent = badge;
        head.append(heading, pill);
        link.append(head);
        const excerpt = document.createElement("p");
        for (const piece of result.excerpt.split(/(<mark>.*?<\/mark>)/g)) {
          if (piece.startsWith("<mark>")) {
            const highlight = document.createElement("mark");
            highlight.textContent = piece.slice(6, -7);
            excerpt.append(highlight);
          } else excerpt.append(piece);
        }
        link.append(excerpt);
        hits.append(link);
      }
    } catch {
      if (id === generation)
        hits.innerHTML = '<p>Search is unavailable. <a href="/docs/">Browse the docs</a></p>';
    }
  }
  input.addEventListener("input", search);
  dialog.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      dialog.close();
      return;
    }
    if (e.key === "Enter" && e.target === input) hits.querySelector("a")?.click();
    if (!["ArrowDown", "ArrowUp"].includes(e.key)) return;
    e.preventDefault();
    const targets = [input, ...hits.querySelectorAll("a")];
    const n = targets.indexOf(document.activeElement) + (e.key === "ArrowDown" ? 1 : -1);
    targets[Math.max(0, Math.min(n, targets.length - 1))].focus();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog || event.target.closest("a")) dialog.close();
  });
  return () => {
    input.value = "";
    dialog.showModal();
    input.focus();
    void search();
  };
}
