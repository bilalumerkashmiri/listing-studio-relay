/**
 * Setup.gs — one-time project setup, master template and new-store registration.
 * Run these functions from the Apps Script editor (Run button) as the OWNER.
 * Everything here is idempotent: running it twice never duplicates headers,
 * triggers, formatting rules, protections or records.
 */

/* ---- Edit these, then run registerNewStore() ---- */
var NEW_STORE = {
  spreadsheetId: '',                 // ID of the COPY of the master template (from its URL)
  name: 'My Etsy Store',
  admins: ['owner@example.com'],     // Google accounts that manage listings
  team: ['designer@example.com'],    // Google accounts that only tick "Images Done"
  existingData: ''                   // only needed if the copy already holds rows: 'EMPTY' or 'PRESERVE'
};

/* ---- Edit these, then run updateStoreAccess() ---- */
var ACCESS_UPDATE = {
  storeId: '',
  admins: [],
  team: []
};

/**
 * SECURITY: every top-level function whose name does not end in "_" can be invoked by ANY
 * visitor of the web app through google.script.run, because the app runs as the owner.
 * The functions below exist only to be run by the owner from the Apps Script editor, so each
 * one starts with assertOwnerCaller_(): the caller must be the verified owner. An anonymous or
 * signed-in-but-not-owner web visitor gets an empty / different active-user email and is refused
 * before anything is read or changed.
 */
function assertOwnerCaller_() {
  var caller = '';
  try { caller = String(Session.getActiveUser().getEmail() || '').toLowerCase(); } catch (e) { caller = ''; }
  var owner = scriptProp_('OWNER_EMAIL').toLowerCase();
  var effective = '';
  try { effective = String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); } catch (e2) { effective = ''; }
  var expected = owner || effective; // first run: OWNER_EMAIL not recorded yet
  if (!caller || !expected || caller !== expected) {
    throw new Error('Not authorized.');
  }
}

var PROTECT_DESC_ = 'Listing Studio: automatic fields';
var EMAIL_RE_ = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Step 1 (once). Creates the signing key and records the owner. Safe to re-run. */
function initializeProject() {
  assertOwnerCaller_();
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SIGNING_KEY')) {
    props.setProperty('SIGNING_KEY', Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid());
  }
  if (!props.getProperty('OWNER_EMAIL')) {
    props.setProperty('OWNER_EMAIL', Session.getEffectiveUser().getEmail());
  }
  if (!props.getProperty('AUTH_MODE')) props.setProperty('AUTH_MODE', 'SESSION');
  Logger.log('Initialized. Next: add OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET and WEBAPP_URL under Project Settings > Script properties, then run checkConfiguration().');
  return checkConfiguration();
}

/** Invalidates every signed-in session immediately. */
function rotateSigningKey() {
  assertOwnerCaller_();
  PropertiesService.getScriptProperties().setProperty('SIGNING_KEY', Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid());
  Logger.log('Signing key rotated. All users must sign in again.');
}

/** Reports configuration status without printing secrets. */
function checkConfiguration() {
  assertOwnerCaller_();
  var mode = getAuthMode_();
  var report = {
    authMode: mode,
    signingKey: scriptProp_('SIGNING_KEY').length >= 32 ? 'ok' : 'MISSING (run initializeProject)',
    ownerEmail: scriptProp_('OWNER_EMAIL') || 'MISSING (run initializeProject)',
    oauthClientId: scriptProp_('OAUTH_CLIENT_ID') ? 'set' : (mode === 'SESSION' ? 'MISSING' : 'not needed'),
    oauthClientSecret: scriptProp_('OAUTH_CLIENT_SECRET') ? 'set' : (mode === 'SESSION' ? 'MISSING' : 'not needed'),
    webappUrl: scriptProp_('WEBAPP_URL') || (mode === 'SESSION' ? 'MISSING' : 'not needed'),
    oauthRedirectUri: scriptProp_('OAUTH_REDIRECT_URI') || '(not set: the web app URL is used)',
    masterTemplate: scriptProp_('MASTER_TEMPLATE_ID') ? 'set' : 'MISSING (run createMasterTemplate)',
    triggersUsed: ScriptApp.getProjectTriggers().length + ' of ' + MAX_TRIGGERS_,
    stores: listStores_().map(function (s) {
      return {
        id: s.id, name: s.name, spreadsheetId: s.spreadsheetId, admins: s.admins.length, team: s.team.length,
        url: scriptProp_('WEBAPP_URL') ? scriptProp_('WEBAPP_URL') + '?store=' + s.id : '(set WEBAPP_URL first)'
      };
    })
  };
  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

/** Creates (or repairs) "Listing Studio — Master Template": clean, unregistered, zero rows. */
function createMasterTemplate() {
  assertOwnerCaller_();
  var props = PropertiesService.getScriptProperties();
  var ss = null;
  var existingId = props.getProperty('MASTER_TEMPLATE_ID');
  if (existingId) {
    try { ss = SpreadsheetApp.openById(existingId); } catch (e) { ss = null; }
  }
  if (!ss) {
    ss = SpreadsheetApp.create('Listing Studio — Master Template');
    props.setProperty('MASTER_TEMPLATE_ID', ss.getId());
  }
  prepareSpreadsheet_(ss, '');
  Logger.log('Master template: ' + ss.getUrl() + '\nMake a copy of it for each Etsy store.');
  return ss.getUrl();
}

/** Registers the copy described in NEW_STORE. Re-running updates name/access, nothing else. */
function registerNewStore() {
  assertOwnerCaller_();
  var r = registerStore_(NEW_STORE);
  Logger.log(JSON.stringify(r, null, 2));
  return r;
}

function updateStoreAccess() {
  assertOwnerCaller_();
  var store = getStore_(ACCESS_UPDATE.storeId);
  if (!store) throw new Error('Unknown storeId.');
  var admins = normEmails_(ACCESS_UPDATE.admins);
  if (!admins.length) throw new Error('At least one administrator is required.');
  var team = normEmails_(ACCESS_UPDATE.team);
  store.members = membersFromLists_(admins, team, store.members);
  saveStore_(store);
  Logger.log('Access updated for ' + store.name + ': ' + admins.length + ' admin(s), ' + team.length + ' team member(s).');
}

/* ===================== internals ===================== */

function normEmails_(arr) {
  var seen = {};
  var out = [];
  (arr || []).forEach(function (x) {
    var e = String(x || '').trim().toLowerCase();
    if (!e) return;
    if (!EMAIL_RE_.test(e)) throw new Error('Invalid email address: ' + x);
    if (e === 'owner@example.com' || e === 'designer@example.com') throw new Error('Replace the example email addresses in NEW_STORE first.');
    if (!seen[e]) { seen[e] = true; out.push(e); }
  });
  return out;
}

function registerStore_(cfg) {
  if (scriptProp_('SIGNING_KEY').length < 32) throw new Error('Run initializeProject() first.');
  var ssId = String(cfg.spreadsheetId || '').trim();
  if (!/^[A-Za-z0-9_-]{20,}$/.test(ssId)) throw new Error('NEW_STORE.spreadsheetId is missing or malformed.');
  var nm = normalizeStoreName_(cfg.name);
  if (!nm.ok) throw new Error(nm.message);
  var admins = normEmails_(cfg.admins);
  var team = normEmails_(cfg.team);
  if (!admins.length) throw new Error('At least one administrator email is required.');
  if (ssId === scriptProp_('MASTER_TEMPLATE_ID')) {
    throw new Error('That is the master template itself. Make a copy of it and register the copy.');
  }

  var ss = SpreadsheetApp.openById(ssId);
  var webUrl = scriptProp_('WEBAPP_URL');
  var existing = findStoreBySpreadsheetId_(ssId);

  if (existing) {
    // Idempotent re-run: never clears data. Only name/access are updated and automation repaired.
    existing.name = nm.name;
    existing.members = membersFromLists_(admins, team, existing.members);
    saveStore_(existing);
    prepareSpreadsheet_(ss, existing.id);
    installEditTrigger_(ssId);
    try { ss.rename(nm.name); } catch (e) { /* optional */ }
    return { created: false, storeId: existing.id, name: nm.name, url: webUrl ? webUrl + '?store=' + existing.id : '(set WEBAPP_URL)' };
  }

  var meta = ss.getSheetByName(META_SHEET_);
  var stamp = meta ? String(meta.getRange(1, 2).getValue()) : '';
  var sheet = ss.getSheetByName(LISTINGS_SHEET_);
  var hasData = !!sheet && sheet.getLastRow() > 1;
  var fromOtherStore = !!stamp && !!getStore_(stamp);
  if (hasData || fromOtherStore) {
    if (cfg.existingData !== 'EMPTY' && cfg.existingData !== 'PRESERVE') {
      throw new Error('This spreadsheet already contains listing data' + (fromOtherStore ? ' copied from another store' : '') +
        '. Set NEW_STORE.existingData to "EMPTY" (start this store with no listings) or "PRESERVE" (keep the rows). Nothing was changed.');
    }
    if (cfg.existingData === 'EMPTY' && sheet) {
      var max = sheet.getMaxRows();
      if (max > 1) {
        sheet.getRange(2, 1, max - 1, NCOLS_).clearDataValidations();
        sheet.getRange(2, 1, max - 1, NCOLS_).clearContent();
      }
    }
  }

  var id;
  do { id = Utilities.getUuid().replace(/-/g, '').slice(0, 12); } while (getStore_(id));
  var store = { id: id, spreadsheetId: ssId, name: nm.name, members: membersFromLists_(admins, team, []) };
  var stamp0 = new Date().toISOString();
  store.members.forEach(function (m) { m.added = stamp0; m.by = scriptProp_('OWNER_EMAIL').toLowerCase(); });
  saveStore_(store);                   // registry first, so a failed re-run repairs instead of duplicating
  prepareSpreadsheet_(ss, id);
  installEditTrigger_(ssId);
  try { ss.rename(nm.name); } catch (e2) { /* optional */ }
  return { created: true, storeId: id, name: nm.name, url: webUrl ? webUrl + '?store=' + id : '(set WEBAPP_URL)' };
}

/** Builds / repairs the Listings sheet and hidden _Meta stamp. Idempotent. */
function prepareSpreadsheet_(ss, storeId) {
  ss.setSpreadsheetTimeZone(DISPLAY_TZ_);
  var sheet = ss.getSheetByName(LISTINGS_SHEET_);
  if (!sheet) sheet = ss.insertSheet(LISTINGS_SHEET_, 0);

  var headers = ['Listing Link', 'Listing ID', 'Open Listing', 'Notes', 'Front & Back Done', 'Date Added', 'Date Completed',
    'Record ID', 'Seq', 'Status', 'Reason', 'Original Record ID', 'Version', 'Updated', 'Close-ups Done', 'Link Identity'];
  sheet.getRange(1, 1, 1, NCOLS_).setValues([headers]);

  var maxRows = Math.max(sheet.getMaxRows(), 500);
  if (sheet.getMaxRows() < maxRows) sheet.insertRowsAfter(sheet.getMaxRows(), maxRows - sheet.getMaxRows());
  var maxCols = sheet.getMaxColumns();
  if (maxCols < NCOLS_) sheet.insertColumnsAfter(maxCols, NCOLS_ - maxCols);

  sheet.getRange(1, 15).setBackground('#203B30').setFontColor('#FFFFFF').setFontWeight('bold').setVerticalAlignment('middle');
  sheet.getRange(1, 1, 1, 7).setBackground('#203B30').setFontColor('#FFFFFF').setFontWeight('bold').setVerticalAlignment('middle');
  sheet.getRange(1, 8, 1, 7).setBackground('#E0E5E1').setFontColor('#728579').setFontWeight('bold');
  sheet.setFrozenRows(1);
  sheet.setRowHeight(1, 34);
  sheet.setRowHeights(2, maxRows - 1, 30);
  sheet.getRange(2, 1, maxRows - 1, 7).setVerticalAlignment('middle').setFontColor('#34423A');
  sheet.getRange(2, 1, maxRows - 1, 7).setBorder(false, false, true, false, false, false, '#E0E5E1', SpreadsheetApp.BorderStyle.SOLID);
  sheet.setHiddenGridlines(true);

  // Plain-text columns: a pasted "=cmd()" or "+1" is stored as text and can never run as a formula.
  sheet.getRange(2, 1, maxRows - 1, 2).setNumberFormat('@');
  sheet.getRange(2, 4, maxRows - 1, 1).setNumberFormat('@').setWrap(true);
  sheet.getRange(2, 6, maxRows - 1, 2).setNumberFormat('dd mmm yyyy, hh:mm:ss AM/PM');
  sheet.getRange(2, 12, maxRows - 1, 1).setNumberFormat('@');

  var widths = [340, 130, 80, 260, 120, 190, 190];
  widths.forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });
  sheet.setColumnWidth(C_.CLOSE + 1, 120);
  sheet.getRange(2, C_.CLOSE + 1, maxRows - 1, 1).setHorizontalAlignment('center').setVerticalAlignment('middle');
  sheet.getRange(2, 3, maxRows - 1, 1).setHorizontalAlignment('center');
  sheet.getRange(2, 5, maxRows - 1, 1).setHorizontalAlignment('center');
  sheet.hideColumns(8, 7);
  sheet.hideColumns(C_.IKEY + 1, 1);
  sheet.getRange(1, C_.IKEY + 1).setBackground('#E0E5E1').setFontColor('#728579').setFontWeight('bold');

  applyRowColors54_(sheet, maxRows);

  // Protect automatic fields (owner only). Real protection, not just hidden columns.
  sheet.getProtections(SpreadsheetApp.ProtectionType.RANGE).forEach(function (p) {
    if (p.getDescription() === PROTECT_DESC_) p.remove();
  });
  var me = Session.getEffectiveUser();
  [sheet.getRange(1, 1, 1, NCOLS_), sheet.getRange(1, 2, maxRows, 2), sheet.getRange(1, 6, maxRows, 9), sheet.getRange(1, C_.IKEY + 1, maxRows, 1)].forEach(function (r) {
    var prot = r.protect().setDescription(PROTECT_DESC_);
    prot.addEditor(me);
    prot.removeEditors(prot.getEditors().filter(function (u) { return u.getEmail() !== me.getEmail(); }));
    if (prot.canDomainEdit()) prot.setDomainEdit(false);
  });

  // Hidden identity stamp: ties this spreadsheet to exactly one registered store.
  var meta = ss.getSheetByName(META_SHEET_) || ss.insertSheet(META_SHEET_);
  meta.getRange(1, 1, 3, 2).setValues([
    ['storeId', storeId || ''],
    ['spreadsheetId', storeId ? ss.getId() : ''],
    ['note', 'Managed by Listing Studio. Do not edit.']
  ]);
  meta.hideSheet();
  upgradeData54_(sheet, meta);   // first time only: Close-ups := Front & Back for rows that were already done
  if (sheet.getLastRow() < 2 && !String(meta.getRange(5, 2).getValue() || '')) meta.getRange(5, 1, 1, 2).setValues([[SCHEMA_KEY55_, SCHEMA_V55_]]);   // brand-new store: nothing to revalidate

  var first = ss.getSheets()[0];
  if (first && first.getName() !== LISTINGS_SHEET_) ss.setActiveSheet(sheet);
  var stray = ss.getSheetByName('Sheet1');
  if (stray && stray.getLastRow() === 0 && ss.getSheets().length > 2) ss.deleteSheet(stray);
}

/** One installable edit trigger per store spreadsheet. */
function installEditTrigger_(spreadsheetId) {
  var exists = ScriptApp.getProjectTriggers().some(function (t) {
    return t.getHandlerFunction() === 'onSheetEdit' &&
      t.getTriggerSourceId() === spreadsheetId &&
      t.getEventType() === ScriptApp.EventType.ON_EDIT;
  });
  if (!exists) ScriptApp.newTrigger('onSheetEdit').forSpreadsheet(spreadsheetId).onEdit().create();
}


/* ===================== V5.4 two-stage completion: schema + safe migration ===================== */

var SCHEMA_KEY_ = 'schema';
var SCHEMA_V54_ = 'V5.4';

/** Row colours: red (error) > green (both stages) > blue (Front & Back only) > white. Replaces the rule list: never accumulates. */
function applyRowColors54_(sheet, maxRows) {
  var n = Math.max(maxRows || sheet.getMaxRows(), 2) - 1;
  var ranges = [sheet.getRange(2, 1, n, 7), sheet.getRange(2, C_.CLOSE + 1, n, 1)];
  var rule = function (f, color) { return SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(f).setBackground(color).setRanges(ranges).build(); };
  sheet.setConditionalFormatRules([
    rule('=AND($J2<>"",$J2<>"VALID")', '#FBDCDC'),
    rule('=AND($J2="VALID",$E2=TRUE,$O2=TRUE)', '#E1F2E7'),
    rule('=AND($J2="VALID",$E2=TRUE)', '#E1EDFC')
  ]);
}

/**
 * One-time data step. Idempotent: guarded by a stamp in the hidden _Meta sheet, so a second run (or a restored
 * store) never overwrites stage values. Old "Images Done" TRUE (column E, left untouched) becomes Close-ups TRUE.
 * Date Added / Date Completed / notes are never written here.
 */
function upgradeData54_(sheet, meta) {
  var stamp = String(meta.getRange(4, 2).getValue() || '');
  if (meta.getRange(4, 1).getValue() === SCHEMA_KEY_ && stamp === SCHEMA_V54_) return { migrated: false };
  var last = sheet.getLastRow();
  var valid = [], done = 0;
  if (last >= 2) {
    var vals = sheet.getRange(2, 1, last - 1, NCOLS_).getValues();
    // Backup the ORIGINAL completion state inside the store's own spreadsheet, once, before touching anything.
    var bk = meta.getParent().getSheetByName('_Backup_V53');
    if (!bk) {
      bk = meta.getParent().insertSheet('_Backup_V53');
      var rows = [['recordId', 'status', 'imagesDone(E)', 'dateCompleted(G)', 'dateAdded(F)']];
      vals.forEach(function (v) { if (v[C_.REC]) rows.push([String(v[C_.REC]), String(v[C_.STATUS]), v[C_.DONE] === true, v[C_.COMPLETED] || '', v[C_.ADDED] || '']); });
      bk.getRange(1, 1, rows.length, 5).setValues(rows);
      bk.hideSheet();
    }
    var cells = [];
    for (var i = 0; i < vals.length; i++) {
      var v = vals[i];
      if (String(v[C_.STATUS]) === 'VALID') {
        var isDone = v[C_.DONE] === true;
        if (isDone) done++;
        cells.push(['O' + (i + 2), isDone]);
        valid.push(i + 2);
      }
    }
    cells.forEach(function (c) { sheet.getRange(c[0]).setValue(c[1]); });
    if (valid.length) sheet.getRangeList(valid.map(function (r) { return 'O' + r; })).insertCheckboxes();
  }
  meta.getRange(4, 1, 1, 2).setValues([[SCHEMA_KEY_, SCHEMA_V54_]]);
  return { migrated: true, valid: valid.length, completed: done };
}

/** Brings ONE existing store spreadsheet to the V5.4 layout without touching unrelated data. */
function migrateStoreV54_(store) {
  var ss = SpreadsheetApp.openById(store.spreadsheetId);
  var sheet = ss.getSheetByName(LISTINGS_SHEET_);
  var meta = ss.getSheetByName(META_SHEET_);
  if (!sheet || !meta) throw new Error('Store ' + store.id + ' is missing its sheet.');
  var before = (function () { var l = sheet.getLastRow(); return l < 2 ? [] : sheet.getRange(2, 1, l - 1, NCOLS_).getValues(); })();
  if (sheet.getMaxColumns() < NCOLS_) sheet.insertColumnsAfter(sheet.getMaxColumns(), NCOLS_ - sheet.getMaxColumns());
  sheet.getRange(1, 5).setValue('Front & Back Done');
  sheet.getRange(1, 15).setValue('Close-ups Done').setBackground('#203B30').setFontColor('#FFFFFF').setFontWeight('bold').setVerticalAlignment('middle');
  sheet.setColumnWidth(C_.CLOSE + 1, 120);
  sheet.getRange(2, C_.CLOSE + 1, Math.max(sheet.getMaxRows() - 1, 1), 1).setHorizontalAlignment('center').setVerticalAlignment('middle');
  applyRowColors54_(sheet, sheet.getMaxRows());
  var res = upgradeData54_(sheet, meta);
  var after = (function () { var l = sheet.getLastRow(); return l < 2 ? [] : sheet.getRange(2, 1, l - 1, NCOLS_).getValues(); })();
  var changedOther = 0;   // verification: nothing outside column O may differ
  for (var i = 0; i < before.length; i++) for (var c = 0; c < C_.CLOSE; c++) {
    var a = before[i][c], b = after[i] ? after[i][c] : undefined;
    if (String(a instanceof Date ? a.getTime() : a) !== String(b instanceof Date ? b.getTime() : b)) changedOther++;
  }
  return { storeId: store.id, name: store.name, rows: before.length, migrated: res.migrated, valid: res.valid || 0, completed: res.completed || 0, otherCellsChanged: changedOther };
}

/** Owner-only editor function: migrates every registered store (and the master template). Safe to run repeatedly. */
function migrateV54() {
  assertOwnerCaller_();
  var out = [];
  withLock_(function () {
    listStores_().forEach(function (st) {
      try { out.push(migrateStoreV54_(st)); } catch (e) { out.push({ storeId: st.id, error: String(e && e.message || e) }); }
    });
  });
  console.log(JSON.stringify(out));
  return out;
}


/* ===================== V5.5 universal links: safe, idempotent, reversible revalidation ===================== */

var SCHEMA_KEY55_ = 'universalLinks';
var SCHEMA_V55_ = 'V5.5';
var BACKUP55_ = '_Backup_V55';

/** True only for a store that has never been through the V5.5 step (stamp empty). A 'reverted' stamp is left alone. */
function needsV55_(ss) {
  var meta = ss.getSheetByName(META_SHEET_);
  if (!meta) return false;
  return String(meta.getRange(5, 2).getValue() || '') === '';
}

/**
 * Re-checks every INVALID row of ONE store under the universal link rules (the old Etsy-only rule rejected them).
 * Caller must hold the script lock. A row that is now acceptable keeps its record id, row, link and notes and gets an
 * extracted or generated Listing ID; genuinely malformed rows stay exactly as they were; nothing else is written.
 * The original state of every changed row is first copied to the hidden sheet _Backup_V55 (so revertV55() can undo it).
 */
function migrateStoreV55_(store) {
  var h = openStoreSheet_(store);           // also runs the V5.4 step, the V5.5 layout step and verifies the store identity
  var ss = h.ss, sheet = h.sheet;
  var meta = ss.getSheetByName(META_SHEET_);
  if (String(meta.getRange(5, 2).getValue() || '') === SCHEMA_V55_) return { storeId: store.id, name: store.name, migrated: false };

  var recs = readRecords_(sheet);
  // Back-fill the stored link identity of valid rows that pre-date V5.5 (Etsy rows: identity = their Etsy id). Nothing else changes.
  var pk = [], needPk = false;
  recs.forEach(function (r) {
    var cur = r.pkey;
    if (!cur && r.status === 'VALID') { var k = recIdentity_(r); if (k) { cur = k; needPk = true; } }
    pk.push([cur || '']);
  });
  if (needPk) {   // rows are contiguous from row 2 only if the sheet has no gaps; write per record to be safe
    recs.forEach(function (r, i) { if (pk[i][0] && !r.pkey) sheet.getRange(r.row, C_.IKEY + 1).setNumberFormat('@').setValue(pk[i][0]); });
    recs.forEach(function (r, i) { if (pk[i][0]) r.pkey = pk[i][0]; });
  }
  var inv = recs.filter(function (r) { return r.status === 'INVALID' && r.url; }).sort(function (a, b) { return a.row - b.row; });
  var ctx = newCtx_(recs, sheet);
  var idMap = buildIdMap_(recs);
  var changed = [], details = [], still = 0;
  inv.forEach(function (r) {
    var out = applyEntry_(r, r.url, idMap, ctx, true);
    if (out.status === 'INVALID') { still++; return; }          // genuinely invalid: untouched
    out.row = r.row; out.recordId = r.recordId; out.seq = r.seq;  // same record, same position: no replacement is created
    out.version = (r.version || 0) + 1;
    if (out.status === 'VALID') idMap[out.ikey] = out;
    var p = parseListingUrl_(r.url);
    changed.push({ before: r, out: out });
    details.push({ row: r.row - 1, url: r.url, was: r.msg || 'INVALID', now: out.status, listingId: out.listingId,
      idSource: out.status === 'VALID' ? (p.ok && p.extractedId === out.listingId ? 'extracted' : 'generated') : 'existing original' });
  });

  var snapshot = recs.map(function (r) { return sheet.getRange(r.row, 1, 1, NCOLS_).getValues()[0]; });
  if (changed.length) {
    var bk = ss.getSheetByName(BACKUP55_);
    if (!bk) {
      bk = ss.insertSheet(BACKUP55_);
      bk.getRange(1, 1, 1, 9).setValues([['recordId', 'row', 'url', 'status(before)', 'reason(before)', 'listingId(before)', 'notes(before)', 'migratedAt', 'newStatus']]);
      bk.hideSheet();
    }
    var rows = changed.map(function (c) {
      return [c.before.recordId, c.before.row, c.before.url, c.before.status, c.before.msg, c.before.listingId, c.before.notes, new Date().toISOString(), c.out.status];
    });
    bk.getRange(bk.getLastRow() + 1, 1, rows.length, 9).setNumberFormat('@').setValues(rows);
    writeRecords_(sheet, changed.map(function (c) { return c.out; }), ctx);
  }
  sheet.getRange(1, 1).setValue('Listing Link');
  meta.getRange(5, 1, 1, 2).setValues([[SCHEMA_KEY55_, SCHEMA_V55_]]);
  if (changed.length) bumpRev_(store.id);

  var touched = {};
  changed.forEach(function (c) { touched[c.before.row] = true; });
  var otherChanged = 0;       // verification: no row that was not re-evaluated may differ in any cell
  recs.forEach(function (r, i) {
    if (touched[r.row]) return;
    var now = sheet.getRange(r.row, 1, 1, NCOLS_).getValues()[0];
    for (var c = 0; c < NCOLS_; c++) {
      var a = snapshot[i][c], b = now[c];
      if (String(a instanceof Date ? a.getTime() : a) !== String(b instanceof Date ? b.getTime() : b)) otherChanged++;
    }
  });
  return { storeId: store.id, name: store.name, migrated: true, rows: recs.length, invalidBefore: inv.length,
    becameValid: details.filter(function (d) { return d.now === 'VALID'; }).length,
    becameDuplicate: details.filter(function (d) { return d.now === 'DUPLICATE'; }).length,
    stillInvalid: still, otherCellsChanged: otherChanged, details: details };
}

/** Owner-only editor function: revalidates every registered store once. Safe to run repeatedly (stamp-guarded). */
function migrateV55() {
  assertOwnerCaller_();
  var out = [];
  withLock_(function () {
    listStores_().forEach(function (st) {
      try { out.push(migrateStoreV55_(st)); } catch (e) { out.push({ storeId: st.id, error: String(e && e.message || e) }); }
    });
  });
  console.log(JSON.stringify(out));
  return out;
}

/**
 * Owner-only editor function: puts rows changed by migrateV55() back to their previous INVALID state, but only rows that
 * were not touched since (no completion, notes unchanged, same link). Reserved generated IDs are never released.
 */
function revertV55() {
  assertOwnerCaller_();
  var out = [];
  withLock_(function () {
    listStores_().forEach(function (st) {
      try {
        var h = openStoreSheet_(st);
        var bk = h.ss.getSheetByName(BACKUP55_);
        if (!bk || bk.getLastRow() < 2) return;
        var recs = readRecords_(h.sheet);
        var byId = {};
        recs.forEach(function (r) { byId[r.recordId] = r; });
        var restored = 0, skipped = 0, list = [];
        bk.getRange(2, 1, bk.getLastRow() - 1, 9).getValues().forEach(function (b) {
          var r = byId[String(b[0])];
          if (!r || r.status !== 'VALID' && r.status !== 'DUPLICATE' || r.url !== String(b[2]) || r.fb || r.clRaw || r.notes !== String(b[6] || '')) { skipped++; return; }
          list.push(Object.assign({}, r, { status: String(b[3]), msg: String(b[4]), listingId: String(b[5]), origId: '', added: null, completed: null, done: false, fb: false, cl: false, notes: '', version: r.version + 1, updated: new Date() }));
          restored++;
        });
        if (list.length) { writeRecords_(h.sheet, list); bumpRev_(st.id); }
        h.ss.getSheetByName(META_SHEET_).getRange(5, 1, 1, 2).setValues([[SCHEMA_KEY55_, 'reverted']]);
        out.push({ storeId: st.id, name: st.name, restored: restored, skipped: skipped });
      } catch (e) { out.push({ storeId: st.id, error: String(e && e.message || e) }); }
    });
  });
  console.log(JSON.stringify(out));
  return out;
}

/** V5.5 layout: hidden, protected column P (Link Identity). Idempotent; cheap check (one header cell). */
function ensureLayout55_(ss, sheet) {
  if (String(sheet.getRange(1, C_.IKEY + 1).getValue() || '') === 'Link Identity') return;
  if (sheet.getMaxColumns() < NCOLS_) sheet.insertColumnsAfter(sheet.getMaxColumns(), NCOLS_ - sheet.getMaxColumns());
  sheet.getRange(1, C_.IKEY + 1).setValue('Link Identity').setBackground('#E0E5E1').setFontColor('#728579').setFontWeight('bold');
  sheet.getRange(1, 1).setValue('Listing Link');
  sheet.getRange(2, C_.IKEY + 1, Math.max(sheet.getMaxRows() - 1, 1), 1).setNumberFormat('@');
  sheet.hideColumns(C_.IKEY + 1, 1);
  try {
    var me = Session.getEffectiveUser();
    var prot = sheet.getRange(1, C_.IKEY + 1, sheet.getMaxRows(), 1).protect().setDescription(PROTECT_DESC_);
    prot.addEditor(me);
    prot.removeEditors(prot.getEditors().filter(function (u) { return u.getEmail() !== me.getEmail(); }));
    if (prot.canDomainEdit()) prot.setDomainEdit(false);
  } catch (e) { console.error('ensureLayout55_ protection: ' + e); }
}
