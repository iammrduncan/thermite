/**
 * Pure Sans-I/O helpers for Thermy Inbox deep-link URLs and Need/Inbox item references.
 */

const INBOX_DEEP_LINK_RE = /(?:^|[#/])plugins\/inbox\?([^#]*)/i;

/**
 * Normalizes a user- or agent-supplied Inbox item / Need reference.
 *
 * Accepts either:
 * - a raw Need / Inbox item ID (e.g. `need_abc123` or `need:run_1:audit_hold:att_9`), or
 * - a pasted Inbox deep-link hash or full URL
 *   (e.g. `#/plugins/inbox?item=need_abc123` or `https://host/#/plugins/inbox?item=need%3A1`).
 */
export function normalizeInboxItemRef(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const match = INBOX_DEEP_LINK_RE.exec(trimmed);
  if (match) {
    const qs = match[1] ?? "";
    const params = new URLSearchParams(qs);
    return (params.get("item") ?? "").trim();
  }
  return trimmed;
}

/**
 * Builds the canonical hash route for an Inbox item deep-link.
 */
export function buildInboxItemHash(itemId: string): string {
  const trimmed = itemId.trim();
  if (!trimmed) return "#/plugins/inbox";
  return `#/plugins/inbox?item=${encodeURIComponent(trimmed)}`;
}
