// @ts-check
// Expressive Code plugin that replaces ```mermaid blocks with a clean semantic container
// for client-side Mermaid rendering while leaving canonical .md exports and llms-full.txt untouched.

/** @param {string} source */
function createMermaidHast(source) {
  return {
    type: "element",
    tagName: "div",
    properties: {
      className: ["thermite-mermaid"],
      "data-mermaid": "",
    },
    children: [
      {
        type: "element",
        tagName: "pre",
        properties: {
          className: ["thermite-mermaid-source"],
          "data-language": "mermaid",
        },
        children: [
          {
            type: "element",
            tagName: "code",
            properties: {
              className: ["language-mermaid"],
            },
            children: [{ type: "text", value: source }],
          },
        ],
      },
    ],
  };
}

/** @param {string | undefined} language */
function isMermaidLanguage(language) {
  return typeof language === "string" && language.trim().toLowerCase() === "mermaid";
}

export function expressiveCodeMermaid() {
  return {
    name: "thermite-mermaid",
    hooks: {
      /** @param {{ codeBlock: { language?: string; code: string }; renderData: { blockAst: unknown } }} context */
      postprocessRenderedBlock(context) {
        if (!isMermaidLanguage(context.codeBlock.language)) return;
        context.renderData.blockAst = createMermaidHast(context.codeBlock.code);
      },
      /** @param {{ renderedGroupContents: ReadonlyArray<{ codeBlock: { language?: string; code: string } }>; renderData: { groupAst: unknown } }} context */
      postprocessRenderedBlockGroup(context) {
        if (context.renderedGroupContents.length !== 1) return;
        const only = context.renderedGroupContents[0];
        if (!only || !isMermaidLanguage(only.codeBlock.language)) return;
        context.renderData.groupAst = createMermaidHast(only.codeBlock.code);
      },
    },
  };
}
