// GET /api/export (Phase 14, X1): everything of the owner's in one readable file, for a full
// sign-in only (no token scope lists it, auth.js). It writes nothing.
import { exportData } from '../export.js';
import { dayOf } from '../day-windows.js';

/** @param {{ db, now: () => number, zone: () => string }} deps */
export function installExport(app, { db, now, zone }) {
  app.get('/api/export', (req, res) => {
    const at = now();
    const file = exportData(db, at, { zone: zone() });
    res.set('Cache-Control', 'no-store');
    // Read only by Flow's own page, and never as anything but the JSON it is.
    res.set('Cross-Origin-Resource-Policy', 'same-origin');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Disposition', `attachment; filename="flow-export-${dayOf(at, 0)}.json"`);
    res.type('application/json').send(JSON.stringify(file, null, 2));
  });
}
