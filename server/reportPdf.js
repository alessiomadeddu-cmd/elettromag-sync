// Validazione PDF Report (cedolini/fatture aperte). Nessun dato reale nel codice.
export const PDF_KINDS = ['payslip', 'open_invoice'];
export const MAX_PDF_BYTES = 2 * 1024 * 1024;
export const MAX_PDF_ITEMS = 200;

const rId = (v) => { const s = String(v ?? '').trim().slice(0, 80); return /^[A-Za-z0-9_-]+$/.test(s) ? s : null; };
const safeFilename = (v, fallback) => {
  const s = String(v ?? '').trim().replace(/[^\w.\- ]+/g, '_').slice(0, 120);
  return /\.pdf$/i.test(s) ? s : fallback;
};

// item: {kind, ref_id, filename, data_base64} -> {kind, refId, filename, buffer} | null
export function parsePdfItem(item) {
  if (!item || !PDF_KINDS.includes(item.kind)) return null;
  const refId = rId(item.ref_id ?? item.refId);
  if (!refId || typeof item.data_base64 !== 'string' || !item.data_base64) return null;
  let buffer;
  try { buffer = Buffer.from(item.data_base64, 'base64'); } catch { return null; }
  if (!buffer.length || buffer.length > MAX_PDF_BYTES) return null;
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') return null;
  return { kind: item.kind, refId, filename: safeFilename(item.filename, `${item.kind}-${refId}.pdf`), buffer };
}

// Valida un intero file di import: {reportPdfs: [...]}. Duplicati = errore.
export function parsePdfImport(data) {
  const items = data?.reportPdfs;
  if (!Array.isArray(items) || items.length === 0) throw Object.assign(new Error('Nessun PDF nel file (attesa collezione reportPdfs)'), { status: 400 });
  if (items.length > MAX_PDF_ITEMS) throw Object.assign(new Error(`Troppi PDF nel file (max ${MAX_PDF_ITEMS})`), { status: 400 });
  const seen = new Set(), parsed = [];
  for (const item of items) {
    const p = parsePdfItem(item);
    if (!p) throw Object.assign(new Error(`PDF non valido o troppo grande: ${item?.kind}/${item?.ref_id ?? item?.refId ?? '?'}`), { status: 400 });
    const key = `${p.kind}:${p.refId}`;
    if (seen.has(key)) throw Object.assign(new Error(`PDF duplicato nel file: ${key}`), { status: 400 });
    seen.add(key); parsed.push(p);
  }
  return parsed;
}

// Finestra cedolini: ultimi 5 anni rispetto all'anno più recente presente.
export function payslipWindowStart(years) {
  const ys = years.map(Number).filter(Number.isInteger);
  return ys.length ? Math.max(...ys) - 4 : null;
}
