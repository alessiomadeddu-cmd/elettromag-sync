import { test } from 'node:test';
import assert from 'node:assert';
import { parsePdfItem, parsePdfImport, payslipWindowStart, MAX_PDF_BYTES } from './reportPdf.js';

const pdf = (s = 'x') => Buffer.from(`%PDF-1.4 ${s}`).toString('base64');

test('parsePdfItem valido', () => {
  const p = parsePdfItem({ kind: 'payslip', ref_id: 'ps-2026-1', filename: 'cedolino.pdf', data_base64: pdf() });
  assert.equal(p.kind, 'payslip'); assert.equal(p.refId, 'ps-2026-1');
  assert.ok(p.buffer.subarray(0, 5).toString() === '%PDF-');
});
test('parsePdfItem rifiuta non-PDF, kind e id invalidi', () => {
  assert.equal(parsePdfItem({ kind: 'payslip', ref_id: 'a', data_base64: Buffer.from('nope').toString('base64') }), null);
  assert.equal(parsePdfItem({ kind: 'altro', ref_id: 'a', data_base64: pdf() }), null);
  assert.equal(parsePdfItem({ kind: 'payslip', ref_id: '../a', data_base64: pdf() }), null);
});
test('parsePdfItem rifiuta oltre limite', () => {
  const big = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(MAX_PDF_BYTES)]).toString('base64');
  assert.equal(parsePdfItem({ kind: 'open_invoice', ref_id: 'oi-1', data_base64: big }), null);
});
test('parsePdfImport duplicati e vuoto', () => {
  assert.throws(() => parsePdfImport({ reportPdfs: [] }), /Nessun PDF/);
  const item = { kind: 'payslip', ref_id: 'ps-1', data_base64: pdf() };
  assert.throws(() => parsePdfImport({ reportPdfs: [item, item] }), /duplicato/);
  assert.equal(parsePdfImport({ reportPdfs: [item, { ...item, ref_id: 'ps-2' }] }).length, 2);
});
test('finestra ultimi 5 anni', () => {
  assert.equal(payslipWindowStart([2022, 2023, 2024, 2025, 2026]), 2022);
  assert.equal(payslipWindowStart([2023, 2027]), 2023);
  assert.equal(payslipWindowStart([]), null);
});
