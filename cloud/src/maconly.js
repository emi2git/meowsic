// Features that still need the Mac (image work, OCR, Photos, Manage library, chord sites …) and features the
// browser engine (stream M-PY, Pyodide) takes over. In the cloud they answer 501 with a JSON message the app
// shows: {detail, macOnly: true, feature} or {detail, engine: true, feature}. See README "Endpoint table".
import { json } from './http.js';

export const macOnly = (feature, detail) =>
  json({ detail: detail || `${feature} needs the Mac for now: it is not in the cloud version yet.`, macOnly: true, feature }, 501);

export const engineOnly = (feature) =>
  json({ detail: `${feature} runs in the browser in the cloud version (score engine). This browser has not loaded it.`, engine: true, feature }, 501);

// [method or '*', path regex, feature name]. Checked after the implemented routes.
export const MAC_ONLY = [
  ['*', /^\/api\/photos(\/|$)/, 'Add sheet music from Photos'],
  ['*', /^\/api\/organize(\/|$)/, 'Organize pages'],
  ['*', /^\/api\/completeinfo(\/|$)/, 'Complete info'],
  ['*', /^\/api\/cleanup(\/|$)/, 'Clean up'],
  ['*', /^\/api\/daily-cleanup(\/|$)/, 'Clean up now'],
  ['*', /^\/api\/(sheets|books)\/[^/]+\/(split|make-sheets|unmake)$/, 'Books → sheets'],
  ['*', /^\/api\/(sheets|books)\/split$/, 'Books → sheets'],
  ['POST', /^\/api\/items\/book$/, 'Make a book'],
  ['POST', /^\/api\/items\/[^/]+\/(join|split)$/, 'Join / split sheets'],
  ['*', /^\/api\/items\/[^/]+\/pages\/(arrange|\d+\/(trim|untrim|delete|move))$/, 'Fix pages'],
  ['GET', /^\/api\/items\/[^/]+\/pages\/\d+\/(original|title)$/, 'Fix pages'],
  ['GET', /^\/api\/items\/[^/]+\/crops$/, 'Crop'],
  ['*', /^\/api\/chords\/(search|fetch)$/, 'Find chords online', 'In the cloud the Mac finds chords as a job: POST /api/jobs {kind: "chords", op: "search" | "fetch"} (Add music → Chords does it).'],
  ['POST', /^\/api\/items\/[^/]+\/lyrics\/sheet$/, 'Lyrics from a sheet', 'In the cloud the words of a sheet come from a lyrics job: POST /api/jobs {kind: "lyrics", fromItemId, sheetId} (a new version of the score).'],
  ['*', /^\/api\/ai(\/|$)/, 'AI tags'],
  ['POST', /^\/api\/collections$/, 'AI tags'],
  ['*', /^\/api\/versions(\/|$)/, 'Versions'],
  ['POST', /^\/api\/backup\/(import|snapshot)$/, 'Backup import'],
  ['POST', /^\/api\/items\/[^/]+\/sing$/, 'Make it sing'],
];

// The score engine (M-PY): Python score operations that run in the browser through Pyodide in the cloud.
export const ENGINE = [
  ['*', /^\/api\/items\/[^/]+\/editnotes(\/preview|\/clip)?$/, 'Edit notes'],
  ['*', /^\/api\/items\/[^/]+\/simplepiano(\/preview)?$/, 'Simple piano'],
  ['*', /^\/api\/items\/[^/]+\/check$/, 'Check bars'],
  ['*', /^\/api\/items\/[^/]+\/lyrics(\/preview)?$/, 'Lyrics'],
  ['GET', /^\/api\/items\/[^/]+\/score-chords$/, 'Chords from notes'],
  ['POST', /^\/api\/items\/[^/]+\/credit$/, 'Score credits'],
];

export function notInCloud(method, path) {
  for (const [m, re, f] of ENGINE) if ((m === '*' || m === method) && re.test(path)) return engineOnly(f);
  for (const [m, re, f, detail] of MAC_ONLY) if ((m === '*' || m === method) && re.test(path)) return macOnly(f, detail);
  return null;
}
