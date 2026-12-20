/* La renta del inversor · motor de cálculo (v1, 19-12-2026)
 * Todo se calcula en el navegador: los archivos no salen del ordenador.
 * Reglas (España, IRPF):
 *  - FIFO: se venden primero los valores que se compraron primero (art. 37.2 LIRPF), juntando todos los brókers.
 *  - Todo en euros, con el tipo de cambio del BCE del día de cada operación.
 *  - Comisiones: suman al precio de compra y restan del de venta.
 *  - Regla de los 2 meses (art. 33.5.f LIRPF) para acciones y ETF cotizados: la pérdida no se computa
 *    si recompras valores homogéneos 2 meses antes o después.
 *  - Dividendos de fuera: deducción por doble imposición internacional (art. 80 LIRPF), con el límite del convenio.
 */
(function (root) {
  'use strict';

  // ---------- utilidades ----------
  function parseCSVLine(line, sep) {
    const out = []; let cur = ''; let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === sep) { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out.map(s => s.trim());
  }
  function splitLines(text) {
    // respeta saltos de línea dentro de comillas
    const lines = []; let cur = ''; let q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"') q = !q;
      if ((ch === '\n' || ch === '\r') && !q) {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        lines.push(cur); cur = '';
      } else cur += ch;
    }
    if (cur.length) lines.push(cur);
    return lines.filter(l => l.trim().length);
  }
  function detectSep(line) {
    const c = (line.match(/,/g) || []).length, s = (line.match(/;/g) || []).length, t = (line.match(/\t/g) || []).length;
    if (t > c && t > s) return '\t';
    return s > c ? ';' : ',';
  }
  function parseTable(text) {
    const lines = splitLines(text.replace(/^﻿/, ''));
    if (!lines.length) return { header: [], rows: [] };
    const sep = detectSep(lines[0]);
    const header = parseCSVLine(lines[0], sep);
    const rows = lines.slice(1).map(l => {
      const cells = parseCSVLine(l, sep); const o = {};
      header.forEach((h, i) => { o[h] = cells[i] !== undefined ? cells[i] : ''; });
      return o;
    });
    return { header, rows, sep };
  }
  function num(v) {
    if (v === undefined || v === null) return NaN;
    let s = String(v).trim().replace(/[€$\s]/g, '');
    if (!s || s === '-' || /^n\/?a$/i.test(s)) return NaN;
    if (s.includes(',') && s.includes('.')) {
      if (s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g, '').replace(',', '.');
      else s = s.replace(/,/g, '');
    } else if (s.includes(',')) s = s.replace(',', '.');
    return parseFloat(s);
  }
  function fecha(v) {
    const s = String(v || '').trim();
    let m = s.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = s.match(/^(\d{4})(\d{2})(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = s.match(/^(\d{2})[\/.](\d{2})[\/.](\d{4})/); // dd/mm/aaaa
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
    return null;
  }
  function addMonths(d, n) {
    const [y, m, day] = d.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1 + n, day));
    // si el día no existe (31 de un mes de 30), JS pasa al mes siguiente: lo dejamos en el último día
    if (t.getUTCDate() !== day) t.setUTCDate(0);
    return t.toISOString().slice(0, 10);
  }
  const r2 = x => Math.round(x * 100) / 100;

  // ---------- tipos de cambio ----------
  const ESTABLES = { USDT: 'USD', USDC: 'USD', DAI: 'USD', PYUSD: 'USD', FDUSD: 'USD', EURC: 'EUR', EURT: 'EUR' };
  function makeFX(tipos) {
    return function toEUR(amount, ccy, date) {
      if (!isFinite(amount)) return NaN;
      ccy = (ccy || 'EUR').toUpperCase();
      if (ESTABLES[ccy]) ccy = ESTABLES[ccy];
      if (ccy === 'EUR') return amount;
      if (ccy === 'GBX' || ccy === 'GBP_PENCE') { amount = amount / 100; ccy = 'GBP'; }
      const serie = tipos && tipos[ccy];
      if (!serie) throw new Error(`No tengo el tipo de cambio de ${ccy}`);
      let d = date;
      for (let i = 0; i < 15; i++) { // fines de semana y festivos: el último día con tipo
        if (serie[d]) return amount / serie[d];
        const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() - 1); d = t.toISOString().slice(0, 10);
      }
      throw new Error(`No hay tipo de cambio de ${ccy} cerca del ${date}`);
    };
  }

  // ---------- lectores de cada bróker ----------
  // Cada uno devuelve { broker, eventos: [...], avisos: [...] }
  // evento: { fecha, tipo:'compra'|'venta'|'dividendo'|'interes', clase:'valor'|'cripto', activo, nombre, isin, cantidad, eur, retencionEur, pais, broker, origen }

  function esTrading212(header) { return header.includes('Action') && header.some(h => /No\. of shares/i.test(h)); }
  function leerTrading212(tabla, toEUR) {
    const ev = [], av = [];
    const H = k => tabla.header.find(h => h.toLowerCase() === k.toLowerCase());
    const cTotal = H('Total'), cTotalCcy = H('Currency (Total)'), cWht = H('Withholding tax'), cWhtCcy = H('Currency (Withholding tax)');
    const cPrice = H('Price / share'), cPriceCcy = H('Currency (Price / share)');
    tabla.rows.forEach((r, i) => {
      const accion = (r['Action'] || '').toLowerCase();
      const f = fecha(r['Time']); if (!f) return;
      const isin = (r['ISIN'] || '').trim(); const tick = (r['Ticker'] || '').trim();
      const nombre = r['Name'] || tick || isin;
      const totalCcy = (cTotalCcy && r[cTotalCcy]) || 'EUR';
      const total = Math.abs(num(cTotal ? r[cTotal] : NaN));
      const qty = Math.abs(num(r['No. of shares']));
      const totalEur = () => {
        if (isFinite(total)) return toEUR(total, totalCcy, f);
        const p = num(cPrice ? r[cPrice] : NaN);
        return toEUR(p * qty, (cPriceCcy && r[cPriceCcy]) || 'EUR', f);
      };
      const clase = /crypto|cripto/i.test(r['Instrument type'] || '') ? 'cripto' : 'valor';
      if (/(buy|compra)/.test(accion)) {
        ev.push({ fecha: f, tipo: 'compra', clase, activo: isin || tick, isin, nombre, cantidad: qty, eur: totalEur(), broker: 'Trading 212', origen: i + 2 });
      } else if (/(sell|venta)/.test(accion)) {
        ev.push({ fecha: f, tipo: 'venta', clase, activo: isin || tick, isin, nombre, cantidad: qty, eur: totalEur(), broker: 'Trading 212', origen: i + 2 });
      } else if (/dividend/.test(accion)) {
        const neto = totalEur();
        const wht = Math.abs(num(cWht ? r[cWht] : NaN));
        const whtEur = isFinite(wht) && wht > 0 ? toEUR(wht, (cWhtCcy && r[cWhtCcy]) || (cPriceCcy && r[cPriceCcy]) || 'EUR', f) : 0;
        ev.push({ fecha: f, tipo: 'dividendo', clase: 'valor', activo: isin || tick, isin, nombre, eur: neto + whtEur, retencionEur: whtEur, pais: isin.slice(0, 2), broker: 'Trading 212', origen: i + 2 });
      } else if (/interest/.test(accion)) {
        ev.push({ fecha: f, tipo: 'interes', eur: totalEur(), broker: 'Trading 212', nombre: 'Intereses', origen: i + 2 });
      } else if (/split|stock distribution|spin|merger|custom/.test(accion)) {
        av.push(`Trading 212, fila ${i + 2}: «${r['Action']}» de ${nombre} (${f}). Los splits, fusiones y escisiones no se calculan solos todavía: revísalo con el asesor.`);
      }
    });
    return { broker: 'Trading 212', eventos: ev, avisos: av };
  }

  function esIBKR(text) { return /^﻿?"?Statement"?,"?Header"?/m.test(text) || /^Trades,Header,/m.test(text); }
  function leerIBKR(text, toEUR) {
    const ev = [], av = [];
    const lines = splitLines(text.replace(/^﻿/, ''));
    const headers = {}; const isinDe = {};
    const secciones = [];
    lines.forEach(l => {
      const c = parseCSVLine(l, ',');
      const sec = c[0], kind = c[1];
      if (kind === 'Header') { headers[sec] = c; return; }
      if (kind !== 'Data') return;
      const h = headers[sec]; if (!h) return;
      const o = {}; h.forEach((name, i) => { o[name] = c[i]; });
      secciones.push([sec, o]);
      if (sec === 'Financial Instrument Information' && o['Symbol'] && o['Security ID']) {
        o['Symbol'].split(',').forEach(s => { isinDe[s.trim()] = o['Security ID']; });
      }
    });
    const isinDeDesc = d => { const m = String(d || '').match(/\(([A-Z]{2}[A-Z0-9]{9}\d)\)/); return m ? m[1] : ''; };
    const simbDeDesc = d => String(d || '').split('(')[0].trim();
    const divs = {};
    secciones.forEach(([sec, o], idx) => {
      if (sec === 'Trades') {
        const disc = o['DataDiscriminator'];
        if (disc && !/^(Order|Trade|ClosedLot)$/i.test(disc)) return;
        if (disc === 'ClosedLot') return;
        const cat = o['Asset Category'] || '';
        const f = fecha(o['Date/Time']); if (!f) return;
        const ccy = o['Currency'] || 'USD';
        const q = num(o['Quantity']); const proceeds = num(o['Proceeds']); const fee = num(o['Comm/Fee']) || 0;
        const simb = o['Symbol'];
        if (/forex/i.test(cat)) return; // cambio de divisa: no es venta de valores
        if (!/stock|etf|fund/i.test(cat)) {
          av.push(`Interactive Brokers: operación de «${cat}» (${simb}, ${f}). Opciones, futuros y CFD no se calculan en esta versión.`);
          return;
        }
        const isin = isinDe[simb] || '';
        if (q > 0) ev.push({ fecha: f, tipo: 'compra', clase: 'valor', activo: isin || simb, isin, nombre: simb, cantidad: q, eur: toEUR(-proceeds - fee, ccy, f), broker: 'Interactive Brokers', origen: idx });
        else if (q < 0) ev.push({ fecha: f, tipo: 'venta', clase: 'valor', activo: isin || simb, isin, nombre: simb, cantidad: -q, eur: toEUR(proceeds + fee, ccy, f), broker: 'Interactive Brokers', origen: idx });
      } else if (sec === 'Dividends' || sec === 'Withholding Tax' || sec === 'Payment In Lieu Of Dividends') {
        const f = fecha(o['Date']); if (!f) return;
        const ccy = o['Currency']; if (!ccy || /^total/i.test(ccy)) return;
        const desc = o['Description'] || ''; const amt = num(o['Amount']); if (!isFinite(amt)) return;
        const isin = isinDeDesc(desc); const simb = simbDeDesc(desc);
        const k = (isin || simb) + '|' + f;
        divs[k] = divs[k] || { fecha: f, activo: isin || simb, isin, nombre: simb, bruto: 0, ret: 0 };
        const eur = toEUR(amt, ccy, f);
        if (sec === 'Withholding Tax') divs[k].ret += -eur; else divs[k].bruto += eur;
      } else if (sec === 'Interest') {
        const f = fecha(o['Date']); const ccy = o['Currency']; const amt = num(o['Amount']);
        if (!f || !ccy || /^total/i.test(ccy) || !isFinite(amt)) return;
        ev.push({ fecha: f, tipo: 'interes', eur: toEUR(amt, ccy, f), broker: 'Interactive Brokers', nombre: 'Intereses' });
      }
    });
    Object.values(divs).forEach(d => {
      ev.push({ fecha: d.fecha, tipo: 'dividendo', clase: 'valor', activo: d.activo, isin: d.isin, nombre: d.nombre, eur: d.bruto, retencionEur: d.ret, pais: (d.isin || '').slice(0, 2), broker: 'Interactive Brokers' });
    });
    if (!ev.length) av.push('Interactive Brokers: no he encontrado operaciones. Descarga el «Activity Statement» en formato CSV (Informes → Extractos → Actividad), no el PDF.');
    return { broker: 'Interactive Brokers', eventos: ev, avisos: av };
  }

  const ALIAS_CRIPTO = { XBT: 'BTC', XXBT: 'BTC', XETH: 'ETH', XXRP: 'XRP', XLTC: 'LTC', XXLM: 'XLM', XDG: 'DOGE', XXDG: 'DOGE', XETC: 'ETC', XZEC: 'ZEC', XXMR: 'XMR', XREP: 'REP', XMLN: 'MLN', ZEUR: 'EUR', ZUSD: 'USD', ZGBP: 'GBP', ZCAD: 'CAD', ZJPY: 'JPY', ZCHF: 'CHF', ZAUD: 'AUD' };
  const FIAT = ['EUR', 'USD', 'GBP', 'CAD', 'JPY', 'CHF', 'AUD'];
  const norm = a => ALIAS_CRIPTO[a] || a;
  function partirPar(par) {
    par = String(par || '').toUpperCase().trim();
    if (par.includes('/')) { const [b, q] = par.split('/'); return [norm(b), norm(q)]; }
    const quotes = ['ZEUR', 'ZUSD', 'ZGBP', 'ZCAD', 'ZJPY', 'ZCHF', 'USDT', 'USDC', 'EUR', 'USD', 'GBP', 'CAD', 'JPY', 'CHF', 'AUD', 'XXBT', 'XBT', 'XETH', 'ETH', 'BTC', 'DAI'];
    for (const q of quotes) {
      if (par.endsWith(q) && par.length > q.length) return [norm(par.slice(0, -q.length)), norm(q)];
    }
    return [par, '?'];
  }
  function esKraken(header) { return header.includes('pair') && header.includes('vol') && header.includes('cost'); }
  function leerKraken(tabla, toEUR) {
    const ev = [], av = [];
    tabla.rows.forEach((r, i) => {
      const f = fecha(r['time']); if (!f) return;
      const [base, quote] = partirPar(r['pair']);
      const vol = num(r['vol']), cost = num(r['cost']), fee = num(r['fee']) || 0;
      const tipo = (r['type'] || '').toLowerCase();
      if (!isFinite(vol) || !isFinite(cost)) return;
      if (FIAT.includes(base)) return; // cambio de divisa, no es cripto
      let quoteEnEur;
      try {
        if (FIAT.includes(quote) || ESTABLES[quote]) quoteEnEur = x => toEUR(x, quote, f);
      } catch (e) { quoteEnEur = null; }
      if (!quoteEnEur) {
        av.push(`Kraken, fila ${i + 2}: ${r['pair']} el ${f} es un cambio entre dos cripto (${base} por ${quote}). Hacienda lo cuenta como venta, pero esta versión no sabe su valor en euros: apúntalo para el asesor.`);
        return;
      }
      if (tipo === 'buy') {
        ev.push({ fecha: f, tipo: 'compra', clase: 'cripto', activo: base, nombre: base, cantidad: vol, eur: quoteEnEur(cost + fee), broker: 'Kraken', origen: i + 2 });
        if (ESTABLES[quote]) ev.push({ fecha: f, tipo: 'venta', clase: 'cripto', activo: quote, nombre: quote, cantidad: cost + fee, eur: quoteEnEur(cost + fee), broker: 'Kraken', origen: i + 2, permuta: true });
      } else if (tipo === 'sell') {
        ev.push({ fecha: f, tipo: 'venta', clase: 'cripto', activo: base, nombre: base, cantidad: vol, eur: quoteEnEur(cost - fee), broker: 'Kraken', origen: i + 2, permuta: !!ESTABLES[quote] });
        if (ESTABLES[quote]) ev.push({ fecha: f, tipo: 'compra', clase: 'cripto', activo: quote, nombre: quote, cantidad: cost - fee, eur: quoteEnEur(cost - fee), broker: 'Kraken', origen: i + 2 });
      }
    });
    return { broker: 'Kraken', eventos: ev, avisos: av };
  }

  // Plantilla propia, para cualquier otro bróker:
  // fecha;tipo;activo;nombre;cantidad;importe;moneda;comision;retencion;clase
  function esPlantilla(header) { const h = header.map(x => x.toLowerCase()); return h.includes('fecha') && h.includes('tipo') && h.includes('activo') && h.includes('importe'); }
  function leerPlantilla(tabla, toEUR) {
    const ev = [], av = [];
    const g = (r, k) => { const key = Object.keys(r).find(x => x.toLowerCase() === k); return key ? r[key] : ''; };
    tabla.rows.forEach((r, i) => {
      const f = fecha(g(r, 'fecha')); if (!f) return;
      const t = g(r, 'tipo').toLowerCase(); const ccy = g(r, 'moneda') || 'EUR';
      const imp = Math.abs(num(g(r, 'importe'))); const com = Math.abs(num(g(r, 'comision'))) || 0;
      const ret = Math.abs(num(g(r, 'retencion'))) || 0;
      const activo = g(r, 'activo'); const clase = /cript/i.test(g(r, 'clase')) ? 'cripto' : 'valor';
      const isin = /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(activo) ? activo : '';
      const base = { fecha: f, clase, activo, isin, nombre: g(r, 'nombre') || activo, broker: 'Otro bróker', origen: i + 2 };
      if (t.startsWith('compra')) ev.push({ ...base, tipo: 'compra', cantidad: Math.abs(num(g(r, 'cantidad'))), eur: toEUR(imp + com, ccy, f) });
      else if (t.startsWith('venta')) ev.push({ ...base, tipo: 'venta', cantidad: Math.abs(num(g(r, 'cantidad'))), eur: toEUR(imp - com, ccy, f) });
      else if (t.startsWith('divid')) ev.push({ ...base, tipo: 'dividendo', eur: toEUR(imp, ccy, f), retencionEur: toEUR(ret, ccy, f), pais: isin.slice(0, 2) });
      else if (t.startsWith('inter')) ev.push({ ...base, tipo: 'interes', eur: toEUR(imp, ccy, f) });
    });
    return { broker: 'Otro bróker', eventos: ev, avisos: av };
  }

  function leerArchivo(nombre, text, toEUR) {
    if (esIBKR(text)) return leerIBKR(text, toEUR);
    const tabla = parseTable(text);
    if (esTrading212(tabla.header)) return leerTrading212(tabla, toEUR);
    if (esKraken(tabla.header)) return leerKraken(tabla, toEUR);
    if (esPlantilla(tabla.header)) return leerPlantilla(tabla, toEUR);
    return { broker: '?', eventos: [], avisos: [`No reconozco «${nombre}». Ahora mismo leo Trading 212 (CSV del historial), Interactive Brokers (Activity Statement en CSV), Kraken (trades.csv) y la plantilla para otros brókers.`] };
  }

  // ---------- cálculo ----------
  // Límite del convenio para dividendos (lo máximo que Hacienda te deja restar, en % del bruto).
  const LIMITE_CONVENIO = { US: 0.15, DE: 0.15, FR: 0.15, CH: 0.15, NL: 0.15, IT: 0.15, CA: 0.15, DK: 0.15, NO: 0.15, SE: 0.15, AU: 0.15, BE: 0.15, AT: 0.15, FI: 0.15, PT: 0.15, JP: 0.10, GB: 0.10, IE: 0.0, LU: 0.15, BR: 0.15, MX: 0.15 };

  function calcular(eventos, anio) {
    const avisos = [];
    const orden = { compra: 0, venta: 1, dividendo: 2, interes: 3 };
    eventos = eventos.slice().sort((a, b) => a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : orden[a.tipo] - orden[b.tipo]);

    const lotes = {};       // activo -> [{fecha, cantidad, eur}]
    const compras = {};     // activo -> [{fecha, cantidad}] (para la regla de los 2 meses)
    eventos.filter(e => e.tipo === 'compra').forEach(e => { (compras[e.activo] = compras[e.activo] || []).push(e); });
    const ventas = [];
    const EPS = 1e-9;

    for (const e of eventos) {
      if (e.tipo === 'compra') {
        (lotes[e.activo] = lotes[e.activo] || []).push({ fecha: e.fecha, cantidad: e.cantidad, eur: e.eur, ref: e });
      } else if (e.tipo === 'venta') {
        const cola = lotes[e.activo] = lotes[e.activo] || [];
        let falta = e.cantidad, coste = 0; const usados = [];
        while (falta > EPS && cola.length) {
          const l = cola[0]; const usa = Math.min(falta, l.cantidad);
          const parte = l.eur * usa / l.cantidad;
          coste += parte; usados.push({ fecha: l.fecha, cantidad: usa, eur: parte, ref: l.ref });
          l.eur -= parte; l.cantidad -= usa; falta -= usa;
          if (l.cantidad <= EPS) cola.shift();
        }
        const v = { ...e, valorTransmision: e.eur, valorAdquisicion: coste, ganancia: e.eur - coste, lotes: usados, sinHistorial: falta > 1e-6 ? falta : 0 };
        if (v.sinHistorial && e.fecha.slice(0, 4) === String(anio)) {
          avisos.push(`${e.nombre} (${e.fecha}): vendes ${fmtN(e.cantidad)} pero solo constan compradas ${fmtN(e.cantidad - falta)}. Sube también los archivos de años anteriores, o el precio de compra saldrá a 0 € y pagarías de más.`);
        }
        ventas.push(v);
      }
    }

    // regla de los 2 meses (valores) y aviso de 1 año (cripto)
    for (const v of ventas) {
      v.perdidaDiferida = 0;
      if (v.ganancia >= 0) continue;
      const usadas = new Set(v.lotes.map(l => l.ref));
      if (v.clase === 'valor') {
        const desde = addMonths(v.fecha, -2), hasta = addMonths(v.fecha, 2);
        const recompra = (compras[v.activo] || []).filter(c => c.fecha >= desde && c.fecha <= hasta && !usadas.has(c))
          .reduce((s, c) => s + c.cantidad, 0);
        if (recompra > 0) {
          const parte = Math.min(1, recompra / v.cantidad);
          v.perdidaDiferida = v.ganancia * parte; // negativo
          v.regla2meses = true;
        }
      } else {
        const desde = addMonths(v.fecha, -12), hasta = addMonths(v.fecha, 12);
        const rec = (compras[v.activo] || []).some(c => c.fecha >= desde && c.fecha <= hasta && !usadas.has(c));
        if (rec && !v.permuta) v.avisoCripto = true;
      }
    }

    const delAnio = x => x.fecha.slice(0, 4) === String(anio);
    const vAnio = ventas.filter(delAnio).filter(v => !(v.permuta && Math.abs(v.ganancia) < 0.005 && ESTABLES[v.activo]));
    const divs = eventos.filter(e => e.tipo === 'dividendo' && delAnio(e));
    const ints = eventos.filter(e => e.tipo === 'interes' && delAnio(e));

    const resumir = lista => {
      const por = {};
      lista.forEach(v => {
        const k = v.activo; const p = por[k] = por[k] || { activo: k, isin: v.isin || '', nombre: v.nombre, clase: v.clase, brokers: new Set(), valorTransmision: 0, valorAdquisicion: 0, ganancia: 0, perdidaDiferida: 0, ventas: 0, regla2meses: false, avisoCripto: false };
        p.brokers.add(v.broker); p.valorTransmision += v.valorTransmision; p.valorAdquisicion += v.valorAdquisicion;
        p.ganancia += v.ganancia; p.perdidaDiferida += v.perdidaDiferida; p.ventas++;
        p.regla2meses = p.regla2meses || !!v.regla2meses; p.avisoCripto = p.avisoCripto || !!v.avisoCripto;
      });
      return Object.values(por).map(p => ({ ...p, brokers: [...p.brokers].join(', ') })).sort((a, b) => a.nombre.localeCompare(b.nombre));
    };
    const valores = resumir(vAnio.filter(v => v.clase === 'valor'));
    const cripto = resumir(vAnio.filter(v => v.clase === 'cripto'));
    const suma = (l, k) => l.reduce((s, x) => s + (x[k] || 0), 0);

    const dividendos = {};
    divs.forEach(d => {
      const k = d.activo; const p = dividendos[k] = dividendos[k] || { activo: k, isin: d.isin || '', nombre: d.nombre, pais: d.pais || '', bruto: 0, retencion: 0 };
      p.bruto += d.eur; p.retencion += d.retencionEur || 0;
    });
    const divLista = Object.values(dividendos).map(p => {
      const esp = p.pais === 'ES';
      const lim = LIMITE_CONVENIO[p.pais] !== undefined ? LIMITE_CONVENIO[p.pais] : 0.15;
      const deducible = esp ? 0 : Math.min(p.retencion, p.bruto * lim, p.bruto * 0.19);
      const exceso = esp ? 0 : Math.max(0, p.retencion - p.bruto * lim);
      return { ...p, extranjero: !esp, retencionEspana: esp ? p.retencion : 0, deducible, exceso, limite: lim };
    }).sort((a, b) => a.nombre.localeCompare(b.nombre));
    divLista.filter(d => d.exceso > 0.5).forEach(d => avisos.push(`${d.nombre}: te retuvieron ${fmtE(d.retencion)}, más del ${Math.round(d.limite * 100)} % del convenio. La diferencia (${fmtE(d.exceso)}) no te la devuelve Hacienda: se pide al país de origen (o firma el W-8BEN si es EE. UU.).`));

    const tot = {
      valores: { transmision: suma(valores, 'valorTransmision'), adquisicion: suma(valores, 'valorAdquisicion'), ganancia: suma(valores, 'ganancia'), diferida: suma(valores, 'perdidaDiferida') },
      cripto: { transmision: suma(cripto, 'valorTransmision'), adquisicion: suma(cripto, 'valorAdquisicion'), ganancia: suma(cripto, 'ganancia') },
      dividendos: { bruto: suma(divLista, 'bruto'), retencionExtranjera: suma(divLista.filter(d => d.extranjero), 'retencion'), retencionEspana: suma(divLista, 'retencionEspana'), deducible: suma(divLista, 'deducible') },
      intereses: suma(ints, 'eur')
    };
    tot.valores.computable = tot.valores.ganancia - tot.valores.diferida;
    if (valores.some(v => v.regla2meses)) avisos.push('Hay pérdidas afectadas por la regla de los 2 meses (recompraste lo mismo poco antes o después). Esa parte no se resta este año: se restará cuando vendas las acciones recompradas.');
    if (cripto.some(v => v.avisoCripto)) avisos.push('Vendiste alguna cripto en pérdidas y la recompraste en menos de un año. Hacienda podría retrasar esa pérdida (no está del todo claro para cripto): coméntalo con el asesor.');

    return { anio, valores, cripto, dividendos: divLista, intereses: ints, totales: tot, avisos, ventasDetalle: vAnio };
  }

  function fmtN(x) { return (Math.round(x * 1e6) / 1e6).toLocaleString('es-ES'); }
  function fmtE(x) { return (isFinite(x) ? x : 0).toLocaleString('es-ES', { style: 'currency', currency: 'EUR' }); }

  const API = { parseTable, num, fecha, addMonths, makeFX, leerArchivo, calcular, partirPar, fmtE, fmtN, r2 };
  if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.RentaMotor = API;
})(typeof window !== 'undefined' ? window : globalThis);
