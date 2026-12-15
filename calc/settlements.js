/* Сверка продаж по календарным месяцам с октября 2026 года.
   Выкуп и ДРР по заказам по-прежнему считаются отдельно. Данные в этот файл не входят. */
(function(root) {
  'use strict';
  const oz = typeof module === 'object' && module.exports ? require('./ozon-fin.js') : root.OzFin;
  const sum = (arr, fn) => arr.reduce((s, r) => s + fn(r), 0);
  const day = d => new Date(Date.parse(d) + 86400000).toISOString().slice(0,10);
  const holds = ['logistics','penalty','storage','reimb','deduction','priyomka','loyalty','loyaltyPts'];
  const amount = v => Math.round(v * 100) / 100;

  // При смене цены в середине месяца «Продажи МП» не даёт разбивки продаж по дням.
  // В таком случае используем структуру продаж из дневного расчёта и помечаем оценку.
  function reported(items, from, to, calculator, estimate = []) {
    const prices = new Map(estimate.filter(r => r.qty > 0 && r.cogs != null).map(r => [r.code, r.cogs / r.qty]));
    return items.map(x => {
      const code = x.code, changed = (calculator.costMap.hist[code] || []).some(e => e.from > from && e.from <= to);
      const price = changed ? prices.get(code) : calculator.costAt(code,to);
      const priced = price > 0;
      const cogs = priced ? amount(x.qty * price) : (x.qty || x.cost ? null : 0);
      const revenue = amount(x.sales - x.spp);
      const net = amount(revenue - x.comm - x.log - x.stor - x.fines - x.other - x.util - x.ins + x.dopl + x.vozm);
      if (Math.abs(net - x.promo - x.cost - x.profit) > 0.02) throw Error('Не сходится строка «Продажи МП» ' + code);
      return {code, qty:x.qty, revenue, net, ad:x.promo, cogs, price:priced ? price : null, weighted:changed,
        profit:cogs === null ? null : amount(net - x.promo - cogs), reportProfit:x.profit, reportCost:x.cost};
    });
  }

  function total(rows) {
    const covered = rows.filter(r => r.cogs !== null);
    const missing = rows.filter(r => r.cogs === null);
    const out = {missing:missing.length, missingQty:sum(missing,r=>r.qty),
      excludedProfit:sum(missing,r=>r.reportProfit || 0), weighted:covered.filter(r=>r.weighted).length};
    for (const k of ['qty','revenue','net','ad','cogs','profit']) out[k] = sum(covered,r=>r[k]);
    out.margin = out.revenue ? out.profit / out.revenue : null;
    return out;
  }

  function months(rd, wbRows, wbAds) {
    const m = rd.ozon?.meta;
    if (!m?.realizationLag) return [];
    const from = m.realizationLag.from, end = a => a?.[a.length-1];
    const dates = rd.ozon.orderSeries.dates, to = end(dates);
    const calc = oz.create(rd);
    const byId = new Map(rd.catalog.map(r => [String(r.sku),r]));
    const out = new Map();
    function period(mp,d) {
      const key = d.slice(0,7), id = mp+key;
      if (!out.has(id)) out.set(id, {mp, key, start:key+'-01', to:d, days:new Set(), rows:new Map()});
      const p = out.get(id);
      p.days.add(d);
      if (p.to < d) p.to = d;
      return p;
    }
    function line(p,code) {
      if (!p.rows.has(code)) p.rows.set(code,{code,qty:0,revenue:0,net:0,ad:0,cogs:0});
      return p.rows.get(code);
    }
    function add(p,code,qty,revenue,net,ad,cogs) {
      const t = line(p,code);
      t.qty += qty; t.revenue += revenue; t.net += net; t.ad += ad;
      t.cogs = cogs === null || t.cogs === null ? null : t.cogs + cogs;
    }
    for (const d of dates) if (d>=from) period('oz',d);
    // Декабрьская реализация содержит оплату покупателя, но выручку для сопоставимой
    // маржи берём в предельных ценах. К оплате уже учтена скидка в комиссии.
    for (const r of calc.realizationRows(from,to)) add(period('oz',r.date),r.sku,r.qty,r.tariffRevenue,r.net,r.ad,r.cogs);
    const wbCode = id => String(byId.get(String(id))?.supplierCode || id);
    for (const r of wbRows) {
      if (r.date < from) continue;
      const code = wbCode(r.sku), qty = r.qty - (r.returnsQty||0), cp = calc.costAt(code,r.date);
      add(period('wb',r.date),code,qty,r.revenue,r.payout - sum(holds,k=>r[k]||0),0,qty && !(cp>0) ? null : qty*cp);
    }
    for (const r of wbAds) {
      const p = out.get('wb'+r.date.slice(0,7));
      if (p && p.days.has(r.date) && r.spend) line(p,wbCode(r.sku)).ad += r.spend;
    }
    const result = [];
    for (const p of out.values()) {
      const estimate = [...p.rows.values()].map(v => ({...v,profit:v.cogs===null ? null : v.net-v.cogs-v.ad}));
      const book = (p.mp==='oz' ? m : rd.meta).ue?.months?.[p.key];
      const closed = book?.items && book.from===p.start && book.to===p.to && day(p.to).slice(0,7)!==p.key;
      const details = closed ? reported(book.items,book.from,book.to,calc,estimate) : estimate;
      const gaps = [];
      for (let d=p.start; d<=p.to; d=day(d)) {
        const ads = p.mp==='oz' ? calc.partIdx(d)>=0 && calc.feeOn(d)
          : rd.adPerf?.parts?.some(a=>a.from<=d && a.to>=d);
        if (!p.days.has(d) || !ads) gaps.push(d);
      }
      result.push({mp:p.mp,key:p.key,from:p.start,to:p.to,details,estimate,model:total(estimate),
        result:total(details),gaps,actual:closed ? book.totals : null});
    }
    return result.sort((a,b)=>b.key.localeCompare(a.key)||b.mp.localeCompare(a.mp));
  }
  const api = {months,reported,total};
  if (typeof module === 'object' && module.exports) module.exports=api;
  else root.Settlements=api;
})(typeof window !== 'undefined' ? window : this);
