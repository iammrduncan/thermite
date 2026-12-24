// Pagefind indexes both the product pages and Starlight after Astro renders them.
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
        '<p>Search the site, docs and API reference.</p><a href="/docs/tutorials/install/">Install Thermite</a><a href="/docs/tutorials/first-campaign/">Your first campaign</a><a href="/examples/">Case studies and examples</a>';
      return;
    }
    try {
      const index = await import(/* @vite-ignore */ path);
      const { results } = await index.search(query);
      const matches = await Promise.all(results.slice(0, 20).map((hit) => hit.data()));
      if (id !== generation) return;
      const status = document.createElement("p");
      status.setAttribute("role", "status");
      status.textContent =
        results.length > 20 ? `Top 20 of ${results.length} results` : `${results.length} results`;
      hits.replaceChildren(status);
      for (const result of matches) {
        const link = document.createElement("a");
        link.href = result.url;
        link.textContent = result.meta.title || result.url;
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
