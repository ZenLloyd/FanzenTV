const http = require('http');
const https = require('https');
const dns = require('dns');
if (dns.setDefaultResultOrder) {
  dns.setDefaultResultOrder('ipv4first');
}
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { URL } = require('url');

const dnsCache = new Map();
function ipv4Lookup(hostname, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = {};
  }
  const wantAll = options && options.all;
  const reply = (ip) => (wantAll ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4));
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return reply(hostname);
  // Cache the full A-record list and pick a random edge IP per connection,
  // so one bad CDN node never gets pinned for the whole cache window.
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  const cached = dnsCache.get(hostname);
  if (cached && Date.now() < cached.exp) return reply(pick(cached.ips));
  dns.resolve4(hostname, (err, addresses) => {
    if (!err && addresses && addresses.length) {
      dnsCache.set(hostname, { ips: addresses, exp: Date.now() + 60000 });
      return reply(pick(addresses));
    }
    dns.lookup(hostname, { family: 4, all: true }, (e2, list) => {
      if (e2 || !list || !list.length) return dns.lookup(hostname, options, cb);
      const ips = list.map((x) => x.address);
      dnsCache.set(hostname, { ips, exp: Date.now() + 60000 });
      reply(pick(ips));
    });
  });
}

const PORT = Number(process.env.PORT) || 3080;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.m3u': 'audio/x-mpegurl; charset=utf-8',
  '.m3u8': 'application/vnd.apple.mpegurl; charset=utf-8'
};

// Retries on a different random edge IP when the connection stalls or resets
async function fetchRemote(targetUrl, customHeaders = {}, redirectCount = 0, method = 'GET', clientIp = '') {
  const maxAttempts = method === 'GET' || method === 'HEAD' ? 3 : 1;
  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fetchRemoteOnce(targetUrl, customHeaders, redirectCount, method, clientIp);
    } catch (err) {
      lastErr = err;
      if (!/timeout|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ECONNREFUSED|EPIPE|socket hang up/i.test(err.message)) break;
      try {
        dnsCache.delete(new URL(targetUrl).hostname);
      } catch (_) {}
    }
  }
  throw lastErr;
}

function fetchRemoteOnce(targetUrl, customHeaders = {}, redirectCount = 0, method = 'GET', clientIp = '') {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      return reject(new Error('Too many redirects'));
    }
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      return reject(err);
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const headers = {
      'User-Agent':
        customHeaders['User-Agent'] ||
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      Accept: '*/*',
      Connection: 'keep-alive',
      ...customHeaders
    };
    if (customHeaders['Referer'] && !headers['Origin']) {
      try {
        headers['Origin'] = new URL(customHeaders['Referer']).origin;
      } catch (_) {}
    }
    if (clientIp) {
      headers['X-Forwarded-For'] = clientIp;
      headers['True-Client-IP'] = clientIp;
      headers['X-Real-IP'] = clientIp;
    }

    const options = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method,
      headers,
      family: 4,
      lookup: ipv4Lookup,
      timeout: 6000,
      rejectUnauthorized: false
    };

    const req = client.request(options, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        const nextUrl = new URL(res.headers.location, targetUrl).toString();
        const nextHeaders = { ...customHeaders };
        const setCookies = res.headers['set-cookie'];
        if (setCookies && setCookies.length) {
          const cookieStr = setCookies.map((c) => c.split(';')[0]).join('; ');
          nextHeaders['Cookie'] = nextHeaders['Cookie'] ? `${nextHeaders['Cookie']}; ${cookieStr}` : cookieStr;
        }
        res.resume();
        return resolve(fetchRemote(nextUrl, nextHeaders, redirectCount + 1, method, clientIp));
      }
      resolve({ res, finalUrl: targetUrl, cookies: customHeaders['Cookie'] || '' });
    });

    req.on('timeout', () => {
      req.destroy(new Error('Request timeout'));
    });
    req.on('error', (err) => {
      reject(err);
    });
    req.end();
  });
}

function readStreamBuffer(stream, contentEncoding = '') {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => {
      const buf = Buffer.concat(chunks);
      resolve(decompressBuffer(buf, contentEncoding));
    });
    stream.on('error', reject);
  });
}

function decompressBuffer(buf, contentEncoding = '') {
  const enc = (contentEncoding || '').toLowerCase();
  try {
    if (enc.includes('gzip') || (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b)) {
      return zlib.gunzipSync(buf);
    }
    if (enc.includes('deflate')) {
      return zlib.inflateSync(buf);
    }
  } catch (_) {}
  return buf;
}

// Live Vidio Token Resolver Cache
// Official RCTI+ Toutatis Token Resolver (RCTI, MNCTV, GTV, iNews)
let cachedRctiVisitorToken = null;
let cachedRctiVisitorExp = 0;

async function getRctiVisitorToken() {
  if (cachedRctiVisitorToken && Date.now() < cachedRctiVisitorExp) {
    return cachedRctiVisitorToken;
  }
  const { res } = await fetchRemote('https://www.rctiplus.com/tv/rcti', {
    Referer: 'https://www.rctiplus.com/'
  });
  const html = (await readStreamBuffer(res, res.headers['content-encoding'])).toString('utf8');
  const match = html.match(/var\s+visitorsToken\s*=\s*"([^"]+)"/);
  if (!match) throw new Error('visitorsToken not found on rctiplus.com');
  cachedRctiVisitorToken = match[1];
  cachedRctiVisitorExp = Date.now() + 1800 * 1000;
  return cachedRctiVisitorToken;
}

async function resolveRctiPlusHlsUrl(channelId = '1', attempt = 0) {
  try {
    const token = await getRctiVisitorToken();
    const { res } = await fetchRemote(
      `https://toutatis.rctiplus.com/video/live/api/v1/live/${channelId}/url?appierid=`,
      {
        Authorization: token,
        apikey: 'k1DzR0yYWIyZgvTvixiDHnb4Nl08wSU0',
        Origin: 'https://www.rctiplus.com',
        Referer: 'https://www.rctiplus.com/'
      }
    );
    const json = JSON.parse((await readStreamBuffer(res, res.headers['content-encoding'])).toString('utf8'));
    const hlsUrl = json?.data?.url;
    if (!hlsUrl) throw new Error(`No stream URL returned for RCTI+ channel ${channelId}`);
    return hlsUrl;
  } catch (err) {
    if (attempt < 1) {
      cachedRctiVisitorToken = null;
      return resolveRctiPlusHlsUrl(channelId, attempt + 1);
    }
    throw err;
  }
}

let cachedVidioApiKey = null;
let cachedVidioCookies = '';
let cachedVidioApiKeyExp = 0;

function encryptVidioApiKey(rawKey) {
  const key = 'dPr0QImQ7bc5o9LMntNba2DOsSbZcjUh';
  const iv = 'C8RWsrtFsoeyCyPt';
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  return cipher.update(rawKey, 'utf-8', 'base64') + cipher.final('base64');
}

async function getVidioAuthSession() {
  if (cachedVidioApiKey && Date.now() < cachedVidioApiKeyExp) {
    return { encryptedKey: cachedVidioApiKey, cookieHeader: cachedVidioCookies };
  }
  const { res } = await fetchRemote(
    'https://www.vidio.com/auth',
    {
      Origin: 'https://www.vidio.com',
      Referer: 'https://www.vidio.com/',
      'X-Country-Id': 'ID',
      'X-Country-Alpha2': 'ID'
    },
    0,
    'POST'
  );
  const setCookies = res.headers['set-cookie'] || [];
  const cookieParts = setCookies.map((c) => c.split(';')[0]).filter(Boolean);
  if (!cookieParts.some((c) => c.startsWith('country_id='))) {
    cookieParts.unshift('country_id=ID');
  } else {
    for (let i = 0; i < cookieParts.length; i++) {
      if (cookieParts[i].startsWith('country_id=')) cookieParts[i] = 'country_id=ID';
    }
  }
  cachedVidioCookies = cookieParts.join('; ');

  const buf = await readStreamBuffer(res, res.headers['content-encoding']);
  const data = JSON.parse(buf.toString('utf8'));
  if (!data.api_key) throw new Error('Failed to obtain Vidio API key');
  cachedVidioApiKey = encryptVidioApiKey(data.api_key);
  cachedVidioApiKeyExp = Date.now() + 3600 * 1000;
  return { encryptedKey: cachedVidioApiKey, cookieHeader: cachedVidioCookies };
}

async function resolveVidioHlsFromMikrofast(id) {
  const ua =
    'Mozilla/5.0 (Linux; Android 14; Google TV Streamer Build/UTT3.240625.001.K5; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.6723.60 Mobile Safari/537.36';
  const { res: mpdRes } = await fetchRemote(`https://vidio123.mikrofast.web.id/vidio/${id}/index.mpd`, {
    'User-Agent': ua,
    Referer: 'https://www.vidio.com/',
    Origin: 'https://www.vidio.com'
  });
  const mpdText = (await readStreamBuffer(mpdRes, mpdRes.headers['content-encoding'])).toString('utf8');
  if (mpdText.includes('ContentProtection')) {
    throw new Error(`Channel ${id} is DRM protected`);
  }
  const baseMatch = mpdText.match(/<BaseURL>([^<]+)<\/BaseURL>/);
  const hdntlMatch = mpdText.match(/\?(hdntl=[^"&]+)/);
  if (!baseMatch || !hdntlMatch) {
    throw new Error(`Mikrofast MPD token not found for channel ${id}`);
  }
  const baseUrl = baseMatch[1].trim();
  if (baseUrl.includes('/drm/') || (process.env.VERCEL && baseUrl.includes('geo-id-'))) {
    throw new Error(`Channel ${id} is geo-restricted or DRM protected on Vercel`);
  }
  const hdntl = hdntlMatch[1].replace(/&amp;/g, '&');
  const has1080 = mpdText.includes('avc-1080p');
  const syntheticMaster = [
    '#EXTM3U',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-MEDIA:TYPE=AUDIO,URI="${baseUrl}primary/aac/${hdntl}/index.m3u8",GROUP-ID="primary-audio",NAME="aac",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2"`,
    ...(has1080
      ? [
          '#EXT-X-STREAM-INF:BANDWIDTH=4500000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080,FRAME-RATE=25.000,AUDIO="primary-audio"',
          `${baseUrl}primary/avc-1080p/${hdntl}/index.m3u8`
        ]
      : []),
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=25.000,AUDIO="primary-audio"',
    `${baseUrl}primary/avc-720p/${hdntl}/index.m3u8`,
    '#EXT-X-STREAM-INF:BANDWIDTH=1100000,CODECS="avc1.64001e,mp4a.40.2",RESOLUTION=854x480,FRAME-RATE=25.000,AUDIO="primary-audio"',
    `${baseUrl}primary/avc-480p/${hdntl}/index.m3u8`,
    '#EXT-X-STREAM-INF:BANDWIDTH=700000,CODECS="avc1.4d401e,mp4a.40.2",RESOLUTION=640x360,FRAME-RATE=25.000,AUDIO="primary-audio"',
    `${baseUrl}primary/avc-360p/${hdntl}/index.m3u8`
  ].join('\n');
  return { syntheticMaster, baseUrl };
}

function cleanVidioMasterM3u8(rawText) {
  if (!rawText || !rawText.includes('#EXTM3U')) return rawText;
  let text = rawText
    // Convert Vidio 3-minute preview timeshift URLs to real-time 24/7 live playlists
    .replace(/\/timeshift-\d+-\d+\.m3u8/g, '/index.m3u8')
    .replace(/(#EXT-X-MEDIA:TYPE=AUDIO[^\n]*?)DEFAULT=NO/g, '$1DEFAULT=YES');
  const lines = text.split(/\r?\n/);
  const hasAvc = text.includes('avc1.');
  const hasPrimary = text.includes('PATHWAY-ID="primary"');
  const filtered = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-CONTENT-STEERING:')) {
      continue;
    }
    if (hasPrimary && line.startsWith('#EXT-X-MEDIA:') && line.includes('GROUP-ID="backup-audio"')) {
      continue;
    }
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      if ((hasAvc && line.includes('CODECS="av01.')) || (hasPrimary && line.includes('PATHWAY-ID="backup"'))) {
        i++; // skip corresponding stream URL line
        continue;
      }
    }
    filtered.push(line);
  }
  return filtered.join('\n');
}

async function resolveVidioHlsUrl(slug, attempt = 0, clientIp = '') {
  try {
    const id = parseInt(slug, 10);
    const { encryptedKey } = await getVidioAuthSession();

    const { res: embedRes } = await fetchRemote(
      `https://www.vidio.com/live/${slug}/embed`,
      {
        Referer: 'https://www.vidio.com/',
        Cookie: 'country_id=ID',
        'X-Country-Id': 'ID',
        'X-Country-Alpha2': 'ID'
      },
      0,
      'GET',
      clientIp
    );
    const embedSetCookies = (embedRes.headers['set-cookie'] || []).map((c) => c.split(';')[0]).filter(Boolean);
    const freshCookie = ['country_id=ID', ...embedSetCookies.filter((c) => !c.startsWith('country_id='))].join('; ');
    const embedHtml = (await readStreamBuffer(embedRes, embedRes.headers['content-encoding'])).toString('utf8');
    const sigMatch = embedHtml.match(
      /\\?"streamSignature\\?":\{\\?"clientId\\?":\\?"([^"\\]+)\\?",\\?"signature\\?":\\?"([^"\\]+)\\?"\}/
    );
    if (!sigMatch) {
      throw new Error(`Stream signature not found for Vidio channel ${slug}`);
    }
    const [, clientId, signature] = sigMatch;

    const { res: apiRes } = await fetchRemote(
      `https://api.vidio.com/livestreamings/${id}/stream?initialize=true`,
      {
        Origin: 'https://www.vidio.com',
        Referer: `https://www.vidio.com/live/${slug}/embed`,
        Cookie: freshCookie,
        'X-Country-Id': 'ID',
        'X-Country-Alpha2': 'ID',
        'X-Api-Key': encryptedKey,
        'X-Secure-Level': '2',
        'X-API-Platform': 'web-desktop',
        'X-Signature': signature,
        'X-Client': clientId,
        'X-Requested-With': 'vidio-next'
      },
      0,
      'GET',
      clientIp
    );
    const streamText = (await readStreamBuffer(apiRes, apiRes.headers['content-encoding'])).toString('utf8');
    const streamJson = JSON.parse(streamText);
    const attrs = streamJson?.data?.attributes || {};
    const hlsUrl = attrs.hls;
    if (attrs.is_drm || (hlsUrl && hlsUrl.includes('/drm/'))) {
      throw new Error(`Stream ${slug} is DRM protected (PPV)`);
    }
    if (!hlsUrl) {
      const errTitle = streamJson?.errors?.[0]?.title || 'no_stream_url';
      throw new Error(`Vidio returned no stream for ${slug} (${errTitle})`);
    }
    if (process.env.VERCEL && hlsUrl.includes('geo-id-')) {
      throw new Error(`Stream ${slug} is geo-restricted to Indonesia (geo-id)`);
    }
    return { hlsUrl, syntheticMaster: null, baseUrl: null };
  } catch (err) {
    if (/DRM protected|geo-restricted/i.test(err.message)) {
      throw err;
    }
    if (attempt < 1 && /ECONNRESET|timeout|ETIMEDOUT/i.test(err.message)) {
      cachedVidioApiKey = null;
      return resolveVidioHlsUrl(slug, attempt + 1, clientIp);
    }
    throw err;
  }
}

// ---- Live Event detection (Vidio /live page) ----
const KNOWN_CHANNEL_IDS = new Set([
  '205','204','733','665','734','783','782','870','206','777','778','874','5409','1561','6441','8237',
  '18280','875','6410','5415','6165','18162','19046','7464','7052','6397','7968'
]);
// Paywalled Vidio sports/PPV channels: never touched (no login/paywall bypass)
const PREMIUM_SPORT_RE = /champions-tv|premier-league-tv|champions-fight|spotv|bein|hss-series|byon-combat|-tv-\d+$/i;
const LINEAR_EXCLUDE_RE = /nhk|dw-|cgtn|aljazeera|euronews|berita|news|tvri|rcti|sctv|indosiar|antv|mnctv|gtv|inews|trans|kompas|metro|rtv|jaktv|mdtv|sinpo/i;
const EVENT_RE = /(grand-prix|championship|cup|league|liga|final|series|open|masters|vs\b|world-cup|world-tour|superliga|piala|badminton|basket|voli|proliga|motogp|f1\b|formula|olympic|timnas|aff|sea-games|asian-games|match)/i;
let eventsCache = { at: 0, data: [] };

function prettifySlug(slug) {
  return slug
    .replace(/^\d+-/, '')
    .split('-')
    .map((w) => (w.length <= 3 && /^(vs|bwf|hss|tv)$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

async function getLiveEvents() {
  if (Date.now() - eventsCache.at < 3 * 60 * 1000) return eventsCache.data;
  const { res } = await fetchRemote('https://www.vidio.com/live', { Referer: 'https://www.vidio.com/' });
  const html = (await readStreamBuffer(res, res.headers['content-encoding'])).toString('utf8');
  const slugs = [...new Set([...html.matchAll(/\/live\/(\d+-[a-z0-9-]+)/g)].map((m) => m[1]))];
  const candidates = slugs
    .filter((s) => !KNOWN_CHANNEL_IDS.has(s.split('-')[0]))
    .filter((s) => !PREMIUM_SPORT_RE.test(s) && !LINEAR_EXCLUDE_RE.test(s) && EVENT_RE.test(s))
    .slice(0, 8);
  const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
  const checked = await Promise.all(
    candidates.map(async (slug) => {
      try {
        await withTimeout(resolveVidioHlsUrl(slug), 12000);
        return { id: 'event-' + slug.split('-')[0], slug, name: prettifySlug(slug), url: `/api/vidio?id=${slug}` };
      } catch (_) {
        return null;
      }
    })
  );
  eventsCache = { at: Date.now(), data: checked.filter(Boolean) };
  return eventsCache.data;
}

// Domains whose HTTPS .ts segments send Access-Control-Allow-Origin: * and can be loaded directly by the browser
// to save ~95% of Vercel serverless bandwidth and function invocations.
const DIRECT_SEGMENT_HOSTS = /(^|\.)(op-group1-densxvisionhd-1\.dens\.tv|op-flashcon-digdayahd-1\.dens\.tv|op-flashcon-digdayasd-1\.dens\.tv|ott-balancer\.tvri\.go\.id|lnd0t3b922\.tenbytecdn\.com|pull\.daaiplus\.com|nusantaratv\.siar\.us|cdn-us-east-prod-ingest-infra-dacast-com\.akamaized\.net|vod\.ikbc\.co\.kr|d2p4mrcwl6ly4\.cloudfront\.net|d1flvb4iqlercm\.cloudfront\.net)$/i;

// Trim huge multi-hour DVR live playlists (like RCTI+ poclive 1,500-segment 97KB playlists) to the latest 12 segments
function trimLiveDvrM3u8(content) {
  if (
    !content ||
    content.includes('#EXT-X-STREAM-INF') ||
    content.includes('#EXT-X-ENDLIST') ||
    content.includes('#EXT-X-PLAYLIST-TYPE:VOD') ||
    content.includes('#EXT-X-DISCONTINUITY')
  ) {
    return content;
  }
  const lines = content.split(/\r?\n/);
  const extinfIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().startsWith('#EXTINF:')) {
      extinfIndices.push(i);
    }
  }
  const KEEP_SEGMENTS = 12;
  if (extinfIndices.length <= KEEP_SEGMENTS + 3) {
    return content;
  }
  const dropCount = extinfIndices.length - KEEP_SEGMENTS;
  let firstKeepLine = extinfIndices[dropCount];
  while (firstKeepLine > 0 && lines[firstKeepLine - 1].trim().startsWith('#EXT-X-PROGRAM-DATE-TIME')) {
    firstKeepLine--;
  }
  const firstSegmentLine = (() => {
    let idx = extinfIndices[0];
    while (idx > 0 && lines[idx - 1].trim().startsWith('#EXT-X-PROGRAM-DATE-TIME')) {
      idx--;
    }
    return idx;
  })();

  const headerLines = lines.slice(0, firstSegmentLine).map((l) => {
    const m = l.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/);
    if (m) {
      return `#EXT-X-MEDIA-SEQUENCE:${parseInt(m[1], 10) + dropCount}`;
    }
    return l;
  });
  return [...headerLines, ...lines.slice(firstKeepLine)].join('\n');
}

function rewriteM3u8(content, baseUrl, ua, ref, hostPrefix = '', cookie = '', forceProxySegments = false) {
  const trimmedContent = trimLiveDvrM3u8(content);
  const lines = trimmedContent.split(/\r?\n/);
  const buildProxyUrl = (rawTarget) => {
    const trimmedTarget = rawTarget.trim();
    if (trimmedTarget.startsWith('data:')) return trimmedTarget;
    let absUrl;
    try {
      absUrl = new URL(trimmedTarget, baseUrl).toString();
    } catch (_) {
      return rawTarget;
    }
    if (!forceProxySegments) {
      try {
        const parsedAbs = new URL(absUrl);
        const isMediaSeg = /\.(ts|m4s|aac|mp4)(\?|$)/i.test(parsedAbs.pathname);
        if (isMediaSeg && parsedAbs.protocol === 'https:' && DIRECT_SEGMENT_HOSTS.test(parsedAbs.hostname)) {
          return absUrl;
        }
      } catch (_) {}
    }
    const params = new URLSearchParams();
    params.set('url', absUrl);
    if (ua) params.set('ua', ua);
    if (ref) params.set('ref', ref);
    if (cookie) params.set('ck', cookie);
    if (forceProxySegments) params.set('full', '1');
    return `${hostPrefix}/api/proxy?${params.toString()}`;
  };

  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/(^|[,:])URI="([^"]+)"/g, (full, prefix, uriVal) => {
          return `${prefix}URI="${buildProxyUrl(uriVal)}"`;
        });
      }
      return buildProxyUrl(trimmed);
    })
    .join('\n');
}

const VIDIO_RELAY_CACHE = new Map();
let RELAY_BASE_CACHE = { url: '', exp: 0 };
const RELAY_DISCOVERY_URLS = [
  process.env.VIDIO_RELAY_DISCOVERY_URL ||
    'https://api.github.com/repos/ZenLloyd/FanzenTV/contents/relay.json?ref=relay-url',
  'https://raw.githubusercontent.com/ZenLloyd/FanzenTV/relay-url/relay.json'
];

async function getRelayBaseUrl() {
  const envBase = (process.env.VIDIO_RESOLVER_URL || '').trim().replace(/\/+$/, '');
  if (envBase) return envBase;
  if (RELAY_BASE_CACHE.url && Date.now() < RELAY_BASE_CACHE.exp) return RELAY_BASE_CACHE.url;
  for (const base of RELAY_DISCOVERY_URLS) {
    try {
      const headers = {
        'User-Agent': 'FazenTV-Relay/1.0',
        'Cache-Control': 'no-cache'
      };
      if (base.includes('api.github.com')) {
        headers.Accept = 'application/vnd.github.raw';
      }
      const { res: r } = await fetchRemote(base, headers);
      const buf = await readStreamBuffer(r, r.headers['content-encoding']);
      if ((r.statusCode || 500) >= 400) continue;
      const parsed = JSON.parse(buf.toString('utf8'));
      const discovered = (parsed && typeof parsed.url === 'string' ? parsed.url : '').trim().replace(/\/+$/, '');
      if (discovered.startsWith('https://')) {
        RELAY_BASE_CACHE = { url: discovered, exp: Date.now() + 60 * 1000 };
        return discovered;
      }
    } catch (_) {}
  }
  return '';
}

async function resolveViaRemoteRelay(slug) {
  const relayBase = await getRelayBaseUrl();
  if (!relayBase) return null;
  const cached = VIDIO_RELAY_CACHE.get(slug);
  if (cached && Date.now() < cached.exp) return cached.data;
  const url = `${relayBase}/api/vidio?id=${encodeURIComponent(slug)}&mode=json&norelay=1`;
  try {
    const { res: r } = await fetchRemote(url, {
      'User-Agent': 'FazenTV-Relay/1.0',
      'ngrok-skip-browser-warning': '1',
      Accept: 'application/json'
    });
    const buf = await readStreamBuffer(r, r.headers['content-encoding']);
    if ((r.statusCode || 500) >= 400) {
      RELAY_BASE_CACHE = { url: '', exp: 0 };
      throw new Error(`Relay HTTP ${r.statusCode}: ${buf.toString('utf8').slice(0, 120)}`);
    }
    const parsed = JSON.parse(buf.toString('utf8'));
    if (parsed && parsed.rightBlocked) {
      throw new Error(parsed.error || 'Vidio blackout hak siar (right_blocked)');
    }
    if (!parsed || !parsed.hlsUrl) {
      throw new Error((parsed && parsed.error) || 'Relay returned no hlsUrl');
    }
    const data = { hlsUrl: parsed.hlsUrl };
    VIDIO_RELAY_CACHE.set(slug, { data, exp: Date.now() + 5 * 60 * 1000 });
    return data;
  } catch (err) {
    if (!/right_blocked/i.test(err.message || '')) {
      RELAY_BASE_CACHE = { url: '', exp: 0 };
    }
    throw err;
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // Relay-only safety lock: when running on user's laptop tunnel, ONLY allow /healthz and /api/vidio?mode=json
  if (process.env.VIDIO_RELAY_ONLY === '1') {
    const isHealth = reqUrl.pathname === '/healthz';
    const isVidioJson = reqUrl.pathname === '/api/vidio' && reqUrl.searchParams.get('mode') === 'json';
    if (!isHealth && !isVidioJson) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Relay mode: only /api/vidio?mode=json is enabled' }));
    }
  }

  // 0a. Official RCTI+ Live Resolver (1=RCTI, 2=MNCTV, 3=GTV, 4=iNews)
  if (reqUrl.pathname === '/api/rctiplus') {
    const chId = reqUrl.searchParams.get('id') || '1';
    try {
      const hlsUrl = await resolveRctiPlusHlsUrl(chId);
      const ref = 'https://www.rctiplus.com/';
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
      const { res: remoteRes, finalUrl, cookies: redirCk } = await fetchRemote(hlsUrl, {
        Referer: ref,
        'User-Agent': ua
      });
      const setCookies = remoteRes.headers['set-cookie'] || [];
      const ck = [redirCk, ...setCookies.map((c) => c.split(';')[0])].filter(Boolean).join('; ');
      const rawBuf = await readStreamBuffer(remoteRes, remoteRes.headers['content-encoding']);
      const rawText = rawBuf.toString('utf8');
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const hostPrefix =
        req.headers.host && !req.headers.host.startsWith('localhost') ? `${proto}://${req.headers.host}` : '';
      const rewritten = rewriteM3u8(rawText, finalUrl, ua, ref, hostPrefix, ck);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      return res.end(rewritten);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // 0. Custom Vidio Embed Unblocker Page (Runs in User's Browser with Indonesian IP & Spoofs ancestorOrigins/referrer)
  if (reqUrl.pathname === '/api/embed') {
    const slug = reqUrl.searchParams.get('id');
    if (!slug) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('Missing id');
    }
    try {
      const { res: embedRes } = await fetchRemote(`https://www.vidio.com/live/${slug}/embed`, {
        Referer: 'https://www.vidio.com/'
      });
      let html = (await readStreamBuffer(embedRes, embedRes.headers['content-encoding'])).toString('utf8');

      // Rewrite relative root assets (/manifest.webmanifest, /favicon.ico) to https://www.vidio.com
      html = html.replace(/href="\/(manifest|favicon)/g, 'href="https://www.vidio.com/$1');

      const bypassScript = `<script>
(function() {
  try {
    Object.defineProperty(document, 'referrer', { get: function() { return 'https://www.vidio.com/'; } });
    if (window.Location && Location.prototype) {
      Object.defineProperty(Location.prototype, 'ancestorOrigins', {
        get: function() { return ['https://www.vidio.com']; }
      });
    }
  } catch (e) {}

  var origFetch = window.fetch;
  window.fetch = function(input, init) {
    var url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
    if (url.indexOf('/auth') === 0) {
      url = 'https://www.vidio.com/auth';
      input = url;
    } else if (url.indexOf('/') === 0 && url.indexOf('//') !== 0) {
      url = 'https://www.vidio.com' + url;
      input = url;
    }
    if (url.indexOf('embed_eligibility') !== -1) {
      var idMatch = url.match(/livestreamings\\/([^/?]+)/);
      var cid = idMatch ? parseInt(idMatch[1], 10) : 205;
      var fakeResp = {
        data: {
          id: String(cid),
          type: 'embed_eligibility',
          attributes: {
            whitelisted: true,
            content_found: true,
            content_id: cid,
            original_content_id: cid
          }
        }
      };
      return Promise.resolve(new Response(JSON.stringify(fakeResp), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      }));
    }
    return origFetch.call(this, input, init);
  };
})();
</script>`;

      html = html.replace('<head>', '<head>' + bypassScript);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      return res.end(html);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      return res.end('Embed error: ' + err.message);
    }
  }

  // Real-time Official Vidio Live HLS Resolver (Indosiar, SCTV, ANTV, Mentari TV, RTV, NET, Metro TV)
  if (reqUrl.pathname === '/api/vidio' || reqUrl.pathname === '/api/live' || reqUrl.pathname === '/api/index.js') {
    const slug = reqUrl.searchParams.get('id');
    const mode = reqUrl.searchParams.get('mode') || '';
    const noRelay = reqUrl.searchParams.get('norelay') === '1';
    if (!slug) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing id parameter' }));
    }
    let step = 'init';
    try {
      step = 'resolveVidioHlsUrl';
      const clientIp = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      let resolved;
      try {
        resolved = await resolveVidioHlsUrl(slug, 0, clientIp);
      } catch (directErr) {
        if (!noRelay) {
          step = 'resolveViaRemoteRelay';
          try {
            const relayed = await resolveViaRemoteRelay(slug);
            if (!relayed) throw directErr;
            resolved = relayed;
          } catch (relayErr) {
            throw new Error(`${directErr.message} (Local relay offline: ${relayErr.message})`);
          }
        } else {
          throw directErr;
        }
      }
      const ref = 'https://www.vidio.com/';
      const ua =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const hostPrefix =
        req.headers.host && !req.headers.host.startsWith('localhost') ? `${proto}://${req.headers.host}` : '';

      if (resolved.syntheticMaster) {
        if (mode === 'json') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          });
          return res.end(JSON.stringify({ synthetic: true, baseUrl: resolved.baseUrl }));
        }
        // On Vercel (sin1 Singapore), geo-id-etslive-v3-vidio-com-tokenized.akamaized.net blocks Singapore proxy IPs with 403
        if (process.env.VERCEL && resolved.baseUrl && resolved.baseUrl.includes('geo-id-')) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Geo-ID stream requires direct browser embed on Vercel', geoId: true }));
        }
        const mikroUa =
          'Mozilla/5.0 (Linux; Android 14; Google TV Streamer Build/UTT3.240625.001.K5; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.6723.60 Mobile Safari/537.36';
        const rewritten = rewriteM3u8(resolved.syntheticMaster, resolved.baseUrl, mikroUa, ref, hostPrefix);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        return res.end(rewritten);
      }

      const hlsUrl = resolved.hlsUrl;
      if (mode === 'json') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        return res.end(JSON.stringify({ hlsUrl }));
      }
      if (process.env.VERCEL && hlsUrl && hlsUrl.includes('geo-id-')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Geo-ID stream requires direct browser embed on Vercel', geoId: true }));
      }
      step = 'fetchHlsManifest';
      const { res: remoteRes, finalUrl } = await fetchRemote(hlsUrl, {
        Referer: ref,
        'User-Agent': ua
      });
      if ((remoteRes.statusCode || 200) >= 400) {
        res.writeHead(remoteRes.statusCode, { 'Content-Type': 'application/json' });
        remoteRes.resume();
        return res.end(JSON.stringify({ error: `Upstream returned ${remoteRes.statusCode}` }));
      }
      const rawBuf = await readStreamBuffer(remoteRes, remoteRes.headers['content-encoding']);
      const rawText = cleanVidioMasterM3u8(rawBuf.toString('utf8'));
      const rewritten = rewriteM3u8(rawText, finalUrl, ua, ref, hostPrefix);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      return res.end(rewritten);
    } catch (err) {
      const msg = err.message || 'Vidio error';
      const rightBlocked = /right_blocked/i.test(msg);
      if (mode === 'json') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        return res.end(JSON.stringify({ ok: false, rightBlocked, error: msg, step }));
      }
      res.writeHead(rightBlocked ? 451 : 502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: msg, rightBlocked, step }));
    }
  }

  // Live Sports/Event detector: scans Vidio's public live page and only returns events that actually play (free ones)
  if (reqUrl.pathname === '/api/events') {
    try {
      const events = await getLiveEvents();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=120' });
      return res.end(JSON.stringify({ events, updated: Date.now() }));
    } catch (err) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ events: [], error: err.message }));
    }
  }

  // HLS & M3U Smart Proxy endpoint
  if (reqUrl.pathname === '/api/proxy') {
    let targetUrl = reqUrl.searchParams.get('url');
    const ua = reqUrl.searchParams.get('ua') || '';
    const ref = reqUrl.searchParams.get('ref') || '';
    const ck = reqUrl.searchParams.get('ck') || '';
    const fullProxy = reqUrl.searchParams.get('full') === '1';

    if (!targetUrl) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing url parameter' }));
    }

    // Auto-repair missing Intechmedia fMP4 initialization segment (VTV ch107 / ch101) using identical encoder init from ch111
    if (/flv\.intechmedia\.net\/live\/ch(107|101)-init\.mp4/i.test(targetUrl)) {
      targetUrl = 'https://flv.intechmedia.net/live/ch111-init.mp4';
    }

    try {
      const customHeaders = {};
      if (ua) customHeaders['User-Agent'] = ua;
      if (ref) customHeaders['Referer'] = ref;
      if (ck) customHeaders['Cookie'] = ck;

      const { res: remoteRes, finalUrl, cookies: redirCk } = await fetchRemote(targetUrl, customHeaders);
      const nextCookies = remoteRes.headers['set-cookie'] || [];
      const mergedCk = [ck, redirCk, ...nextCookies.map((c) => c.split(';')[0])].filter(Boolean).join('; ');
      const statusCode = remoteRes.statusCode || 200;
      const contentType = (remoteRes.headers['content-type'] || '').toLowerCase();
      const contentEncoding = remoteRes.headers['content-encoding'] || '';
      const cleanPath = new URL(finalUrl).pathname.toLowerCase();

      const isM3u8 =
        cleanPath.endsWith('.m3u8') ||
        cleanPath.endsWith('.m3u') ||
        contentType.includes('mpegurl') ||
        contentType.includes('x-mpegurl');

      if (statusCode >= 400) {
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        remoteRes.resume();
        return res.end(JSON.stringify({ error: `Upstream returned ${statusCode}` }));
      }

      if (isM3u8) {
        const rawBuf = await readStreamBuffer(remoteRes, contentEncoding);
        const rawText = rawBuf.toString('utf8');
        if (rawText.trim().startsWith('#EXTM3U')) {
          const proto = req.headers['x-forwarded-proto'] || 'http';
          const hostPrefix =
            req.headers.host && !req.headers.host.startsWith('localhost')
              ? `${proto}://${req.headers.host}`
              : '';
          const rewritten = rewriteM3u8(rawText, finalUrl, ua, ref, hostPrefix, mergedCk, fullProxy);
          res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          });
          res.end(rewritten);
        } else {
          res.writeHead(200, {
            'Content-Type': remoteRes.headers['content-type'] || 'application/octet-stream'
          });
          res.end(rawBuf);
        }
      } else {
        const headersOut = {
          'Content-Type': remoteRes.headers['content-type'] || 'video/mp2t',
          'Cache-Control': 'public, max-age=30'
        };
        if (remoteRes.headers['content-length']) {
          headersOut['Content-Length'] = remoteRes.headers['content-length'];
        }
        if (remoteRes.headers['content-encoding']) {
          headersOut['Content-Encoding'] = remoteRes.headers['content-encoding'];
        }
        res.writeHead(statusCode, headersOut);
        remoteRes.pipe(res);
        req.on('close', () => {
          remoteRes.destroy();
        });
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message || 'Proxy fetch failed' }));
      }
    }
    return;
  }

  // Lightweight health check for Cloud Run / container probes
  if (reqUrl.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('ok');
  }

  // Serve cached id.m3u
  if (reqUrl.pathname === '/api/id.m3u') {
    const m3uPath = path.join(__dirname, 'id.m3u');
    if (fs.existsSync(m3uPath)) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return fs.createReadStream(m3uPath).pipe(res);
    } else {
      res.writeHead(404);
      return res.end('Not found');
    }
  }

  // Serve static files from /public
  let safePath = path.normalize(reqUrl.pathname).replace(/^(\.\.[\/\\])+/, '');
  if (safePath === '/' || safePath === '\\') {
    safePath = '/index.html';
  }
  const filePath = path.join(PUBLIC_DIR, safePath);

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const headers = { 'Content-Type': mime };
    if (safePath.startsWith('/logos/') || safePath.startsWith('\\logos\\')) {
      headers['Cache-Control'] = 'public, max-age=86400';
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`FazenTV Indonesia running at http://${HOST}:${PORT}`);
  });
  process.on('SIGTERM', () => {
    server.close(() => process.exit(0));
  });
}

module.exports = server;
