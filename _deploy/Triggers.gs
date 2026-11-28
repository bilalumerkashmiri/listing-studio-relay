/**
 * Triggers.gs — synchronization for edits made directly inside the Google Sheet.
 *
 * `onSheetEdit` is an INSTALLABLE edit trigger created by Setup.gs (one per store
 * spreadsheet). Simple onEdit triggers cannot be used here: they cannot call
 * LockService-protected services reliably and are not installed on copied sheets.
 *
 * Programmatic writes made by the web app do NOT fire this trigger, so the web-app
 * paths run the same validation themselves (Listings.gs) — no recursion, no double
 * processing. The same reconcile routine also runs on read ("adoption") so a row
 * pasted into the sheet is validated even if the trigger was delayed.
 */

function onSheetEdit(e) {
  try {
    // onSheetEdit is public (triggers need that), so a web visitor could call it with a JSON
    // object. JSON cannot carry functions, so require real Range/Spreadsheet objects.
    if (!e || !e.range || !e.source) return;
    if (typeof e.range.getSheet !== 'function' || typeof e.range.getRow !== 'function' ||
        typeof e.source.getId !== 'function') return;
    var sheet = e.range.getSheet();
    if (sheet.getName() !== LISTINGS_SHEET_) return;
    var store = findStoreBySpreadsheetId_(e.source.getId());
    if (!store) return;

    var r1 = Math.max(e.range.getRow(), 2);
    var r2 = e.range.getRow() + e.range.getNumRows() - 1;
    var c1 = e.range.getColumn();
    var c2 = c1 + e.range.getNumColumns() - 1;
    if (r2 < 2) return; // user-editable: visible A..G workspace plus the Close-ups checkbox column O

    var touches = function (col) { return c1 <= col && col <= c2; };
    var flags = { url: touches(C_.URL + 1), done: touches(C_.DONE + 1) || touches(C_.CLOSE + 1), notes: touches(C_.NOTES + 1) };
    if (!flags.url && !flags.done && !flags.notes) return;

    withLock_(function () {
      var opened = openStoreSheet_(store);
      var recs = readRecords_(opened.sheet);
      var targets = {};
      for (var r = r1; r <= r2; r++) targets[r] = flags;
      // Also adopt any other pending rows so ordering/duplicates stay authoritative.
      recs.forEach(function (rec) { if (!targets[rec.row] && needsAdoption_(rec)) targets[rec.row] = { url: true }; });
      reconcileRows_(opened.sheet, recs, targets);
      bumpRev_(store.id); // the edit itself changed visible data; let open web apps refresh
    });
  } catch (err) {
    console.error('onSheetEdit failed: ' + (err && err.stack ? err.stack : err));
  }
}
