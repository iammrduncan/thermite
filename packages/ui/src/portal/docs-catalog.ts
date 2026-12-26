import { PORTAL_DOCS } from "virtual:thermite-portal-docs";
import {
  buildDocHash,
  createDocLinkResolver,
  DEFAULT_DOC_SLUG,
  DOC_SECTION_ORDER,
  type DocHeading,
  type DocPage,
  type DocSectionId,
  extractHeadings,
  extractPictureBadge,
  type FlattenedSchemaField,
  flattenSchemaFields,
  indexDocPages,
  parseFrontmatter,
  parseMarkdownBlocks,
  type ResolvedDocLink,
  resolvePortalGroupMeta,
  resolvePortalScreenshotPath,
  searchPortalApiItems,
  slugifyHeading,
} from "./docs-helpers.ts";

export {
  buildDocHash,
  createDocLinkResolver,
  DEFAULT_DOC_SLUG,
  DOC_SECTION_ORDER,
  type DocHeading,
  type DocPage,
  type DocSectionId,
  extractHeadings,
  extractPictureBadge,
  type FlattenedSchemaField,
  flattenSchemaFields,
  parseFrontmatter,
  parseMarkdownBlocks,
  type ResolvedDocLink,
  resolvePortalGroupMeta,
  resolvePortalScreenshotPath,
  searchPortalApiItems,
  slugifyHeading,
};

export const DOC_PAGES: readonly DocPage[] = PORTAL_DOCS;

const DOC_INDEX = indexDocPages(DOC_PAGES);

export const DOC_SECTIONS: readonly DocSectionId[] = DOC_INDEX.sections;

export const DOC_BY_SLUG: ReadonlyMap<string, DocPage> = DOC_INDEX.bySlug;

export function getDocBySlug(slug: string): DocPage | undefined {
  return DOC_INDEX.bySlug.get(slug);
}

export function getDocOrDefault(slug: string): DocPage {
  return (
    DOC_INDEX.bySlug.get(slug) ??
    DOC_INDEX.bySlug.get(DEFAULT_DOC_SLUG) ??
    (DOC_PAGES[0] as DocPage)
  );
}

/**
 * Resolves a Markdown link relative to `currentRepoPath` into either an in-portal document
 * (`#/docs/<slug>`), a same-page heading anchor, another portal tab/action, an external HTTPS link,
 * or a non-navigating repository file path.
 */
export const resolveDocLink = createDocLinkResolver(DOC_PAGES);
