// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * A bounded, framework-free parser for the SourceForge Files RSS feed.
 *
 * This module is part of the framework-free core: it imports nothing from
 * Electron, Node.js or the DOM. It does not use a general-purpose XML parser —
 * the project has no XML dependency (see `package.json`), and adding one for a
 * feed this narrow would introduce a large new attack surface for no benefit.
 * Instead it scans the feed with a small, deliberately bounded regex tokenizer.
 *
 * The feed is untrusted remote input, so every bound is hard: input larger than
 * {@link SOURCEFORGE_RSS_MAX_INPUT_LENGTH} is rejected outright, at most
 * {@link SOURCEFORGE_RSS_MAX_ITEMS} entries are read, and every extracted field
 * is truncated to {@link SOURCEFORGE_RSS_MAX_FIELD_LENGTH}. Only the five
 * predefined XML entities (plus bounded numeric character references) are ever
 * expanded, so a "billion laughs" style DTD cannot exhaust memory. Malformed or
 * empty input yields an empty list; the function never throws.
 *
 * The download URL a feed item carries may be a short-lived SourceForge URL
 * (its `ts`/`st` tokens expire); callers must re-resolve it from a fresh fetch
 * rather than persisting it.
 */

/** One file entry from a SourceForge Files RSS feed. */
export interface SourceforgeRssItem {
  /** The project-relative path shown as the item title, e.g. `/release/1.2/app-linux.tar.xz`. */
  readonly title: string
  /** The download-page URL (`<link>`, falling back to `media:content@url`). */
  readonly link: string
  /** The artifact size in bytes (`media:content@filesize`), or `null`. */
  readonly size: number | null
  /** The artifact MIME type (`media:content@type`), or `null`. */
  readonly contentType: string | null
  /** The publication date parsed from `<pubDate>` (RFC-822), or `null`. */
  readonly publishedAt: Date | null
}

/** Hard cap on the raw feed size, in characters. Larger input yields `[]`. */
export const SOURCEFORGE_RSS_MAX_INPUT_LENGTH = 1_000_000

/** Hard cap on the number of `<item>` entries parsed from one feed. */
export const SOURCEFORGE_RSS_MAX_ITEMS = 200

/** Hard cap on the length of any single extracted field, in characters. */
export const SOURCEFORGE_RSS_MAX_FIELD_LENGTH = 2_048

/** Matches one `<item>…</item>` block, capturing its inner XML. */
const ITEM_PATTERN = /<item\b[^>]*>([\s\S]*?)<\/item>/gi

/** Matches a `name="value"` or `name='value'` attribute. */
const ATTRIBUTE_PATTERN = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

/** Matches a value wrapped in a single CDATA section. */
const CDATA_PATTERN = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/

/**
 * Parses a SourceForge Files RSS document into a bounded list of file entries.
 *
 * Returns `[]` for an empty, oversized or malformed document. Never throws: any
 * byte sequence is a valid input, and anything that cannot be understood is
 * simply skipped.
 */
export function parseSourceforgeRss(body: string): SourceforgeRssItem[] {
  if (typeof body !== 'string' || body.length === 0) return []
  if (body.length > SOURCEFORGE_RSS_MAX_INPUT_LENGTH) return []

  const items: SourceforgeRssItem[] = []
  const pattern = new RegExp(ITEM_PATTERN.source, ITEM_PATTERN.flags)
  let match = pattern.exec(body)
  while (match !== null && items.length < SOURCEFORGE_RSS_MAX_ITEMS) {
    const item = parseItem(match[1])
    if (item !== null) items.push(item)
    match = pattern.exec(body)
  }
  return items
}

/** Parses one `<item>` block, or `null` when it carries neither a title nor a link. */
function parseItem(block: string): SourceforgeRssItem | null {
  const media = extractMediaAttributes(block)

  const title = cap(extractElement(block, 'title') ?? '')
  const linkText = cap(extractElement(block, 'link') ?? '')
  const mediaUrl = media === null ? '' : cap(readAttribute(media, 'url') ?? '')
  const link = linkText.length > 0 ? linkText : mediaUrl

  if (title.length === 0 && link.length === 0) return null

  const contentType = media === null ? null : readAttribute(media, 'type')

  return {
    title,
    link,
    size: parseSize(media === null ? null : readAttribute(media, 'filesize')),
    contentType: contentType !== null && contentType.length > 0 ? cap(contentType) : null,
    publishedAt: parsePublishedAt(extractElement(block, 'pubDate'))
  }
}

/** Returns the attribute string of the item's `media:content` start tag, or `null`. */
function extractMediaAttributes(block: string): string | null {
  const match = /<media:content\b([^>]*)>/i.exec(block)
  return match === null ? null : match[1]
}

/** Extracts a single element's decoded, trimmed inner text, or `null` when absent. */
function extractElement(block: string, tag: string): string | null {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block)
  if (match === null) return null
  const cdata = CDATA_PATTERN.exec(match[1])
  return decodeEntities(cdata === null ? match[1] : cdata[1]).trim()
}

/** Reads one decoded, trimmed attribute from a start tag's attribute string. */
function readAttribute(attributes: string, name: string): string | null {
  const pattern = new RegExp(ATTRIBUTE_PATTERN.source, ATTRIBUTE_PATTERN.flags)
  let match = pattern.exec(attributes)
  while (match !== null) {
    if (match[1].toLowerCase() === name) {
      return decodeEntities(match[2] ?? match[3] ?? '').trim()
    }
    match = pattern.exec(attributes)
  }
  return null
}

/**
 * Decodes the five predefined XML entities and numeric character references.
 *
 * Any other named entity is left untouched — the parser never reads a DTD, so
 * custom or recursive entity definitions cannot be expanded.
 */
function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9A-Fa-f]+|[A-Za-z]+);/g, (entity, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return entity
      try {
        return String.fromCodePoint(code)
      } catch {
        return entity
      }
    }
    switch (body) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default:
        return entity
    }
  })
}

/** Truncates a field to the hard per-field cap. */
function cap(value: string): string {
  return value.length > SOURCEFORGE_RSS_MAX_FIELD_LENGTH
    ? value.slice(0, SOURCEFORGE_RSS_MAX_FIELD_LENGTH)
    : value
}

/** Parses a non-negative integer byte size, or `null` when it is not one. */
function parseSize(raw: string | null): number | null {
  if (raw === null || raw.length === 0) return null
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : null
}

/** Parses an RFC-822 `<pubDate>` into a `Date`, or `null` when unparseable. */
function parsePublishedAt(raw: string | null): Date | null {
  if (raw === null || raw.length === 0) return null
  const parsed = new Date(raw)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}
