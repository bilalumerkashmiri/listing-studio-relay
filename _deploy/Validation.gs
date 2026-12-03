/**
 * Validation.gs — pure functions only (no Apps Script services), so they can be
 * unit-tested outside Google. Apps Script's V8 runtime has no WHATWG `URL` class,
 * so this is an explicit, strict parser: scheme -> authority -> host allow-list ->
 * path -> locale -> "listing" -> numeric id.
 */

var ALLOWED_HOSTS_ = ['etsy.com', 'www.etsy.com'];
var LISTING_ID_RE_ = /^[1-9][0-9]{4,14}$/;
var LOCALE_SEGMENT_RE_ = /^[a-z]{2}(?:-[a-z]{2})?$/i;
var MAX_URL_LENGTH_ = 2048;
var INVALID_URL_MESSAGE_ = 'Please enter a valid website link, starting with http:// or https://.';

/**
 * Parses an Etsy listing URL.
 * @param {*} raw
 * @return {{ok:true, listingId:string, canonicalUrl:string}|{ok:false, code:string}}
 */
function parseEtsyListingUrl_(raw) {
  function fail(code) { return { ok: false, code: code }; }
  if (raw === null || raw === undefined) return fail('EMPTY');
  var s = String(raw).trim();
  if (!s) return fail('EMPTY');
  if (s.length > MAX_URL_LENGTH_) return fail('TOO_LONG');
  // No internal whitespace, control characters or backslashes.
  if (/[\s\u0000-\u001f\u007f\\]/.test(s)) return fail('MALFORMED');

  var rest;
  var explicit = /^([a-z][a-z0-9+.\-]*):\/\//i.exec(s);
  if (explicit) {
    var scheme = explicit[1].toLowerCase();
    if (scheme !== 'https' && scheme !== 'http') return fail('SCHEME');
    rest = s.slice(explicit[0].length);
  } else if (/^[a-z][a-z0-9+.\-]*:/i.test(s)) {
    // javascript:, data:, mailto:, file: ... never acceptable.
    return fail('SCHEME');
  } else {
    rest = s; // "www.etsy.com/listing/123..." pasted without a scheme
  }

  var cut = rest.search(/[\/?#]/);
  var authority = cut === -1 ? rest : rest.slice(0, cut);
  var tail = cut === -1 ? '' : rest.slice(cut);
  if (!authority) return fail('MALFORMED');
  if (authority.indexOf('@') !== -1) return fail('HOST'); // user-info trick: etsy.com@evil.com

  var hostMatch = /^([a-z0-9.\-]+)(?::(\d{1,5}))?$/i.exec(authority);
  if (!hostMatch) return fail('MALFORMED');
  var host = hostMatch[1].toLowerCase();
  var port = hostMatch[2];
  if (port !== undefined && port !== '443' && port !== '80') return fail('HOST');
  if (ALLOWED_HOSTS_.indexOf(host) === -1) return fail('HOST'); // exact match: rejects etsy.com.evil.com

  var path = tail.split(/[?#]/)[0];
  if (path.charAt(0) !== '/') return fail('NOT_LISTING');
  var segs = path.split('/').filter(function (x) { return x.length > 0; });
  if (segs.length && LOCALE_SEGMENT_RE_.test(segs[0])) segs.shift();
  if (!segs.length || segs[0].toLowerCase() !== 'listing') return fail('NOT_LISTING');
  if (segs.length < 2) return fail('BAD_ID');
  if (segs.length > 3) return fail('NOT_LISTING'); // listing / id / slug only
  if (!LISTING_ID_RE_.test(segs[1])) return fail('BAD_ID');

  return {
    ok: true,
    listingId: segs[1], // always a string; never converted to a number
    canonicalUrl: 'https://www.etsy.com/listing/' + segs[1]
  };
}

/* ===================================================================================================
 * V5.5 universal link parser. Pure syntax checks: it never fetches, scrapes or contacts any website.
 * The block between the BEGIN/END markers is the single source of truth: tools/sync-parser.js copies it
 * verbatim into Scripts.html (client pre-check) and a test asserts both copies are identical.
 * =================================================================================================== */
/* BEGIN SHARED LINK PARSER */
var LINK_MAX_LEN_ = 2048;
var LINK_LOCALE_RE_ = /^[a-z]{2}(?:-[a-z]{2})?$/i;
var LINK_TRACKING_EXACT_ = {
  fbclid: 1, gclid: 1, gbraid: 1, wbraid: 1, msclkid: 1, dclid: 1, yclid: 1, twclid: 1, ttclid: 1, igshid: 1,
  mc_cid: 1, mc_eid: 1, _ga: 1, _gl: 1, ref: 1, ref_: 1, referrer: 1, referral: 1, spm: 1, scid: 1, cmpid: 1,
  trk: 1, trkid: 1, _hsenc: 1, _hsmi: 1, mkt_tok: 1, sid: 1, sessionid: 1, session_id: 1, phpsessid: 1,
  jsessionid: 1, vero_id: 1
};
var LINK_TRACKING_PREFIX_ = ['utm_', 'pk_', 'mtm_', 'pd_rd_', 'pf_rd_', 'hsa_', 'ga_'];
var LINK_ID_KEYWORDS_ = { product: 1, products: 1, item: 1, items: 1, p: 1, dp: 1, pd: 1, prod: 1, sku: 1, listing: 1, listings: 1, itm: 1, goods: 1, pid: 1, detail: 1 };
var LINK_STRONG_KEYWORDS_ = { dp: 1, sku: 1, pd: 1, prod: 1, itm: 1, pid: 1 };
var LINK_ID_PARAMS_ = { id: 1, pid: 1, product_id: 1, productid: 1, item: 1, itemid: 1, item_id: 1, sku: 1, listing_id: 1, listingid: 1, product: 1 };
var LINK_BLOCKED_SUFFIX_ = ['.local', '.localhost', '.internal', '.lan', '.home', '.corp', '.intranet', '.invalid'];

function linkHas_(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function linkDecode_(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }
function linkIsTracking_(name) {
  var n = String(name).toLowerCase();
  if (linkHas_(LINK_TRACKING_EXACT_, n)) return true;
  for (var i = 0; i < LINK_TRACKING_PREFIX_.length; i++) if (n.indexOf(LINK_TRACKING_PREFIX_[i]) === 0) return true;
  return false;
}
function linkDateLike_(t) { return /^(19|20)[0-9]{2}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])$/.test(t); }

/** A token is accepted as a product id only when it looks like one (never a slug word, date or tracking value). */
function linkIdToken_(t, strong, fromQuery) {
  if (!t) return '';
  if (/^[1-9][0-9]{5,15}$/.test(t)) return linkDateLike_(t) ? '' : t;
  if (/^[A-Za-z0-9]{8,16}$/.test(t)) {
    var digits = (t.match(/[0-9]/g) || []).length;
    var letters = t.length - digits;
    if (/^[A-Z0-9]+$/.test(t)) {
      if (digits >= 1 && letters >= 1) return t;                                   // B0D4X7K9P2, AB123456XY, PROD12345678
      if (digits === 0 && strong && t.length >= 10 && t.length <= 12) return t;     // letters-only code after /dp/, /sku/ ...
      return '';
    }
    if (!fromQuery && digits >= 6) return t;                                        // prod12345678
  }
  return '';
}
function linkIdFromSegment_(seg, strong) {
  var t = linkIdToken_(seg, strong, false);
  if (t) return t;
  var m = /^([0-9]{8,15})-/.exec(seg);
  if (m && linkIdToken_(m[1], false, false)) return m[1];
  m = /-([0-9]{8,15})$/.exec(seg);
  if (m && linkIdToken_(m[1], false, false)) return m[1];
  return '';
}
function linkExtractGenericId_(segs, pairs) {
  var i, t;
  for (i = 0; i < segs.length; i++) {
    var kw = segs[i].toLowerCase();
    if (!linkHas_(LINK_ID_KEYWORDS_, kw)) continue;
    var strong = linkHas_(LINK_STRONG_KEYWORDS_, kw);
    if (i + 1 < segs.length) { t = linkIdFromSegment_(segs[i + 1], strong); if (t) return t; }
    if (i + 2 < segs.length && /^[1-9][0-9]{7,15}$/.test(segs[i + 2]) && !linkDateLike_(segs[i + 2])) return segs[i + 2];
  }
  for (i = 0; i < pairs.length; i++) {
    if (linkHas_(LINK_ID_PARAMS_, pairs[i].n.toLowerCase())) { t = linkIdToken_(pairs[i].v, false, true); if (t) return t; }
  }
  return '';
}

/**
 * @return {{ok:true, open:string, host:string, extractedId:string, namespace:string, identity:string}|{ok:false, code:string}}
 *   open        absolute http(s) URL to open (the link exactly as saved; https:// added only if no scheme was typed)
 *   extractedId reliable product id found in the link ('' when none: a unique id is generated instead)
 *   identity    normalized link identity used for duplicate detection (tracking parameters removed)
 */
function parseListingUrl_(raw) {
  function fail(code) { return { ok: false, code: code }; }
  if (raw === null || raw === undefined) return fail('EMPTY');
  var s = String(raw).trim();
  if (!s) return fail('EMPTY');
  if (s.length > LINK_MAX_LEN_) return fail('TOO_LONG');
  if (/[\s\u0000-\u001f\u007f\\]/.test(s)) return fail('MALFORMED');
  if (/[<>"`]/.test(s)) return fail('MALFORMED');
  if (/%00|%0[aAdD]/.test(s)) return fail('MALFORMED');

  var rest, open;
  var explicit = /^([a-z][a-z0-9+.\-]*):\/\//i.exec(s);
  if (explicit) {
    var scheme = explicit[1].toLowerCase();
    if (scheme !== 'https' && scheme !== 'http') return fail('SCHEME');
    rest = s.slice(explicit[0].length);
    open = scheme + '://' + rest;
  } else if (/^[a-z][a-z0-9+.\-]*:(?![0-9]+(?:[\/?#]|$))/i.test(s)) {
    return fail('SCHEME');                      // javascript:, data:, mailto:, file:, ftp: ... never acceptable
  } else {
    rest = s;
    open = 'https://' + s;                      // pasted without a scheme
  }

  var cut = rest.search(/[\/?#]/);
  var authority = cut === -1 ? rest : rest.slice(0, cut);
  var tail = cut === -1 ? '' : rest.slice(cut);
  if (!authority) return fail('MALFORMED');
  if (authority.indexOf('@') !== -1) return fail('HOST');                   // embedded credentials / user-info tricks
  var hm = /^([a-z0-9.\-]+)(?::([0-9]{1,5}))?$/i.exec(authority);
  if (!hm) return fail('MALFORMED');
  var host = hm[1].toLowerCase();
  var port = hm[2];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return fail('HOST');
  if (host.length > 253) return fail('HOST');
  var labels = host.split('.');
  if (labels.length < 2) return fail('HOST');                               // bare words, "localhost"
  for (var li = 0; li < labels.length; li++) {
    if (!/^[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?$/.test(labels[li])) return fail('HOST');
  }
  if (!/^(?:[a-z]{2,24}|xn--[a-z0-9\-]{1,59})$/.test(labels[labels.length - 1])) return fail('HOST');   // also rejects IPv4 literals
  for (var bi = 0; bi < LINK_BLOCKED_SUFFIX_.length; bi++) {
    var suf = LINK_BLOCKED_SUFFIX_[bi];
    if (host.length > suf.length && host.slice(-suf.length) === suf) return fail('HOST');
  }

  var hashAt = tail.indexOf('#');
  var frag = hashAt === -1 ? '' : tail.slice(hashAt + 1);
  var beforeHash = hashAt === -1 ? tail : tail.slice(0, hashAt);
  var qAt = beforeHash.indexOf('?');
  var pathRaw = qAt === -1 ? beforeHash : beforeHash.slice(0, qAt);
  var queryRaw = qAt === -1 ? '' : beforeHash.slice(qAt + 1);

  var segs = [];
  pathRaw.split('/').forEach(function (x) { if (x.length) segs.push(linkDecode_(x)); });
  var pairs = [];
  queryRaw.split('&').forEach(function (x) {
    if (!x.length) return;
    var eq = x.indexOf('=');
    var n = linkDecode_((eq === -1 ? x : x.slice(0, eq)).replace(/\+/g, ' '));
    var v = eq === -1 ? '' : linkDecode_(x.slice(eq + 1).replace(/\+/g, ' '));
    pairs.push({ n: n, v: v });
  });
  var all = segs.join('/') + '?' + pairs.map(function (p) { return p.n + '=' + p.v; }).join('&') + '#' + linkDecode_(frag);
  if (/[\u0000-\u001f\u007f]/.test(all)) return fail('MALFORMED');

  var base = host.replace(/^www\./, '');
  var pathStr = '/' + segs.join('/') + '/';
  var id = '', ns = base, m;
  if (base === 'etsy.com') {
    var es = segs.slice();
    if (es.length && LINK_LOCALE_RE_.test(es[0])) es.shift();
    if (es.length >= 2 && es.length <= 3 && es[0].toLowerCase() === 'listing' && /^[1-9][0-9]{4,14}$/.test(es[1])) id = es[1];
  } else if (/(?:^|\.)amazon\.[a-z.]+$/.test(host)) {
    m = /\/(?:dp|gp\/product|gp\/aw\/d|product|exec\/obidos\/asin)\/([A-Za-z0-9]{10})\//i.exec(pathStr);
    if (m) id = m[1].toUpperCase();
  } else if (/(?:^|\.)ebay\.[a-z.]+$/.test(host)) {
    m = /\/itm\/(?:[^\/]+\/)?([0-9]{9,13})\//.exec(pathStr);
    if (m) { id = m[1]; ns = 'ebay'; }
  } else {
    id = linkExtractGenericId_(segs, pairs);
  }

  var hostKey = base + (port !== undefined && port !== '80' && port !== '443' ? ':' + port : '');
  var identity;
  if (id) {
    identity = (id && ns === base ? hostKey : ns) + '|id|' + id;
  } else {
    var keep = pairs.filter(function (p) { return !linkIsTracking_(p.n); })
      .map(function (p) { return p.n.toLowerCase() + '=' + p.v; }).sort();
    var fr = frag.charAt(0) === '/' || frag.charAt(0) === '!' ? '#' + frag : '';   // hash-routed sites keep their route
    identity = 'url|' + hostKey + '/' + segs.join('/') + (keep.length ? '?' + keep.join('&') : '') + fr;
  }
  return { ok: true, open: open, host: base, extractedId: id, namespace: ns, identity: identity };
}
/* END SHARED LINK PARSER */

var SHOP_NAME_RE_ = /^[A-Za-z0-9][A-Za-z0-9_\-]{0,63}$/;
var SHOP_URL_MESSAGE_ = 'Please enter a valid Etsy shop link, for example https://www.etsy.com/shop/YourStore';

/**
 * Optional original Etsy SHOP url (not a product listing, not the app link). Pure syntax check: it never
 * contacts Etsy and proves nothing about whether the shop exists or belongs to anyone.
 * Empty -> {ok:true,url:''} (the field is optional). Canonical form drops query/fragment/tracking.
 * @return {{ok:true,url:string}|{ok:false,message:string}}
 */
function parseEtsyShopUrl_(raw) {
  function bad(msg) { return { ok: false, message: msg || SHOP_URL_MESSAGE_ }; }
  if (raw === null || raw === undefined) return { ok: true, url: '' };
  if (typeof raw !== 'string') return bad();
  var s = raw.trim();
  if (!s) return { ok: true, url: '' };
  if (s.length > MAX_URL_LENGTH_) return bad();
  if (/[\s\u0000-\u001f\u007f\\]/.test(s)) return bad();
  var m = /^https:\/\/([^\/?#]*)([^?#]*)(?:\?[^#]*)?(?:#.*)?$/i.exec(s);
  if (!m) return bad('The Etsy shop link must start with https://');
  var authority = m[1];
  if (authority.indexOf('@') !== -1) return bad();           // credentials / etsy.com@evil.com
  var hm = /^([a-z0-9.\-]+)(?::(\d{1,5}))?$/i.exec(authority);
  if (!hm) return bad();
  var host = hm[1].toLowerCase();
  if (hm[2] !== undefined && hm[2] !== '443') return bad();   // only the default HTTPS port
  if (ALLOWED_HOSTS_.indexOf(host) === -1) return bad('Only etsy.com shop links are allowed.');
  var segs = m[2].split('/').filter(function (x) { return x.length > 0; });
  var locale = '';
  if (segs.length && LOCALE_SEGMENT_RE_.test(segs[0])) locale = segs.shift().toLowerCase() + '/';
  if (segs.length && segs[0].toLowerCase() === 'listing') return bad('That is a product listing link. Enter the link to the whole shop instead.');
  if (segs.length !== 2 || segs[0].toLowerCase() !== 'shop' || !SHOP_NAME_RE_.test(segs[1])) return bad();
  return { ok: true, url: 'https://www.etsy.com/' + locale + 'shop/' + segs[1] };
}

/** Store-name rules: trimmed, whitespace collapsed, 1-60 chars, no control chars. */
function normalizeStoreName_(raw) {
  if (typeof raw !== 'string') return { ok: false, message: 'Please enter a store name.' };
  var s = raw.replace(/\s+/g, ' ').trim();
  if (!s) return { ok: false, message: 'Store name cannot be empty.' };
  if (s.length > 60) return { ok: false, message: 'Store name must be 60 characters or fewer.' };
  if (/[\u0000-\u001f\u007f]/.test(s)) return { ok: false, message: 'Store name contains invalid characters.' };
  return { ok: true, name: s };
}

/** Whitelist payload validation. spec: {field: 'string'|'number'|'boolean'|'array', optional via trailing '?'} */
function validatePayload_(spec, payload) {
  var p = payload === undefined || payload === null ? {} : payload;
  if (typeof p !== 'object' || Array.isArray(p)) return 'Malformed request.';
  var key;
  for (key in p) {
    if (Object.prototype.hasOwnProperty.call(p, key) && !Object.prototype.hasOwnProperty.call(spec, key)) {
      return 'Unexpected field in request.';
    }
  }
  for (key in spec) {
    if (!Object.prototype.hasOwnProperty.call(spec, key)) continue;
    var t = spec[key];
    var optional = t.charAt(t.length - 1) === '?';
    var type = optional ? t.slice(0, -1) : t;
    var v = p[key];
    if (v === undefined || v === null) {
      if (optional) continue;
      return 'Missing field in request.';
    }
    if (type === 'array') { if (!Array.isArray(v)) return 'Malformed request.'; }
    else if (type === 'object') { if (typeof v !== 'object' || Array.isArray(v)) return 'Malformed request.'; }
    else if (type === 'number') { if (typeof v !== 'number' || !isFinite(v)) return 'Malformed request.'; }
    else if (typeof v !== type) return 'Malformed request.';
  }
  return '';
}
