// Сопоставляет наблюдения по коду 1С. Рост остатка ВБ может включать возвраты.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function klin(point, code) {
  const qty = row => Object.entries(row?.wh || {})
    .filter(([name]) => /клин/i.test(name))
    .reduce((sum, [, count]) => sum + count, 0);
  return qty(point.bySup?.[code]) + qty(point.reserve?.[code]);
}

function observations(rd, until) {
  const history = rd.whHistory || {};
  const wb = rd.wbStockHistory || {};
  const dates = Object.keys(history).filter(d => d <= until).sort();
  const wbDates = Object.keys(wb).filter(d => d <= until).sort();
  const movements = [];
  for (let i = 1; i < dates.length; i++) {
    const from = dates[i-1], date = dates[i], a = history[from], b = history[date];
    if (date >= '2026-12-16') continue; // Колонка Клина снята, отгрузка этим не подтверждается.
    if (!a.reserve || !b.reserve) continue;
    for (const code of new Set([...Object.keys(a.bySup || {}), ...Object.keys(a.reserve)])) {
      if (rd.warehouse?.dirBySup?.[code] === 'WBES') continue;
      const decline = klin(a, code) - klin(b, code);
      if (decline <= 0) continue;
      const end = Date.parse(date) + 7 * 86400000;
      const firstGrowth = wbDates.find((d,j) => j > 0 && d >= date && Date.parse(d) <= end &&
        wbDates[j-1] >= from && wb[d][code] != null && wb[wbDates[j-1]][code] != null &&
        wb[d][code] > wb[wbDates[j-1]][code]);
      movements.push({code, from, date, decline, firstGrowth: firstGrowth || null,
        fullWindow: wbDates.some(d => Date.parse(d) >= end)});
    }
  }
  return movements;
}

if (require.main === module) {
  const data = fs.readFileSync(path.join(__dirname,'../decrypted/wb-data.js'),'utf8');
  const rd = vm.runInNewContext(data + '\nREAL_DATA');
  const date = process.argv[2] || rd.warehouse.date;
  const events = observations(rd, date);
  const mature = events.filter(e => e.fullWindow);
  console.log('Клин → ВБ. Убытий с полным семидневным окном:', mature.length,
    'из них с наблюдаемым ростом остатка ВБ:', mature.filter(e => e.firstGrowth).length);
  for (const e of events.filter(e => e.date === date)) {
    console.log(e.code, e.from, '→', e.date, 'убыло', e.decline, 'шт. Рост ВБ:', e.firstGrowth || 'пока не наблюдался');
  }
}
module.exports = {observations};
