import { lookup } from 'node:dns';
import { get as getHttp } from 'node:http';
import { get as getHttps } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { DomUtils, parseDocument } from 'htmlparser2';
import { hasNewsContext } from './digest.js';

const maxPageBytes = 1024 * 1024;
const maxDescriptionLength = 2200;
const ignoredTags = new Set(['aside', 'footer', 'header', 'nav', 'noscript', 'script', 'style', 'template']);
const nonPublic = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) {
  nonPublic.addSubnet(address, prefix);
}
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  nonPublic.addSubnet(address, prefix, 'ipv6');
}
const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');

function publicLookup(hostname, options, callback) {
  lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error);
    // Return the validated addresses directly to the socket, without another DNS lookup.
    const allowed = addresses.length > 0 && addresses.every(({ address, family }) => family === 4
      ? !nonPublic.check(address)
      : globalIpv6.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6'));
    if (!allowed) return callback(new Error('Địa chỉ bài viết không công khai'));
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function openPage(url, signal) {
  const get = url.protocol === 'https:' ? getHttps : getHttp;
  return new Promise((resolve, reject) => {
    get(url, { agent: false, lookup: publicLookup, signal, headers: { Accept: 'text/html, application/xhtml+xml' } }, resolve)
      .once('error', reject);
  });
}

function articleUrl(value, base) {
  const url = new URL(value, base);
  const hostname = url.hostname.replace(/\.$/, '');
  if (!['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password ||
    !hostname.includes('.') || hostname.startsWith('[') || isIP(hostname)) {
    throw new Error('URL bài viết không hợp lệ');
  }
  return url;
}

function cleanText(value = '') {
  return value.replace(/\s+/g, ' ').trim();
}

export function excerptFromHtml(html, title) {
  const nodes = parseDocument(html).children;
  const meta = DomUtils.findAll(node => node.name === 'meta' &&
    ['description', 'og:description', 'twitter:description'].includes((node.attribs.name ?? node.attribs.property ?? '').toLowerCase()), nodes);
  const descriptions = [...new Set(meta.map(node => cleanText(node.attribs.content)))];
  const body = ['article', 'main', 'body'].map(tag => DomUtils.findOne(node => node.name === tag, nodes)).find(Boolean);
  const paragraphs = [];
  if (body) {
    // Prune navigation and embedded content before reading paragraphs.
    const ignored = DomUtils.findAll(node => ignoredTags.has(node.name) || Object.hasOwn(node.attribs, 'hidden') ||
      node.attribs['aria-hidden'] === 'true', body.children);
    ignored.forEach(node => DomUtils.removeElement(node));
    for (const paragraph of DomUtils.findAll(node => node.name === 'p', body.children)) {
      const text = cleanText(DomUtils.textContent(paragraph));
      if (text.length >= 60 && hasNewsContext(title, text)) paragraphs.push(text);
      if (paragraphs.length >= 3) break;
    }
  }
  const description = descriptions.find(text => hasNewsContext(title, text) && !paragraphs.some(p => p.includes(text)));
  return [...new Set([description, ...paragraphs].filter(Boolean))].join(' ').slice(0, maxDescriptionLength);
}

export async function fetchArticleExcerpt(value, title) {
  const signal = AbortSignal.timeout(5_000);
  let url = articleUrl(value);
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await openPage(url, signal);
    try {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        url = articleUrl(response.headers.location, url);
        continue;
      }
      if (response.statusCode !== 200 || !/^(text\/html|application\/xhtml\+xml)\b/i.test(response.headers['content-type'] ?? '') ||
        (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) return '';
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        chunks.push(chunk.subarray(0, maxPageBytes - size));
        size += chunk.length;
        if (size >= maxPageBytes) break;
      }
      return excerptFromHtml(Buffer.concat(chunks).toString('utf8'), title);
    } finally {
      response.destroy();
    }
  }
  return '';
}
