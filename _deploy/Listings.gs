/**
 * Listings.gs — listing storage, validation workflow and completion logic.
 *
 * Sheet layout (sheet "Listings", row 1 = header):
 *   A Listing Link (any website) | B Listing ID | C Open Listing | D Notes | E Front & Back Done (V5.4; was "Images Done")
 *   F Date Added | G Date Completed                     <- visible daily workspace
 *   H Record ID | I Seq | J Status | K Reason | L Original Record ID | M Version | N Updated
 *                                                        <- hidden, protected internals
 *   O Close-ups Done (V5.4)                              <- visible, editable checkbox (only valid once E is TRUE)
 *   P Link Identity (V5.5)                               <- hidden, protected: normalized link identity used for duplicate detection
 *
 * V5.4 two-stage completion: fully done = E AND O. Old "Images Done" TRUE became E TRUE + O TRUE, so
 * column E needed no change. Date Completed (G) is set only when a row BECOMES fully done.
 *
 * Status: VALID | DUPLICATE | INVALID | ORPHAN
 * Identity of a record is its Record ID (UUID), never its row position.
 * Every mutation runs inside the script lock and re-checks duplicates inside it.
 */

var C_ = { URL: 0, ID: 1, OPEN: 2, NOTES: 3, DONE: 4, ADDED: 5, COMPLETED: 6, REC: 7, SEQ: 8, STATUS: 9, MSG: 10, ORIG: 11, VER: 12, UPD: 13, CLOSE: 14, IKEY: 15 };
var NCOLS_ = 16;
var MAX_BATCH_ = 500;
var MAX_NOTE_ = 5000;
var DATE_FORMAT_ = 'dd MMM yyyy, hh:mm:ss a';

/* ===================== row <-> record ===================== */

function str_(v) { return v === null || v === undefined ? '' : String(v); }

function rowToRec_(v, row) {
  return {
    row: row,
    url: str_(v[C_.URL]).trim(),
    listingId: str_(v[C_.ID]).trim(),
    notes: str_(v[C_.NOTES]),
    fb: v[C_.DONE] === true,                                   // Front & Back Done
    clRaw: v[C_.CLOSE] === true,                               // Close-ups cell exactly as stored
    cl: v[C_.DONE] === true && v[C_.CLOSE] === true,           // Close-ups can never be ON without Front & Back
    done: v[C_.DONE] === true && v[C_.CLOSE] === true,         // fully completed = both stages (derived, never independent)
    added: v[C_.ADDED] instanceof Date ? v[C_.ADDED] : null,
    completed: v[C_.COMPLETED] instanceof Date ? v[C_.COMPLETED] : null,
    recordId: str_(v[C_.REC]),
    seq: Number(v[C_.SEQ]) || 0,
    status: str_(v[C_.STATUS]),
    msg: str_(v[C_.MSG]),
    origId: str_(v[C_.ORIG]),
    version: Number(v[C_.VER]) || 0,
    updated: v[C_.UPD] instanceof Date ? v[C_.UPD] : null,
    pkey: str_(v[C_.IKEY])                                     // stored link identity ('' on rows that pre-date V5.5)
  };
}

function recToRow_(r) {
  var valid = r.status === 'VALID';
  return [
    r.url,
    r.listingId || '',
    valid && openUrlOf_(r.url) ? '=HYPERLINK("' + openUrlOf_(r.url) + '","Open")' : '',
    valid ? r.notes : '',
    valid ? !!r.fb : '',
    valid && r.added ? r.added : '',
    valid && r.done && r.completed ? r.completed : '',
    r.recordId,
    r.seq,
    r.status,
    r.msg || '',
    r.origId || '',
    r.version,
    r.updated || '',
    valid ? !!(r.fb && r.cl) : '',
    valid ? (recIdentity_(r) || '') : ''
  ];
}

function isBlankRec_(r) {
  return !r.url && !r.recordId && !r.listingId && !r.notes;
}

function needsAdoption_(r) {
  return (r.url && (!r.recordId || !r.status)) || (!r.url && r.recordId);
}

/* ===================== reading ===================== */

function readRecords_(sheet) {
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var values = sheet.getRange(2, 1, last - 1, NCOLS_).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var r = rowToRec_(values[i], i + 2);
    if (!isBlankRec_(r)) out.push(r);
  }
  return out;
}

function findRowByRecordId_(sheet, recordId) {
  var last = sheet.getLastRow();
  if (last < 2 || !recordId) return 0;
  var ids = sheet.getRange(2, C_.REC + 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === recordId) return i + 2;
  return 0;
}

/** Inside the lock: adopt rows typed/pasted directly in the sheet, then return all records. */
function loadForWrite_(store, sheet) {
  if (needsV55_(sheet.getParent())) migrateStoreV55_(store);   // first use of a not-yet-migrated store (we hold the lock)
  var recs = readRecords_(sheet);
  var targets = {};
  var any = false;
  recs.forEach(function (r) {
    if (needsAdoption_(r)) { targets[r.row] = { url: true }; any = true; }
  });
  if (any) {
    reconcileRows_(sheet, recs, targets);
    bumpRev_(store.id);
    recs = readRecords_(sheet);
  }
  return recs;
}

/* ===================== core entry evaluation ===================== */

/** Absolute http(s) URL to open for a saved link ('' when it cannot be parsed). Never built from a Listing ID. */
function openUrlOf_(url) {
  var p = parseListingUrl_(url);
  return p.ok ? p.open : '';
}

/** Normalized link identity of a record (duplicate key). Cached on the object; null when it cannot be established. */
function recIdentity_(r) {
  if (r.ikey === undefined) {
    if (r.pkey) r.ikey = r.pkey;                                   // written by the server; survives direct edits of the URL cell
    else {                                                         // row from before V5.5 (always an Etsy id): trust the URL only while it still matches the stored id
      var p = parseListingUrl_(r.url);
      r.ikey = p.ok && p.extractedId && p.extractedId === r.listingId ? p.identity : null;
    }
  }
  return r.ikey;
}

/** Listing IDs currently shown by VALID records of this store, optionally ignoring records that are being replaced. */
function usedIds_(recs, skip) {
  var used = {};
  recs.forEach(function (r) { if (r.status === 'VALID' && r.listingId && !(skip && skip(r))) used[r.listingId] = true; });
  return used;
}

/**
 * Per-operation context. `skip` excludes records that are being re-evaluated/replaced from the in-store ID set,
 * so a row never collides with its own old ID. The registry is opened lazily (only when an ID must be generated).
 */
function newCtx_(recs, sheet, skip) {
  var max = 0;
  recs.forEach(function (r) { if (r.seq > max) max = r.seq; });
  return {
    now: new Date(), nextSeq: max + 1,
    used: usedIds_(recs, skip),
    ssId: sheet && typeof sheet.getParent === 'function' ? sheet.getParent().getId() : '',
    reg: null, pending: []
  };
}

/** identity -> VALID record; the lowest persistent creation sequence wins. */
function buildIdMap_(recs) {
  var map = {};
  recs.slice().sort(function (a, b) { return a.seq - b.seq; }).forEach(function (r) {
    if (r.status !== 'VALID') return;
    var k = recIdentity_(r);
    if (k && !map[k]) map[k] = r;
  });
  return map;
}

/* ===================== permanent generated-ID registry (V5.5) =====================
 * A dedicated, owner-only Google Spreadsheet (its id is the single Script Property ID_REGISTRY_SSID) holds one row per
 * generated Listing ID: [Generated ID | Identity | Store spreadsheet | Created]. Rows are only ever appended — never
 * deleted, never reused — so IDs survive listing deletion, store deletion, redeploys and restarts. Every allocation
 * runs inside the script lock and the new rows are written BEFORE the listing row is confirmed (commitRegistry_).
 * The registry is never sent to any client and is not shared with anybody.
 */
var REGISTRY_PROP_ = 'ID_REGISTRY_SSID';
var REGISTRY_SHEET_ = 'Registry';
var GEN_ID_TRIES_ = 500;
var RANDOM_ = function () { return Math.random(); };   // tests replace this to force collisions

function openRegistry_() {
  var id = scriptProp_(REGISTRY_PROP_);
  var ss;
  if (id) {
    try { ss = SpreadsheetApp.openById(id); }
    catch (e) { throw apiError_('SERVER', 'The Listing ID registry is unavailable. Please try again in a moment.'); }   // never silently start a new one
  } else {
    ss = SpreadsheetApp.create('Listing Studio - Generated ID Registry (system file, do not edit or share)');
    var sh0 = ss.getSheets()[0];
    sh0.setName(REGISTRY_SHEET_);
    sh0.getRange(1, 1, 1, 4).setValues([['Generated ID', 'Link identity', 'Store spreadsheet', 'Created (ISO)']]);
    sh0.getRange(1, 1, Math.max(sh0.getMaxRows(), 2), 4).setNumberFormat('@');
    sh0.setFrozenRows(1);
    PropertiesService.getScriptProperties().setProperty(REGISTRY_PROP_, ss.getId());
  }
  var sh = ss.getSheetByName(REGISTRY_SHEET_);
  if (!sh) throw apiError_('SERVER', 'The Listing ID registry is unavailable. Please try again in a moment.');
  return sh;
}

function loadRegistry_(ctx) {
  if (ctx.reg) return ctx.reg;
  var sh = openRegistry_();
  var last = sh.getLastRow();
  var reg = { sheet: sh, ids: {}, byIdentity: {} };
  if (last >= 2) {
    sh.getRange(2, 1, last - 1, 2).getValues().forEach(function (row) {
      var gid = String(row[0]), ident = String(row[1]);
      if (!gid) return;
      reg.ids[gid] = true;
      (reg.byIdentity[ident] = reg.byIdentity[ident] || []).push(gid);
    });
  }
  ctx.reg = reg;
  return reg;
}

function newGeneratedId_() {
  var s = String(1 + Math.floor(RANDOM_() * 9));                 // 1-9: never a leading zero
  for (var i = 0; i < 11; i++) s += String(Math.floor(RANDOM_() * 10));
  return s;
}

/**
 * The Listing ID for a newly accepted link. Order: (1) an ID already permanently associated with this link
 * identity (re-added URL, same URL in another store), (2) a reliable ID extracted from the link, unless another record
 * in this store already shows it, (3) a freshly generated, registry-reserved 12-digit numeric ID.
 */
function assignListingId_(ctx, p) {
  var reg = loadRegistry_(ctx);
  var known = reg.byIdentity[p.identity] || [];
  for (var i = 0; i < known.length; i++) {
    if (!ctx.used[known[i]]) { ctx.used[known[i]] = true; return known[i]; }
  }
  if (p.extractedId && !ctx.used[p.extractedId]) { ctx.used[p.extractedId] = true; return p.extractedId; }
  for (var t = 0; t < GEN_ID_TRIES_; t++) {
    var c = newGeneratedId_();
    if (!/^[1-9][0-9]{11}$/.test(c)) continue;
    if (reg.ids[c] || ctx.used[c]) continue;
    reg.ids[c] = true;
    (reg.byIdentity[p.identity] = reg.byIdentity[p.identity] || []).push(c);
    ctx.used[c] = true;
    ctx.pending.push([c, p.identity, ctx.ssId, new Date().toISOString()]);
    return c;
  }
  throw apiError_('SERVER', 'A unique Listing ID could not be allocated. Nothing was saved. Please try again.');
}

/** Persists reserved IDs. Must run (inside the lock) before the listing rows that use them are written. */
function commitRegistry_(ctx) {
  if (!ctx || !ctx.pending.length) return;
  var sh = ctx.reg.sheet;
  var start = sh.getLastRow() + 1;
  ensureRows_(sh, start + ctx.pending.length);
  sh.getRange(start, 1, ctx.pending.length, 4).setNumberFormat('@').setValues(ctx.pending);
  ctx.pending = [];
}

/**
 * Decides what a (possibly changed) URL means for a row. `prev` is the record being
 * replaced (or null). Never mutates `prev`. Caller must add a VALID result to idMap.
 */
function applyEntry_(prev, rawUrl, idMap, ctx, keepNotes) {
  var url = String(rawUrl).trim().slice(0, MAX_URL_LENGTH_);
  var p = parseListingUrl_(url);
  var prevValid = !!prev && prev.status === 'VALID';
  var out = {
    row: prev ? prev.row : 0, url: url, listingId: '', notes: '', fb: false, cl: false, done: false, added: null, completed: null,
    recordId: '', seq: 0, status: '', msg: '', origId: '', version: 1, updated: ctx.now
  };

  if (p.ok) {
    out.ikey = p.identity;
    var existing = idMap[p.identity];
    if (existing && existing !== prev) {
      out.status = 'DUPLICATE';
      out.listingId = existing.listingId;        // shown so the admin can find the original; no new ID is generated
      out.origId = existing.recordId;
    } else if (prevValid && recIdentity_(prev) === p.identity) {
      // Same link identity (tracking params / scheme / www / locale / slug changed): keep ALL state, incl. the Listing ID.
      out.status = 'VALID';
      out.listingId = prev.listingId;
      out.recordId = prev.recordId; out.seq = prev.seq; out.notes = prev.notes; out.fb = prev.fb; out.cl = prev.cl; out.done = prev.done;
      out.added = prev.added; out.completed = prev.completed;
      out.version = prev.version + (prev.url === url ? 0 : 1);
      return out;
    } else {
      out.status = 'VALID';
      out.listingId = assignListingId_(ctx, p);
      out.added = ctx.now;
      if (keepNotes && prev) out.notes = prev.notes;
    }
  } else {
    out.status = 'INVALID';
    out.msg = p.code;
  }

  if (out.status !== 'VALID' && prev && !prevValid && prev.recordId) {
    out.recordId = prev.recordId; // error rows have no dependents; keep a stable id
    out.seq = prev.seq || ctx.nextSeq++;
  } else {
    out.recordId = Utilities.getUuid();
    out.seq = ctx.nextSeq++;
  }
  return out;
}

/** Records that pointed at `removedId` as their original can no longer silently inherit it. */
function orphanDependents_(recs, removedId, dirty) {
  recs.forEach(function (d) {
    if (d.status === 'DUPLICATE' && d.origId === removedId) {
      if (dirty[d.row] && dirty[d.row] !== d) return; // already re-evaluated this pass
      d.status = 'ORPHAN';
      d.origId = '';
      d.updated = new Date();
      dirty[d.row] = d;
    }
  });
}

/* ===================== writing ===================== */

function ensureRows_(sheet, lastNeeded) {
  var max = sheet.getMaxRows();
  if (lastNeeded > max) sheet.insertRowsAfter(max, lastNeeded - max + 50);
}

function groupContiguous_(recs) {
  var sorted = recs.slice().sort(function (a, b) { return a.row - b.row; });
  var groups = [];
  sorted.forEach(function (r) {
    var g = groups[groups.length - 1];
    if (g && g[g.length - 1].row + 1 === r.row) g.push(r); else groups.push([r]);
  });
  return groups;
}

/** Batched write: one setValues per contiguous block + one RangeList call per format. */
function writeRecords_(sheet, recs, ctx) {
  commitRegistry_(ctx);   // reserved IDs are durable BEFORE any row that uses them is written
  if (!recs.length) return;
  var validCells = [], otherCells = [];
  recs.forEach(function (r) { (r.status === 'VALID' ? validCells : otherCells).push('E' + r.row, 'O' + r.row); });
  if (otherCells.length) sheet.getRangeList(otherCells).clearDataValidations();
  if (validCells.length) sheet.getRangeList(validCells).insertCheckboxes();
  groupContiguous_(recs).forEach(function (g) {
    // Defense in depth: rows added later may not inherit the template's plain-text format, so
    // set it explicitly BEFORE writing. Text cells can never be parsed as formulas.
    sheet.getRange(g[0].row, 1, g.length, 2).setNumberFormat('@');
    sheet.getRange(g[0].row, 4, g.length, 1).setNumberFormat('@');
    sheet.getRange(g[0].row, 12, g.length, 1).setNumberFormat('@');
    sheet.getRange(g[0].row, 1, g.length, NCOLS_).setValues(g.map(recToRow_));
  });
}

function blankRows_(sheet, rows) {
  groupContiguous_(rows.map(function (r) { return { row: r }; })).forEach(function (g) {
    var rng = sheet.getRange(g[0].row, 1, g.length, NCOLS_);
    rng.clearDataValidations();
    rng.clearContent();
  });
}

/* ===================== reconcile (direct sheet edits + adoption) ===================== */

/**
 * targets: { sheetRow: {url:bool, done:bool, notes:bool} }
 * Re-validates rows whose URL was typed/pasted directly in the sheet and keeps the
 * completion timestamp consistent with the checkbox. Idempotent.
 */
function reconcileRows_(sheet, recs, targets) {
  var idMap = {};
  var toEval = [];

  recs.forEach(function (r) {
    var t = targets[r.row];
    if (t && (t.url || !r.recordId || !r.status)) {
      var p = parseListingUrl_(r.url);
      var same = r.recordId && r.status === 'VALID' && p.ok && recIdentity_(r) === p.identity;
      if (!same) { toEval.push(r); return; }
    }
  });
  var evalSet = {};
  toEval.forEach(function (r) { evalSet[r.row] = true; });
  var ctx = newCtx_(recs, sheet, function (r) { return evalSet[r.row]; });
  var base = buildIdMap_(recs.filter(function (r) { return !evalSet[r.row]; }));
  for (var k in base) idMap[k] = base[k];

  var dirty = {};
  var blanks = [];
  toEval.sort(function (a, b) { return a.row - b.row; }).forEach(function (r) {
    var wasValidId = r.status === 'VALID' ? r.recordId : '';
    if (!r.url) {
      blanks.push(r.row);
      if (wasValidId) orphanDependents_(recs, wasValidId, dirty);
      return;
    }
    var out = applyEntry_(r, r.url, idMap, ctx, true);
    out.row = r.row;
    if (out.status === 'VALID') idMap[out.ikey] = out;
    dirty[r.row] = out;
    if (wasValidId && out.recordId !== wasValidId) orphanDependents_(recs, wasValidId, dirty);
  });

  recs.forEach(function (r) {
    var t = targets[r.row];
    if (!t || evalSet[r.row]) return;
    if (dirty[r.row] && dirty[r.row] !== r) return;
    if (t.done) {
      if (r.status === 'VALID') {
        // direct sheet edit: Close-ups without Front & Back is not a supported state -> repaired here
        if (r.clRaw !== (r.fb && r.cl) && (r.clRaw || r.fb)) { dirty[r.row] = r; }
        if (r.clRaw && !r.fb) { r.cl = false; r.done = false; dirty[r.row] = r; }
        if (r.done && !r.completed) { r.completed = ctx.now; r.updated = ctx.now; dirty[r.row] = r; }
        else if (!r.done && r.completed) { r.completed = null; r.updated = ctx.now; dirty[r.row] = r; }
      } else if (r.fb || r.clRaw || r.done) {
        r.fb = false; r.cl = false; r.done = false; dirty[r.row] = r;
      }
    }
    if (t.notes) {
      if (r.status === 'VALID') { r.version += 1; r.updated = ctx.now; }
      else r.notes = '';
      dirty[r.row] = r;
    }
  });

  var list = [];
  for (var row in dirty) list.push(dirty[row]);
  writeRecords_(sheet, list, ctx);
  if (blanks.length) blankRows_(sheet, blanks);
  return list.length + blanks.length > 0;
}

/* ===================== views ===================== */

function fmtDate_(d) {
  return d instanceof Date ? Utilities.formatDate(d, DISPLAY_TZ_, DATE_FORMAT_) : '';
}

function errorView_(r, byId) {
  if (r.status === 'DUPLICATE') {
    var orig = byId[r.origId];
    if (orig && orig.status === 'VALID') {
      return {
        kind: 'duplicate',
        heading: 'Duplicate Listing Detected!',
        message: 'Listing ID ' + r.listingId + ' already exists in row ' + (orig.row - 1) + '. This listing cannot be marked as Done.',
        originalId: orig.recordId,
        originalRow: orig.row - 1,
        originalDone: !!orig.done,
        originalState: orig.done ? 'Completed' : 'Remaining'
      };
    }
  }
  if (r.status === 'DUPLICATE' || r.status === 'ORPHAN') {
    return {
      kind: 'orphan',
      heading: 'Original Listing Removed',
      message: 'The original listing for ID ' + r.listingId + ' was removed or changed. Edit the link to validate this entry again, or clear it.'
    };
  }
  return { kind: 'invalid', heading: 'Invalid Listing URL!', message: INVALID_URL_MESSAGE_ };
}

function recView_(r, role, byId) {
  var valid = r.status === 'VALID';
  var admin = role === 'admin';
  return {
    id: r.recordId,
    n: r.row - 1,
    url: r.url,
    listingId: r.listingId,
    canonicalUrl: valid ? openUrlOf_(r.url) : '',
    notes: valid ? r.notes : '',
    done: valid && !!r.done,
    fb: valid && !!r.fb,
    cl: valid && !!r.cl,
    status: r.status,
    version: r.version,
    added: admin && valid ? fmtDate_(r.added) : '',
    addedDay: admin && valid && r.added ? Utilities.formatDate(r.added, DISPLAY_TZ_, 'yyyy-MM-dd') : '',   // Date Added filter (Asia/Karachi); admins only
    completed: admin && valid && r.done ? fmtDate_(r.completed) : '',
    error: valid ? null : errorView_(r, byId)
  };
}

function buildState_(store, role, email, recs, rev) {
  var byId = {};
  recs.forEach(function (r) { byId[r.recordId] = r; });
  var counts = { total: 0, completed: 0, remaining: 0, errors: 0 };
  var records = [];
  recs.slice().sort(function (a, b) { return a.row - b.row; }).forEach(function (r) {
    var valid = r.status === 'VALID';
    if (valid) { counts.total++; if (r.done) counts.completed++; else counts.remaining++; }
    else counts.errors++;
    if (role !== 'admin' && !valid) return; // team members never receive error records
    records.push(recView_(r, role, byId));
  });
  if (role !== 'admin') delete counts.errors;
  return {
    store: { name: store.name },
    role: role,
    email: email,
    rev: rev,
    counts: counts,
    records: records
  };
}

/* ===================== operations ===================== */

function getState_(store, role, email) {
  var rev = getRev_(store.id);
  var h = openStoreSheet_(store);
  if (needsV55_(h.ss)) { withLock_(function () { if (needsV55_(h.ss)) migrateStoreV55_(store); }); rev = getRev_(store.id); }
  var recs = readRecords_(h.sheet);
  if (recs.some(needsAdoption_)) {
    recs = withLock_(function () { return loadForWrite_(store, h.sheet); });
    rev = getRev_(store.id);
  }
  return buildState_(store, role, email, recs, rev);
}

function addListings_(store, role, email, urls) {
  if (urls.length > MAX_BATCH_) throw apiError_('INVALID', 'Please add at most ' + MAX_BATCH_ + ' links at a time.');
  var cleaned = [];
  for (var i = 0; i < urls.length; i++) {
    if (typeof urls[i] !== 'string') throw apiError_('INVALID', 'Malformed request.');
    var t = urls[i].trim();
    if (t) cleaned.push(t);
  }
  if (!cleaned.length) throw apiError_('INVALID', 'Paste at least one listing link.');

  return withLock_(function () {
    var h = openStoreSheet_(store);
    var recs = loadForWrite_(store, h.sheet);
    var ctx = newCtx_(recs, h.sheet);
    var idMap = buildIdMap_(recs); // authoritative duplicate check (by normalized link identity), INSIDE the lock
    var last = h.sheet.getLastRow();
    var start = last < 2 ? 2 : last + 1;
    var added = [];
    var results = [];
    cleaned.forEach(function (u, idx) {
      var out = applyEntry_(null, u, idMap, ctx, false);
      out.row = start + idx;
      if (out.status === 'VALID') idMap[out.ikey] = out;
      added.push(out);
      results.push({ id: out.recordId, status: out.status, listingId: out.listingId });
    });
    ensureRows_(h.sheet, start + added.length - 1);
    writeRecords_(h.sheet, added, ctx);
    var rev = bumpRev_(store.id);
    return { results: results, state: buildState_(store, role, email, recs.concat(added), rev) };
  });
}

/**
 * V5.4 two-stage completion. stage: 'frontBack' | 'closeups'. Runs inside the script lock on a FRESH read of
 * the row, so concurrent / stale / manipulated requests can never leave Close-ups ON without Front & Back.
 *   frontBack ON  -> blue (partial); Close-ups unchanged
 *   frontBack OFF -> both OFF (atomic reset); Date Completed cleared
 *   closeups ON   -> requires Front & Back; row becomes fully done; Date Completed recorded ONCE
 *   closeups OFF  -> back to partial; Date Completed cleared
 * Repeating a request that changes nothing never rewrites the timestamp.
 */
function setStage_(store, role, recordId, stage, value) {
  if (stage !== 'frontBack' && stage !== 'closeups') throw apiError_('INVALID', 'Unknown completion stage.');
  return withLock_(function () { return applyStage_(store, role, recordId, stage, value); });
}

/** The locked body of setStage_. LockService locks are not re-entrant: only call this while holding the lock. */
function applyStage_(store, role, recordId, stage, value) {
  {
    var h = openStoreSheet_(store);
    var row = findRowByRecordId_(h.sheet, recordId);
    if (!row) throw apiError_('NOT_FOUND', 'This listing no longer exists. Refreshing…');
    var rec = rowToRec_(h.sheet.getRange(row, 1, 1, NCOLS_).getValues()[0], row);
    if (rec.status !== 'VALID') {
      throw apiError_('NOT_ALLOWED', 'This listing has an error and cannot be marked as done.');
    }
    var fb = rec.fb, cl = rec.cl;
    if (stage === 'frontBack') {
      fb = value;
      if (!value) cl = false;
    } else {
      if (value && !fb) throw apiError_('NOT_ALLOWED', 'Complete Front & Back first.');
      cl = value;
    }
    var wasDone = rec.done, nowDone = fb && cl;
    var stored = rec.clRaw === (rec.fb && rec.cl);   // sheet cell already consistent with the normalised value
    if (fb === rec.fb && cl === rec.cl && stored) {   // nothing changes: timestamps preserved
      return { record: recView_(rec, role, {}), rev: getRev_(store.id), changed: false };
    }
    var now = new Date();
    h.sheet.getRange(row, C_.DONE + 1).setValue(fb);
    h.sheet.getRange(row, C_.CLOSE + 1).setValue(fb && cl);
    if (nowDone && !wasDone) { h.sheet.getRange(row, C_.COMPLETED + 1).setValue(now); rec.completed = now; }
    else if (!nowDone) { h.sheet.getRange(row, C_.COMPLETED + 1).setValue(''); rec.completed = null; }
    h.sheet.getRange(row, C_.UPD + 1).setValue(now);
    rec.fb = fb; rec.cl = fb && cl; rec.clRaw = rec.cl; rec.done = nowDone;
    var rev = bumpRev_(store.id);
    return { record: recView_(rec, role, {}), rev: rev, changed: true };
  }
}

/** Legacy single-toggle request (old open browser tabs): maps onto both stages, never a third state. */
function setDone_(store, role, recordId, done) {
  return withLock_(function () {
    var r1 = applyStage_(store, role, recordId, 'frontBack', done);
    if (!done) return r1;
    var r2 = applyStage_(store, role, recordId, 'closeups', true);
    r2.changed = r1.changed || r2.changed;
    return r2;
  });
}

function updateUrl_(store, role, email, recordId, url, expectedVersion, confirm) {
  if (!String(url).trim()) throw apiError_('INVALID', 'Enter a link, or use Clear to remove this entry.');
  return withLock_(function () {
    var h = openStoreSheet_(store);
    var recs = loadForWrite_(store, h.sheet);
    var rec = null;
    recs.forEach(function (r) { if (r.recordId === recordId) rec = r; });
    if (!rec) throw apiError_('NOT_FOUND', 'This entry no longer exists. Refreshing…');
    if (rec.version !== expectedVersion) {
      throw apiError_('CONFLICT', 'This listing was changed by someone else. The latest version has been loaded.');
    }
    var ctx = newCtx_(recs, h.sheet, function (x) { return x === rec; });
    var idMap = buildIdMap_(recs);
    var out = applyEntry_(rec, url, idMap, ctx, false);
    var identityChanged = rec.status === 'VALID' && out.recordId !== rec.recordId;
    if (identityChanged && (rec.notes || rec.done) && !confirm) {
      throw apiError_('CONFIRM_REQUIRED',
        'Changing to a different listing will discard this listing\'s notes and completion status.');
    }
    out.row = rec.row;
    var dirty = {};
    dirty[rec.row] = out;
    if (identityChanged) orphanDependents_(recs, rec.recordId, dirty);
    var list = [];
    for (var k in dirty) list.push(dirty[k]);
    writeRecords_(h.sheet, list, ctx);
    var rev = bumpRev_(store.id);
    var all = recs.map(function (r) { return r.row === out.row ? out : r; });
    return { state: buildState_(store, role, email, all, rev), focusId: out.recordId };
  });
}

function saveNote_(store, recordId, note, expectedVersion) {
  if (note.length > MAX_NOTE_) throw apiError_('INVALID', 'Notes can be at most ' + MAX_NOTE_ + ' characters.');
  var clean = note.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  return withLock_(function () {
    var h = openStoreSheet_(store);
    var row = findRowByRecordId_(h.sheet, recordId);
    if (!row) throw apiError_('NOT_FOUND', 'This listing no longer exists. Refreshing…');
    var rec = rowToRec_(h.sheet.getRange(row, 1, 1, NCOLS_).getValues()[0], row);
    if (rec.status !== 'VALID') throw apiError_('NOT_ALLOWED', 'Notes can only be added to valid listings.');
    if (rec.version !== expectedVersion) {
      throw apiError_('CONFLICT', 'This note was changed by someone else. The latest version has been loaded.');
    }
    var now = new Date();
    h.sheet.getRange(row, C_.NOTES + 1).setNumberFormat('@').setValue(clean);
    h.sheet.getRange(row, C_.VER + 1, 1, 2).setValues([[rec.version + 1, now]]);
    rec.notes = clean; rec.version += 1;
    var rev = bumpRev_(store.id);
    return { record: recView_(rec, 'admin', {}), rev: rev };
  });
}

function removeRecord_(store, role, email, recordId, confirm, expectedListingId) {
  return withLock_(function () {
    var h = openStoreSheet_(store);
    var recs = loadForWrite_(store, h.sheet);
    var rec = null;
    recs.forEach(function (r) { if (r.recordId === recordId) rec = r; });
    // A repeated request (double click, retry) finds nothing and deletes nothing.
    if (!rec) throw apiError_('NOT_FOUND', 'This entry no longer exists. Refreshing…');
    // Stale screen guard: the record id is the identity; the listing id must still match too.
    if (expectedListingId && rec.listingId !== expectedListingId) {
      throw apiError_('CONFLICT', 'This listing was changed by someone else. The latest version has been loaded.');
    }
    if (rec.status === 'VALID' && !confirm) {
      throw apiError_('CONFIRM_REQUIRED', 'Removing this listing permanently deletes its notes and completion status.');
    }
    var dirty = {};
    if (rec.status === 'VALID') orphanDependents_(recs, rec.recordId, dirty);
    var list = [];
    for (var k in dirty) list.push(dirty[k]);
    writeRecords_(h.sheet, list);
    h.sheet.deleteRow(rec.row);
    var remaining = recs.filter(function (r) { return r !== rec; });
    remaining.forEach(function (r) { if (r.row > rec.row) r.row -= 1; });
    var rev = bumpRev_(store.id);
    return { state: buildState_(store, role, email, remaining, rev), deleted: { id: rec.recordId, listingId: rec.listingId } };
  });
}

/**
 * V5.2 — administrator "Edit Listing" dialog: link + notes in ONE locked operation.
 * Unlike updateUrl_, an invalid or duplicate replacement is REFUSED (never written), so a good
 * record can never be overwritten by an error state. The Listing ID is always derived from
 * the link; the client cannot supply one.
 *   same Listing ID (slug / tracking / locale changed): Date Added, Date Completed, completion
 *     and record identity are all preserved; notes change only if explicitly edited.
 *   different Listing ID: needs confirm:true; completion OFF, new Date Added, no Date Completed;
 *     notes kept or cleared according to notesChoice ('retain' | 'clear').
 */
function editListing_(store, role, email, p) {
  var rawUrl = String(p.url || '').trim();
  if (!rawUrl) throw apiError_('INVALID', 'Enter a listing link.');
  var hasNote = typeof p.note === 'string';
  if (hasNote && p.note.length > MAX_NOTE_) throw apiError_('INVALID', 'Notes can be at most ' + MAX_NOTE_ + ' characters.');
  var note = hasNote ? p.note.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '') : null;
  var choice = p.notesChoice;
  if (choice !== undefined && choice !== 'retain' && choice !== 'clear') throw apiError_('INVALID', 'Malformed request.');

  return withLock_(function () {
    var h = openStoreSheet_(store);
    var recs = loadForWrite_(store, h.sheet);
    var rec = null;
    recs.forEach(function (r) { if (r.recordId === p.recordId) rec = r; });
    if (!rec) throw apiError_('NOT_FOUND', 'This entry no longer exists. Refreshing…');
    if (rec.version !== p.expectedVersion) {
      throw apiError_('CONFLICT', 'This listing was changed by someone else. The latest version has been loaded.');
    }
    var parsed = parseListingUrl_(rawUrl.slice(0, MAX_URL_LENGTH_));
    if (!parsed.ok) throw apiError_('INVALID', INVALID_URL_MESSAGE_);

    var idMap = buildIdMap_(recs);
    var holder = idMap[parsed.identity];
    if (holder && holder !== rec) {
      throw apiError_('DUPLICATE', 'Listing ID ' + holder.listingId + ' already exists in row ' + (holder.row - 1) + '. Duplicate listings cannot be saved.');
    }

    var ctx = newCtx_(recs, h.sheet, function (x) { return x === rec; });
    var prevValid = rec.status === 'VALID';
    var out, dirty = {};

    if (prevValid && recIdentity_(rec) === parsed.identity) {
      var url = rawUrl.slice(0, MAX_URL_LENGTH_);
      var newNotes = hasNote ? note : rec.notes;
      if (url === rec.url && newNotes === rec.notes) {
        return { state: buildState_(store, role, email, recs, getRev_(store.id)), focusId: rec.recordId, changed: false, identityChanged: false };
      }
      out = Object.assign({}, rec, { url: url, notes: newNotes, version: rec.version + 1, updated: ctx.now });
    } else {
      if (prevValid && p.confirm !== true) {
        throw apiError_('CONFIRM_REQUIRED', 'This changes the listing from ID ' + rec.listingId + ' to a different listing.');
      }
      var keepable = hasNote ? note : (prevValid ? rec.notes : '');
      if (prevValid && keepable && !choice) throw apiError_('INVALID', 'Choose whether to keep or clear the existing notes.');
      out = applyEntry_(rec, rawUrl, idMap, ctx, false);   // VALID: new identity, new Date Added, not done
      out.row = rec.row;
      out.notes = choice === 'clear' ? '' : keepable;
      if (prevValid) orphanDependents_(recs, rec.recordId, dirty);
    }
    dirty[rec.row] = out;
    var list = [];
    for (var k in dirty) list.push(dirty[k]);
    writeRecords_(h.sheet, list, ctx);
    var rev = bumpRev_(store.id);
    var all = recs.map(function (r) { return dirty[r.row] || r; });
    return { state: buildState_(store, role, email, all, rev), focusId: out.recordId, changed: true, identityChanged: out.recordId !== rec.recordId };
  });
}
