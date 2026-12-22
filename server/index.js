// server/index.js - ES Module Version
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import fs from 'fs';
import http from 'http';
import { Server } from 'socket.io';
import path from 'path';
import { fileURLToPath } from 'url';
import db from './db.js';
import { parsePdfImport, payslipWindowStart } from './reportPdf.js';

dotenv.config();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
const upload = multer({ dest: 'uploads/' });
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*', methods: ['GET', 'POST'] } });

// Validazione minima per i dati Report (repo pubblico: nessun dato reale nel codice)
const rStr = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const rNum = (v) => { const n = Number(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? Math.round(n * 100) / 100 : null; };
const rDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) ? String(v) : null;
const rId = (v) => { const s = rStr(v, 80); return /^[A-Za-z0-9_-]+$/.test(s) ? s : null; };
const rYear = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n >= 2000 && n <= 2100 ? n : null; };
const rSort = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) ? Math.min(Math.max(n, 0), 99) : 0; };
const deadlineRow = (d) => { const id = rId(d?.id), title = rStr(d?.title); if (!id || !title) return null;
  return [id, title, rNum(d.amount), rDate(d.due_date), rStr(d.category, 60), rStr(d.notes, 500)]; };
const openInvoiceRow = (d) => { const id = rId(d?.id), customer = rStr(d?.customer), amount = rNum(d?.amount);
  if (!id || !customer || amount === null) return null;
  return [id, rStr(d.number, 40), customer, amount, rDate(d.due_date), rStr(d.notes, 500)]; };
const payslipRow = (d) => { const id = rId(d?.id), year = rYear(d?.year), period = rStr(d?.period, 40), net = rNum(d?.net);
  if (!id || !year || !period || net === null) return null;
  return [id, year, period, rSort(d.sort), net,
    ['paid', 'blocked'].includes(d.status) ? d.status : 'paid',
    ['paid', 'pending', ''].includes(d.ade_status) ? d.ade_status : '',
    rStr(d.notes, 500)]; };
const syncReport = async (io) => {
  const st = await db.getState();
  io.emit('sync_report_deadlines', { reportDeadlines: st.reportDeadlines });
  io.emit('sync_report_open_invoices', { reportOpenInvoices: st.reportOpenInvoices });
  io.emit('sync_report_payslips', { reportPayslips: st.reportPayslips });
  io.emit('sync_report_meta', { reportMeta: st.reportMeta });
  io.emit('sync_report_pdfs', { reportPdfs: st.reportPdfs });
};

// Cancella PDF orfani: fattura incassata/rimossa, cedolino rimosso o fuori
// dalla finestra ultimi 5 anni (anno piu' recente presente - 4).
const pruneReportPdfs = async () => {
  await db.exec(`DELETE FROM report_pdfs WHERE kind='open_invoice'
    AND ref_id NOT IN (SELECT id FROM report_open_invoices)`);
  const { rows } = await db.query('SELECT DISTINCT year FROM report_payslips');
  const start = payslipWindowStart(rows.map(r => r.year));
  if (start === null) await db.exec(`DELETE FROM report_pdfs WHERE kind='payslip'`);
  else await db.exec(`DELETE FROM report_pdfs WHERE kind='payslip' AND ref_id NOT IN
    (SELECT id FROM report_payslips WHERE year >= $1)`, [start]);
};

io.use((socket, next) => {
  if (socket.handshake.auth.key === process.env.ACCESS_KEY) return next();
  next(new Error('Chiave non valida'));
});

io.on('connection', async (socket) => {
  const state = await db.getState();
  socket.emit('state_sync', state);
  socket.emit('sync_appts', { appointments: state.appointments || [] });
  socket.emit('sync_todos', { todos: state.todos || [] });
  socket.emit('sync_invoices', { invoices: state.invoices || [] });
  socket.emit('sync_report_deadlines', { reportDeadlines: state.reportDeadlines || [] });
  socket.emit('sync_report_open_invoices', { reportOpenInvoices: state.reportOpenInvoices || [] });
  socket.emit('sync_report_payslips', { reportPayslips: state.reportPayslips || [] });
  socket.emit('sync_report_meta', { reportMeta: state.reportMeta || [] });
  socket.emit('sync_report_pdfs', { reportPdfs: state.reportPdfs || [] });

  // MAGAZZINO
  socket.on('add_dept', async (data) => {
    await db.exec('INSERT INTO departments VALUES ($1,$2,$3,$4)', [data.id, data.label, data.iconName, data.color]);
    io.emit('state_sync', await db.getState());
  });
  socket.on('del_dept', async (id) => {
    await db.exec('DELETE FROM articles WHERE dept_id = $1', [id]);
    await db.exec('DELETE FROM departments WHERE id = $1', [id]);
    io.emit('state_sync', await db.getState());
  });
  socket.on('add_art', async (data) => {
    await db.exec('INSERT INTO articles VALUES ($1,$2,$3,0,0)', [data.id, data.deptId, data.descrizione]);
    io.emit('state_sync', await db.getState());
  });
  socket.on('delete_art', async (data) => {
    try {
      console.log('🗑️ DELETE ARTICOLO:', data);
      await db.exec('DELETE FROM articles WHERE id = $1', [data.artId]);
      io.emit('state_sync', await db.getState());
    } catch (e) {
      console.error('Errore durante la cancellazione dell\'articolo:', e);
    }
  });
  socket.on('update_art', async (data) => {
    try {
      console.log('✏️ UPDATE ARTICOLO:', data);
      await db.exec('UPDATE articles SET descrizione = $1 WHERE id = $2', [data.descrizione, data.id]);
      io.emit('state_sync', await db.getState());
    } catch (e) {
      console.error('Errore durante la modifica dell\'articolo:', e);
    }
  });
  socket.on('confirm_tx', async (tx) => {
    if (tx.type === 'realignment') {
      await db.exec('UPDATE articles SET qtyNuovo=$1, qtyRigenerato=$2 WHERE id=$3', [tx.newN, tx.newR, tx.artId]);
    } else {
      await db.exec('UPDATE articles SET qtyNuovo=qtyNuovo+$1, qtyRigenerato=qtyRigenerato+$2 WHERE id=$3', [tx.deltaN, tx.deltaR, tx.artId]);
    }
    for (const h of tx.history) {
      await db.exec('INSERT INTO history (descrizione,date,qty,customer,origin,tipo,operation) VALUES ($1,$2,$3,$4,$5,$6,$7)', [h.desc,h.date,h.qty,h.customer||'',h.origin||'',h.tipo,h.op]);
    }
    io.emit('state_sync', await db.getState());
  });

  // AGENDA (FIX UPDATE)
  socket.on('add_appt', async (data) => {
    try {
      console.log('➕ ADD:', data);
      await db.exec('INSERT INTO appointments VALUES ($1, $2, $3, $4, $5)', [data.id, data.title, data.date, data.time, data.operator]);
      io.emit('sync_appts', { appointments: (await db.query('SELECT * FROM appointments ORDER BY date DESC, time DESC')).rows });
    } catch (e) { console.error('Errore add:', e); }
  });
  socket.on('update_appt', async (data) => {
    try {
      console.log('✏️ UPDATE:', data);
      await db.exec('UPDATE appointments SET title=$1, date=$2, time=$3, operator=$4 WHERE id=$5', [data.title, data.date, data.time, data.operator, data.id]);
      io.emit('sync_appts', { appointments: (await db.query('SELECT * FROM appointments ORDER BY date DESC, time DESC')).rows });
    } catch (e) { console.error('Errore update:', e); }
  });
  socket.on('delete_appt', async ({id}) => {
    await db.exec('DELETE FROM appointments WHERE id = $1', [id]);
    io.emit('sync_appts', { appointments: (await db.query('SELECT * FROM appointments ORDER BY date DESC, time DESC')).rows });
  });

  // V4.0 TO-DO LIST
  socket.on('add_todo', async (data) => {
    await db.exec('INSERT INTO todos (id, title, priority, due_date, notes) VALUES ($1, $2, $3, $4, $5)', [data.id, data.title, data.priority || 'medium', data.due_date || null, data.notes || '']);
    io.emit('sync_todos', { todos: (await db.query('SELECT * FROM todos ORDER BY created_at DESC')).rows });
  });
  socket.on('update_todo', async (data) => {
    await db.exec('UPDATE todos SET title=$1, priority=$2, due_date=$3, notes=$4 WHERE id=$5', [data.title, data.priority || 'medium', data.due_date || null, data.notes || '', data.id]);
    io.emit('sync_todos', { todos: (await db.query('SELECT * FROM todos ORDER BY created_at DESC')).rows });
  });
  socket.on('toggle_todo', async (data) => {
    await db.exec('UPDATE todos SET completed = $1 WHERE id = $2', [data.completed, data.id]);
    io.emit('sync_todos', { todos: (await db.query('SELECT * FROM todos ORDER BY created_at DESC')).rows });
  });
  socket.on('delete_todo', async ({ id }) => {
    await db.exec('DELETE FROM todos WHERE id = $1', [id]);
    io.emit('sync_todos', { todos: (await db.query('SELECT * FROM todos ORDER BY created_at DESC')).rows });
  });

  // V4.0 FATTURE
  socket.on('add_invoice', async (data) => {
    await db.exec('INSERT INTO invoices (id, customer, amount, status, due_date, notes) VALUES ($1, $2, $3, $4, $5, $6)', [data.id, data.customer, data.amount, data.status || 'pending', data.due_date || null, data.notes || '']);
    io.emit('sync_invoices', { invoices: (await db.query('SELECT * FROM invoices ORDER BY created_at DESC')).rows });
  });
  socket.on('update_invoice', async (data) => {
    await db.exec('UPDATE invoices SET customer=$1, amount=$2, status=$3, due_date=$4, notes=$5 WHERE id=$6', [data.customer, data.amount, data.status, data.due_date, data.notes, data.id]);
    io.emit('sync_invoices', { invoices: (await db.query('SELECT * FROM invoices ORDER BY created_at DESC')).rows });
  });
  socket.on('delete_invoice', async ({ id }) => {
    await db.exec('DELETE FROM invoices WHERE id = $1', [id]);
    io.emit('sync_invoices', { invoices: (await db.query('SELECT * FROM invoices ORDER BY created_at DESC')).rows });
  });

  // REPORT: scadenze lavoro, fatture aperte, cedolini (dati solo nel DB, mai nel codice)
  socket.on('add_report_deadline', async (data) => {
    const r = deadlineRow(data); if (!r) return;
    try { await db.exec('INSERT INTO report_deadlines (id, title, amount, due_date, category, notes) VALUES ($1,$2,$3,$4,$5,$6)', r); await syncReport(io); }
    catch (e) { console.error('Errore add_report_deadline:', e.message); }
  });
  socket.on('update_report_deadline', async (data) => {
    const r = deadlineRow(data); if (!r) return;
    try { await db.exec('UPDATE report_deadlines SET title=$2, amount=$3, due_date=$4, category=$5, notes=$6 WHERE id=$1', r); await syncReport(io); }
    catch (e) { console.error('Errore update_report_deadline:', e.message); }
  });
  socket.on('delete_report_deadline', async ({ id }) => {
    if (!rId(id)) return;
    await db.exec('DELETE FROM report_deadlines WHERE id = $1', [id]); await syncReport(io);
  });
  socket.on('add_report_open_invoice', async (data) => {
    const r = openInvoiceRow(data); if (!r) return;
    try { await db.exec('INSERT INTO report_open_invoices (id, number, customer, amount, due_date, notes) VALUES ($1,$2,$3,$4,$5,$6)', r); await syncReport(io); }
    catch (e) { console.error('Errore add_report_open_invoice:', e.message); }
  });
  socket.on('update_report_open_invoice', async (data) => {
    const r = openInvoiceRow(data); if (!r) return;
    try { await db.exec('UPDATE report_open_invoices SET number=$2, customer=$3, amount=$4, due_date=$5, notes=$6 WHERE id=$1', r); await syncReport(io); }
    catch (e) { console.error('Errore update_report_open_invoice:', e.message); }
  });
  socket.on('delete_report_open_invoice', async ({ id }) => {
    if (!rId(id)) return;
    await db.exec('DELETE FROM report_open_invoices WHERE id = $1', [id]);
    await db.exec(`DELETE FROM report_pdfs WHERE kind='open_invoice' AND ref_id = $1`, [id]);
    await syncReport(io);
  });
  socket.on('add_report_payslip', async (data) => {
    const r = payslipRow(data); if (!r) return;
    try { await db.exec('INSERT INTO report_payslips (id, year, period, sort, net, status, ade_status, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', r); await pruneReportPdfs(); await syncReport(io); }
    catch (e) { console.error('Errore add_report_payslip:', e.message); }
  });
  socket.on('update_report_payslip', async (data) => {
    const r = payslipRow(data); if (!r) return;
    try { await db.exec('UPDATE report_payslips SET year=$2, period=$3, sort=$4, net=$5, status=$6, ade_status=$7, notes=$8 WHERE id=$1', r); await pruneReportPdfs(); await syncReport(io); }
    catch (e) { console.error('Errore update_report_payslip:', e.message); }
  });
  socket.on('delete_report_payslip', async ({ id }) => {
    if (!rId(id)) return;
    await db.exec('DELETE FROM report_payslips WHERE id = $1', [id]);
    await db.exec(`DELETE FROM report_pdfs WHERE kind='payslip' AND ref_id = $1`, [id]);
    await pruneReportPdfs(); await syncReport(io);
  });
  socket.on('set_report_meta', async (data) => {
    const key = rStr(data?.key, 40);
    if (!/^[a-z_]+$/.test(key)) return;
    try {
      await db.exec('INSERT INTO report_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, rStr(data.value, 200)]);
      await syncReport(io);
    } catch (e) { console.error('Errore set_report_meta:', e.message); }
  });
});

// API BACKUP/RESTORE
app.get('/api/db/export', async (req, res) => {
  if (req.query.key !== process.env.ACCESS_KEY) return res.status(403).json({error:'Accesso negato'});
  try {
    const state = await db.getState();
    // Backup completo: PDF Report inclusi in base64 (pochi MB).
    const { rows } = await db.query('SELECT kind, ref_id, filename, data FROM report_pdfs ORDER BY kind, ref_id');
    state.reportPdfs = rows.map(r => ({ kind: r.kind, ref_id: r.ref_id, filename: r.filename, data_base64: r.data.toString('base64') }));
    res.setHeader('Content-Type', 'application/json');
    res.json(state);
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.post('/api/db/import', upload.single('dbfile'), async (req, res) => {
  if (req.query.key !== process.env.ACCESS_KEY) return res.status(403).json({error:'Accesso negato'});
  if (!req.file) return res.status(400).json({error:'File mancante'});
  try {
    const data = JSON.parse(fs.readFileSync(req.file.path, 'utf8'));
    fs.unlinkSync(req.file.path);
    await db.exec('TRUNCATE TABLE history, articles, departments, appointments, todos, invoices RESTART IDENTITY CASCADE');
    if (data.departments) for (const d of data.departments) await db.exec('INSERT INTO departments VALUES ($1,$2,$3,$4)', [d.id,d.label,d.icon,d.color]);
    if (data.articles) for (const a of data.articles) await db.exec('INSERT INTO articles VALUES ($1,$2,$3,$4,$5)', [a.id,a.dept_id,a.descrizione,a.qtynuovo||0,a.qtyrigenerato||0]);
    if (data.history) for (const h of data.history) await db.exec('INSERT INTO history (descrizione,date,qty,customer,origin,tipo,operation) VALUES ($1,$2,$3,$4,$5,$6,$7)', [h.descrizione,h.date,h.qty,h.customer,h.origin,h.tipo,h.operation]);
    if (data.appointments) for (const a of data.appointments) await db.exec('INSERT INTO appointments VALUES ($1,$2,$3,$4,$5)', [a.id,a.title,a.date,a.time,a.operator]);
    if (data.todos) for (const t of data.todos) await db.exec('INSERT INTO todos (id, title, completed, priority, due_date, notes, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [t.id, t.title, t.completed ?? false, t.priority || 'medium', t.due_date || null, t.notes || '', t.created_at || new Date().toISOString()]);
    if (data.invoices) for (const i of data.invoices) await db.exec('INSERT INTO invoices (id, customer, amount, status, due_date, notes, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [i.id, i.customer, i.amount, i.status || 'pending', i.due_date || null, i.notes || '', i.created_at || new Date().toISOString()]);
    // Report: ripristina solo se il backup contiene le collezioni Report.
    // Un backup vecchio (senza Report) non deve cancellare i dati Report presenti.
    const hasReport = ['reportDeadlines', 'reportOpenInvoices', 'reportPayslips', 'reportMeta'].some(k => Array.isArray(data[k]));
    if (hasReport) {
      await db.exec('TRUNCATE TABLE report_deadlines, report_open_invoices, report_payslips, report_meta RESTART IDENTITY CASCADE');
      if (data.reportDeadlines) for (const d of data.reportDeadlines) { const r = deadlineRow(d); if (r) await db.exec('INSERT INTO report_deadlines (id, title, amount, due_date, category, notes, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [...r, d.created_at || new Date().toISOString()]); }
      if (data.reportOpenInvoices) for (const d of data.reportOpenInvoices) { const r = openInvoiceRow(d); if (r) await db.exec('INSERT INTO report_open_invoices (id, number, customer, amount, due_date, notes, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [...r, d.created_at || new Date().toISOString()]); }
      if (data.reportPayslips) for (const d of data.reportPayslips) { const r = payslipRow(d); if (r) await db.exec('INSERT INTO report_payslips (id, year, period, sort, net, status, ade_status, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', r); }
      if (data.reportMeta) for (const m of data.reportMeta) { const key = rStr(m?.key, 40); if (/^[a-z_]+$/.test(key)) await db.exec('INSERT INTO report_meta (key, value) VALUES ($1,$2)', [key, rStr(m.value, 200)]); }
    }
    // PDF Report: ripristinati solo se il backup li contiene con i dati;
    // un backup vecchio senza PDF non cancella quelli presenti (prune orfani a parte).
    if (Array.isArray(data.reportPdfs) && data.reportPdfs.some(p => p?.data_base64)) {
      const pdfs = parsePdfImport(data);
      await db.exec('TRUNCATE TABLE report_pdfs');
      for (const p of pdfs)
        await db.exec('INSERT INTO report_pdfs (kind, ref_id, filename, size, data) VALUES ($1,$2,$3,$4,$5)', [p.kind, p.refId, p.filename, p.buffer.length, p.buffer]);
    }
    await pruneReportPdfs();
    io.emit('state_sync', await db.getState());
    await syncReport(io);
    res.json({success:true, message:'Ripristino completato'});
  } catch(e) {
    if (req.file?.path) fs.unlinkSync(req.file.path);
    res.status(500).json({error: e.message});
  }
});

// Import SOLO dati Report: sostituisce solo le tabelle Report presenti nel file,
// non tocca mai magazzino, appuntamenti, todo o fatture e incassi.
app.post('/api/report/import', upload.single('dbfile'), async (req, res) => {
  if (req.query.key !== process.env.ACCESS_KEY) return res.status(403).json({error:'Accesso negato'});
  if (!req.file) return res.status(400).json({error:'File mancante'});
  const cleanup = () => { try { if (req.file?.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path); } catch {} };
  try {
    const data = JSON.parse(fs.readFileSync(req.file.path, 'utf8'));
    cleanup();
    const collections = ['reportDeadlines', 'reportOpenInvoices', 'reportPayslips', 'reportMeta']
      .filter(k => Array.isArray(data?.[k]));
    if (collections.length === 0) {
      return res.status(400).json({error:'Nessuna collezione Report nel file (attese: reportDeadlines, reportOpenInvoices, reportPayslips, reportMeta)'});
    }
    // Valida tutto prima di modificare: righe non valide scartate come nel restore,
    // id/chiavi duplicati = errore senza nessuna modifica.
    const prepared = {};
    const prepare = (name, items, rowFn) => {
      const rows = [], seen = new Set();
      for (const item of items) {
        const r = rowFn(item);
        if (!r) continue;
        if (seen.has(r[0])) throw Object.assign(new Error(`Valore duplicato in ${name}: ${r[0]}`), { status: 400 });
        seen.add(r[0]);
        rows.push({ row: r, item });
      }
      prepared[name] = rows;
    };
    if (collections.includes('reportDeadlines')) prepare('reportDeadlines', data.reportDeadlines, deadlineRow);
    if (collections.includes('reportOpenInvoices')) prepare('reportOpenInvoices', data.reportOpenInvoices, openInvoiceRow);
    if (collections.includes('reportPayslips')) prepare('reportPayslips', data.reportPayslips, payslipRow);
    if (collections.includes('reportMeta')) prepare('reportMeta', data.reportMeta, (m) => {
      const key = rStr(m?.key, 40);
      return /^[a-z_]+$/.test(key) ? [key, rStr(m.value, 200)] : null;
    });

    const counts = {};
    if (prepared.reportDeadlines) {
      await db.exec('TRUNCATE TABLE report_deadlines RESTART IDENTITY CASCADE');
      for (const { row, item } of prepared.reportDeadlines)
        await db.exec('INSERT INTO report_deadlines (id, title, amount, due_date, category, notes, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [...row, item.created_at || new Date().toISOString()]);
      counts.reportDeadlines = prepared.reportDeadlines.length;
    }
    if (prepared.reportOpenInvoices) {
      await db.exec('TRUNCATE TABLE report_open_invoices RESTART IDENTITY CASCADE');
      for (const { row, item } of prepared.reportOpenInvoices)
        await db.exec('INSERT INTO report_open_invoices (id, number, customer, amount, due_date, notes, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [...row, item.created_at || new Date().toISOString()]);
      counts.reportOpenInvoices = prepared.reportOpenInvoices.length;
    }
    if (prepared.reportPayslips) {
      await db.exec('TRUNCATE TABLE report_payslips RESTART IDENTITY CASCADE');
      for (const { row } of prepared.reportPayslips)
        await db.exec('INSERT INTO report_payslips (id, year, period, sort, net, status, ade_status, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', row);
      counts.reportPayslips = prepared.reportPayslips.length;
    }
    if (prepared.reportMeta) {
      await db.exec('TRUNCATE TABLE report_meta RESTART IDENTITY CASCADE');
      for (const { row } of prepared.reportMeta)
        await db.exec('INSERT INTO report_meta (key, value) VALUES ($1,$2)', row);
      counts.reportMeta = prepared.reportMeta.length;
    }
    await pruneReportPdfs();
    await syncReport(io);
    res.json({success:true, counts});
  } catch(e) {
    cleanup();
    res.status(e.status || 500).json({error: e.message});
  }
});


// Import SOLO PDF Report: {reportPdfs:[{kind,ref_id,filename,data_base64}]}.
// Upsert per (kind,ref_id); ogni ref deve esistere nelle voci Report.
app.post('/api/report/pdf/import', upload.single('dbfile'), async (req, res) => {
  if (req.query.key !== process.env.ACCESS_KEY) return res.status(403).json({error:'Accesso negato'});
  if (!req.file) return res.status(400).json({error:'File mancante'});
  const cleanup = () => { try { if (req.file?.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path); } catch {} };
  try {
    const data = JSON.parse(fs.readFileSync(req.file.path, 'utf8'));
    cleanup();
    const pdfs = parsePdfImport(data);
    const counts = { payslip: 0, open_invoice: 0, bytes: 0 };
    for (const p of pdfs) {
      const table = p.kind === 'payslip' ? 'report_payslips' : 'report_open_invoices';
      const { rows } = await db.query(`SELECT id FROM ${table} WHERE id = $1`, [p.refId]);
      if (!rows.length) throw Object.assign(new Error(`Voce Report inesistente per PDF: ${p.kind}/${p.refId}`), { status: 400 });
    }
    for (const p of pdfs) {
      await db.exec(`INSERT INTO report_pdfs (kind, ref_id, filename, size, data) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (kind, ref_id) DO UPDATE SET filename=EXCLUDED.filename, size=EXCLUDED.size, data=EXCLUDED.data, created_at=NOW()`,
        [p.kind, p.refId, p.filename, p.buffer.length, p.buffer]);
      counts[p.kind]++; counts.bytes += p.buffer.length;
    }
    await pruneReportPdfs();
    await syncReport(io);
    res.json({success:true, counts});
  } catch(e) { cleanup(); res.status(e.status || 500).json({error: e.message}); }
});

// Download PDF Report, protetto dalla stessa chiave app.
app.get('/api/report/pdf/:kind/:refId', async (req, res) => {
  if (req.query.key !== process.env.ACCESS_KEY) return res.status(403).json({error:'Accesso negato'});
  const { kind, refId } = req.params;
  if (!['payslip','open_invoice'].includes(kind) || !rId(refId)) return res.status(400).json({error:'Parametri non validi'});
  try {
    const { rows } = await db.query('SELECT filename, content_type, data FROM report_pdfs WHERE kind=$1 AND ref_id=$2', [kind, refId]);
    if (!rows.length) return res.status(404).json({error:'PDF non presente'});
    res.setHeader('Content-Type', rows[0].content_type || 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${rows[0].filename.replace(/"/g,'')}"`);
    res.send(rows[0].data);
  } catch(e) { res.status(500).json({error: e.message}); }
});

// Spazio database (verifica piano Neon), protetto dalla chiave app.
app.get('/api/db/stats', async (req, res) => {
  if (req.query.key !== process.env.ACCESS_KEY) return res.status(403).json({error:'Accesso negato'});
  try {
    const { rows } = await db.query(`SELECT pg_database_size(current_database()) AS db_bytes,
      (SELECT COALESCE(SUM(size),0) FROM report_pdfs) AS pdf_bytes,
      (SELECT COUNT(*) FROM report_pdfs) AS pdf_count`);
    res.json({ dbBytes: Number(rows[0].db_bytes), pdfBytes: Number(rows[0].pdf_bytes), pdfCount: Number(rows[0].pdf_count) });
  } catch(e) { res.status(500).json({error: e.message}); }
});

app.use(express.static(path.join(__dirname, '../frontend/dist')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, '../frontend/dist/index.html')));

async function start() {
  await db.initDB();
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => console.log(`🚀 Server su porta ${PORT}`));
}
start();