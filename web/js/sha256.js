// SHA-256 of an upload, in the browser (WebCrypto), so the Worker never hashes big files (Workers Free: 10 ms CPU).
// Sent as X-Content-Sha256 (one file: /api/jobs/upload) or X-Files-Sha256 (sheet pages, comma-separated, in order);
// R2 and the Mac helper check it against the bytes.
export async function sha256Hex(blob) {
  const h = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Headers for a sheet upload of these files (same order as they are appended to the form). */
export async function filesShaHeaders(files) {
  return { 'X-Files-Sha256': (await Promise.all(files.map(sha256Hex))).join(',') };
}
