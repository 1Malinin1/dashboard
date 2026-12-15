'use strict';
// Помесячный контроль по тому же модулю, что и на главной. Читает только локальную расшифровку.
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const settlements = require('../calc/settlements.js');
function read(name) {
  return fs.readFileSync(path.join(__dirname,'..','decrypted',name),'utf8');
}
function compute(rd, {BAKED_FINANCE, MODELED_FINANCE, BAKED_ADS}) {
  const fact = new Set(BAKED_FINANCE.map(r=>r.date));
  const rows = BAKED_FINANCE.concat(MODELED_FINANCE.filter(r=>!fact.has(r.date)));
  const seen = new Set(BAKED_ADS.map(r=>r.date));
  const ads = BAKED_ADS.slice();
  for (const p of rd.adPerf?.parts || []) {
    const n = (Date.parse(p.to)-Date.parse(p.from))/86400000+1;
    for (let k=0;k<n;k++) {
      const date = new Date(Date.parse(p.from)+k*86400000).toISOString().slice(0,10);
      if (seen.has(date)) continue;
      for (const [sku,v] of Object.entries(p.bySku)) {
        if (v.spend>0) ads.push({date,sku,spend:v.spend/n});
      }
    }
  }
  return settlements.months(rd, rows, ads);
}
if (require.main===module) {
  const rd=vm.runInNewContext(read('wb-data.js')+'\nREAL_DATA');
  const rep=vm.runInNewContext(read('wb-reports.js')+'\n;({BAKED_FINANCE,MODELED_FINANCE,BAKED_ADS})');
  const data=compute(rd,rep);
  if (!data.length) throw Error('Нет замера срока реализации Ozon');
  for(const p of data) {
    const v=p.result;
    if (Math.abs(v.net-v.ad-v.cogs-v.profit)>0.02) throw Error('Расхождение итогов '+p.key);
    if (p.actual && Math.abs(p.details.reduce((s,x)=>s+x.reportProfit,0)-p.actual.profit)>0.02) throw Error('Расхождение с отчётом '+p.key);
    console.log(p.mp==='wb'?'ВБ':'Ozon',p.from,p.to,p.actual?'Продажи МП':'оценка',
      'вклад',Math.round(v.profit),'маржа',v.margin===null?'—':(100*v.margin).toFixed(2)+'%',
      'строк вне расчёта',v.missing,'пропуски в днях модели',p.gaps.join(',')||'нет');
  }
}
module.exports={compute};
