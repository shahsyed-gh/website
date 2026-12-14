// Bluesky rich text facet detection (links, mentions, hashtags).
// Ported from @atproto/api 0.16 (src/rich-text/detection.ts) so posts render
// identically after moving to @atcute/client, which has no built-in equivalent.
const tlds = require('tlds');

const MENTION_REGEX = /(^|\s|\()(@)([a-zA-Z0-9.-]+)(\b)/g;
const URL_REGEX = /(^|\s|\()((https?:\/\/[\S]+)|((?<domain>[a-z][a-z0-9]*(\.[a-z0-9]+)+)[\S]*))/gim;
const TRAILING_PUNCTUATION_REGEX = /\p{P}+$/gu;
// `️` emoji modifier; `­⁠ ​‌‍⃢` zero-width spaces
const TAG_REGEX = /(^|\s)[#＃]((?!️)[^\s­⁠ ​‌‍⃢]*[^\d\s\p{P}­⁠ ​‌‍⃢]+[^\s­⁠ ​‌‍⃢]*)?/gu;

const encoder = new TextEncoder();

// Facet indices are UTF-8 byte offsets, but JS strings are UTF-16
function utf8Index(text, utf16Index) {
  return encoder.encode(text.slice(0, utf16Index)).byteLength;
}

function isValidDomain(str) {
  return !!tlds.find((tld) => {
    const i = str.lastIndexOf(tld);
    if (i === -1) {
      return false;
    }
    return str.charAt(i - 1) === '.' && i === str.length - tld.length;
  });
}

// Detect facets without resolving mentions (mention features carry the handle in `did`)
function detectFacets(text) {
  let match;
  const facets = [];

  // mentions
  while ((match = MENTION_REGEX.exec(text))) {
    if (!isValidDomain(match[3]) && !match[3].endsWith('.test')) {
      continue; // probably not a handle
    }
    const start = text.indexOf(match[3], match.index) - 1;
    facets.push({
      $type: 'app.bsky.richtext.facet',
      index: {
        byteStart: utf8Index(text, start),
        byteEnd: utf8Index(text, start + match[3].length + 1),
      },
      features: [{ $type: 'app.bsky.richtext.facet#mention', did: match[3] }],
    });
  }

  // links
  while ((match = URL_REGEX.exec(text))) {
    let uri = match[2];
    if (!uri.startsWith('http')) {
      const domain = match.groups?.domain;
      if (!domain || !isValidDomain(domain)) {
        continue;
      }
      uri = `https://${uri}`;
    }
    const start = text.indexOf(match[2], match.index);
    const index = { start, end: start + match[2].length };
    // strip ending punctuation
    if (/[.,;:!?]$/.test(uri)) {
      uri = uri.slice(0, -1);
      index.end--;
    }
    if (/[)]$/.test(uri) && !uri.includes('(')) {
      uri = uri.slice(0, -1);
      index.end--;
    }
    facets.push({
      index: {
        byteStart: utf8Index(text, index.start),
        byteEnd: utf8Index(text, index.end),
      },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri }],
    });
  }

  // hashtags
  while ((match = TAG_REGEX.exec(text))) {
    const leading = match[1];
    let tag = match[2];
    if (!tag) continue;
    // strip ending punctuation and any spaces
    tag = tag.trim().replace(TRAILING_PUNCTUATION_REGEX, '');
    if (tag.length === 0 || tag.length > 64) continue;
    const index = match.index + leading.length;
    facets.push({
      index: {
        byteStart: utf8Index(text, index),
        byteEnd: utf8Index(text, index + 1 + tag.length),
      },
      features: [{ $type: 'app.bsky.richtext.facet#tag', tag }],
    });
  }

  return facets.length > 0 ? facets : undefined;
}

// Detect facets and resolve mention handles to DIDs, matching RichText.detectFacets().
// `resolveHandle(handle)` returns a DID; failures leave the DID empty, as before.
async function detectAndResolveFacets(text, resolveHandle) {
  const facets = detectFacets(text);
  if (!facets) return undefined;

  const promises = [];
  for (const facet of facets) {
    for (const feature of facet.features) {
      if (feature.$type === 'app.bsky.richtext.facet#mention') {
        promises.push(
          Promise.resolve()
            .then(() => resolveHandle(feature.did))
            .catch(() => undefined)
            .then((did) => {
              feature.did = did || '';
            })
        );
      }
    }
  }
  await Promise.allSettled(promises);
  return facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
}

module.exports = { detectFacets, detectAndResolveFacets };
