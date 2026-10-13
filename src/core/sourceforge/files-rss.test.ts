// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it } from 'vitest'
import {
  SOURCEFORGE_RSS_MAX_FIELD_LENGTH,
  SOURCEFORGE_RSS_MAX_INPUT_LENGTH,
  SOURCEFORGE_RSS_MAX_ITEMS,
  parseSourceforgeRss
} from './files-rss'

/** A representative SourceForge Files RSS item (fields modelled on the real feed). */
const ITEM = `<item>
  <title>/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz</title>
  <link>https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz/download</link>
  <description>/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz</description>
  <pubDate>Mon, 05 Oct 2026 16:50:14 UT</pubDate>
  <files:sf-file-id>12345678</files:sf-file-id>
  <media:content url="https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz/download" filesize="4608872" type="application/x-xz" medium="document"/>
  <media:hash algo="md5">d41d8cd98f00b204e9800998ecf8427e</media:hash>
</item>`

function feed(...items: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:files="http://sourceforge.net/api/file/">
  <channel>
    <title>cudatext files</title>
${items.join('\n')}
  </channel>
</rss>`
}

describe('parseSourceforgeRss — representative item', () => {
  it('extracts title, link, size, contentType and pubDate', () => {
    const items = parseSourceforgeRss(feed(ITEM))

    expect(items).toHaveLength(1)
    expect(items[0]).toEqual({
      title: '/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz',
      link: 'https://sourceforge.net/projects/cudatext/files/release/1.237.1.1/cudatext-linux-qt6-amd64-1.237.1.1.tar.xz/download',
      size: 4608872,
      contentType: 'application/x-xz',
      publishedAt: new Date('2026-10-05T16:50:14.000Z')
    })
  })

  it('parses items in feed order', () => {
    const items = parseSourceforgeRss(feed(ITEM, ITEM))
    expect(items).toHaveLength(2)
    expect(items[0].title).toBe(items[1].title)
  })
})

describe('parseSourceforgeRss — missing and malformed fields', () => {
  it('falls back to media:content@url when <link> is absent', () => {
    const xml = feed(
      `<item><title>a.tar.xz</title><media:content url="https://sourceforge.net/projects/p/files/a.tar.xz/download" filesize="12" type="application/x-xz"/></item>`
    )
    const [item] = parseSourceforgeRss(xml)
    expect(item.link).toBe('https://sourceforge.net/projects/p/files/a.tar.xz/download')
    expect(item.size).toBe(12)
  })

  it('returns null size/contentType/pubDate when the tags are absent', () => {
    const [item] = parseSourceforgeRss(feed('<item><title>bare.tar.xz</title><link>u</link></item>'))
    expect(item).toEqual({
      title: 'bare.tar.xz',
      link: 'u',
      size: null,
      contentType: null,
      publishedAt: null
    })
  })

  it('returns null for a non-numeric filesize and an unparseable pubDate', () => {
    const xml = feed(
      '<item><title>t</title><link>u</link><pubDate>not a date</pubDate><media:content filesize="huge" type=""/></item>'
    )
    const [item] = parseSourceforgeRss(xml)
    expect(item.size).toBeNull()
    expect(item.contentType).toBeNull()
    expect(item.publishedAt).toBeNull()
  })

  it('skips an item that carries neither a title nor a link', () => {
    const xml = feed('<item></item>', '<item><description>only</description></item>', ITEM)
    const items = parseSourceforgeRss(xml)
    expect(items).toHaveLength(1)
    expect(items[0].size).toBe(4608872)
  })

  it('ignores attributes from unrelated tags', () => {
    const xml = feed(
      '<item><title>t</title><link>u</link><enclosure url="https://example.com/x" length="9" type="text/plain"/></item>'
    )
    const [item] = parseSourceforgeRss(xml)
    expect(item.link).toBe('u')
    expect(item.size).toBeNull()
    expect(item.contentType).toBeNull()
  })
})

describe('parseSourceforgeRss — entities and whitespace', () => {
  it('decodes predefined and numeric entities in text and attributes', () => {
    const xml = feed(
      '<item><title>a &amp; b &#38; c</title><link>https://example.com/?a=1&amp;b=2</link><media:content url="https://example.com/f?a=1&amp;b=2"/></item>'
    )
    const [item] = parseSourceforgeRss(xml)
    expect(item.title).toBe('a & b & c')
    expect(item.link).toBe('https://example.com/?a=1&b=2')
  })

  it('leaves an unknown named entity untouched (no DTD expansion)', () => {
    const xml = feed('<item><title>&lol; &bogus;</title><link>u</link></item>')
    const [item] = parseSourceforgeRss(xml)
    expect(item.title).toBe('&lol; &bogus;')
  })

  it('unwraps a CDATA title and trims surrounding whitespace', () => {
    const xml = feed('<item><title>\n  <![CDATA[  spaced name.tar.gz  ]]>  \n</title><link>  u  </link></item>')
    const [item] = parseSourceforgeRss(xml)
    expect(item.title).toBe('spaced name.tar.gz')
    expect(item.link).toBe('u')
  })

  it('caps an over-long field to the hard limit', () => {
    const long = 'x'.repeat(SOURCEFORGE_RSS_MAX_FIELD_LENGTH + 500)
    const xml = feed(`<item><title>${long}</title><link>u</link></item>`)
    const [item] = parseSourceforgeRss(xml)
    expect(item.title).toHaveLength(SOURCEFORGE_RSS_MAX_FIELD_LENGTH)
  })
})

describe('parseSourceforgeRss — bounds and robustness', () => {
  it('caps the number of items at the hard limit', () => {
    const many = Array.from({ length: SOURCEFORGE_RSS_MAX_ITEMS + 50 }, () => ITEM)
    const items = parseSourceforgeRss(feed(...many))
    expect(items).toHaveLength(SOURCEFORGE_RSS_MAX_ITEMS)
  })

  it('rejects an oversized document', () => {
    const oversized = feed(ITEM) + 'x'.repeat(SOURCEFORGE_RSS_MAX_INPUT_LENGTH)
    expect(oversized.length).toBeGreaterThan(SOURCEFORGE_RSS_MAX_INPUT_LENGTH)
    expect(parseSourceforgeRss(oversized)).toEqual([])
  })

  it('returns [] for empty, malformed or arbitrary input without throwing', () => {
    const inputs = [
      '',
      '   ',
      'not xml at all',
      '<rss><channel></channel></rss>',
      '<item>unclosed item',
      '<item><title>t</title></item>',
      '\u0000\u0001\u0002 <item> </item>',
      '<!DOCTYPE rss [ <!ENTITY lol "lol"> ]><item><title>&lol;</title><link>u</link></item>'
    ]
    for (const input of inputs) {
      expect(() => parseSourceforgeRss(input)).not.toThrow()
    }
    expect(parseSourceforgeRss('')).toEqual([])
    expect(parseSourceforgeRss('<rss><channel></channel></rss>')).toEqual([])
  })

  it('does not expand a DTD entity chain', () => {
    const xml =
      '<!DOCTYPE rss [ <!ENTITY a "aaaa"> <!ENTITY b "&a;&a;"> ]><item><title>&b;</title><link>u</link></item>'
    const [item] = parseSourceforgeRss(xml)
    expect(item.title).toBe('&b;')
  })
})
