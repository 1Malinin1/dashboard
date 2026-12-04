// Разбирает отчёты Озона «Заказы» (xlsx/csv) → свод по (дата+артикул) и по товарам.
// Пишет decrypted/ozon-orders.json: {byDateArt, byDate, byDateNet, perArt, perArtNet, statuses}.
// «Наши» — артикул ∈ supplierCode WB-каталога. Дедуп по «Номер отправления + SKU»
// (НЕ по дате: форматы дат различаются — csv Д/М, xlsx М/Д, определяем пофайлово).
// Заказано = все статусы (gross); net = без «Отменён» → процент выкупа = net/gross.
'use strict';
const fs=require('fs'),vm=require('vm'),path=require('path');
const XLSX=require('./node_modules/xlsx');
const {SALE_MODEL_FROM}=require('../calc/ozon-fin.js');
const ROOT=path.join(__dirname,'..'), OUT=path.join(ROOT,'decrypted');
let files=process.argv.slice(2);
const RESET=files.includes('--reset'); files=files.filter(f=>f!=='--reset');
if(!files.length){console.error('usage: node scripts/ozon-ingest-orders.cjs [--reset] <файл1> <файл2> ...');process.exit(1);}
const ctx={};vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(OUT,'wb-data.js'),'utf8')+"\nglobalThis.__RD=REAL_DATA;",ctx);
/* «НАШ» — ЕДИНЫЙ ПРИЗНАК lib/our-codes.cjs (16.11.2026). Раньше здесь был фильтр «есть карточка ВБ»,
   и заказы новинок, которые продаются только на Ozon (519573, 519575, 519400…), выпадали молча:
   20 заказов за 09–15.11 не попали в ряд, хотя воронка и XWAY их видели. Отсеянное теперь печатается. */
const OUR=require('./lib/our-codes.cjs')(ctx.__RD);
function num(v){const n=parseFloat((''+v).replace(/\s/g,'').replace(',','.'));return isNaN(n)?0:n;}
function load(f){ if(f.endsWith('.csv')){const t=fs.readFileSync(f,'utf8');const sep=(t.split(/\r?\n/)[0].split(';').length>2)?';':',';/* raw:true — даты остаются ТЕКСТОМ. Без него SheetJS сам читает «05.11.2026 10:40» как
     5 мая/11 мая (М.Д) ещё до detectFmt — так 06.11.2026 день 05.11 лёг 11 мая. */
  return XLSX.read(t.replace(/^\uFEFF/,''),{type:'string',FS:sep,raw:true});}
  return XLSX.read(fs.readFileSync(f),{type:'buffer',cellStyles:false,cellFormula:false}); }
// Разделитель даты бывает и «/» (7/24/26), и «.» (22.07.2026) — зависит от выгрузки.
// Порядок полей (MD/DM) определяется отдельно, пофайлово, через detectFmt.
function parts(s,fmt){const iso8=(''+s).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);if(iso8)return{y:+iso8[1],m:+iso8[2],d:+iso8[3]};const p=(''+s).trim().split(' ')[0].split(/[/.]/);if(p.length!==3)return null;let a=+p[0],b=+p[1],y=+p[2];if(!(a>0&&b>0&&y>0))return null;if(y<100)y+=2000;const m=fmt==='MD'?a:b,d=fmt==='MD'?b:a;if(!(m>=1&&m<=12&&d>=1&&d<=31))return null;return{y,m,d};}
function iso(o){return o.y+'-'+String(o.m).padStart(2,'0')+'-'+String(o.d).padStart(2,'0');}
// Определяем порядок полей даты (М/Д или Д/М) ПОФАЙЛОВО. Сначала жёсткие признаки:
// значение >12 может быть только днём. Если оба поля ≤12 (напр. «1/5/26 · 2/5/26 · 3/5/26»),
// выбираем формат, дающий более КОМПАКТНЫЙ период: выгрузка Озона — это несколько подряд
// идущих дней, а не «5 января, 5 февраля, 5 марта». Считаем по ВСЕМ строкам файла, а не
// только по нашим товарам: на паре дат разброс не отличить, и формат угадывался наугад
// (реальный случай: файл за 1–3 мая прочитался как 5 января / 5 февраля / 5 марта).
function detectFmt(strs){
  let maxA=0,maxB=0;
  for(const s of strs){const p=(''+s).trim().split(' ')[0].split(/[/.]/);if(p.length!==3)continue;
    const a=+p[0],b=+p[1]; if(a>maxA)maxA=a; if(b>maxB)maxB=b;}
  if(maxA>12&&maxB<=12) return 'DM';
  if(maxB>12&&maxA<=12) return 'MD';
  const r={};
  for(const f of ['MD','DM']){ let ok=true,mn=null,mx=null,mons=new Set();
    for(const s of strs){const o=parts(s,f);if(!o){ok=false;break;}
      const t=Date.UTC(o.y,o.m-1,o.d); if(mn==null||t<mn)mn=t; if(mx==null||t>mx)mx=t; mons.add(o.y+'-'+o.m);}
    if(ok) r[f]={span:(mx-mn)/864e5, mons:mons.size}; }
  const k=Object.keys(r); if(!k.length) return 'MD';
  /* НИЧЬЯ (06.11.2026): файл целиком за ОДИН день «05.11.2026» — оба порядка дают 1 день,
     и сортировка молча брала MD → 11 мая. Решаем по разделителю: у Озона «.» — всегда
     Д.М.Г (csv), «/» — М/Д/Г (xlsx). */
  const sep=(''+(strs[0]||'')).includes('/')?'/':'.';
  const pref=sep==='.'?'DM':'MD';
  return k.sort((a,b)=>(r[a].mons-r[b].mons)||(r[a].span-r[b].span)||((a===pref?0:1)-(b===pref?0:1)))[0];
}
// Все наши строки из переданных файлов, ключ = «номер отправления + SKU».
// Внутри одного прогона повтор ключа отбрасывается сразу; сверка с уже загруженным —
// ниже, по сохранённому в своде списку ключей.
const rowsByKey=new Map();
const newDates=new Set();
const skuByShipment=new Map();
let ours=0;
for(const f of files){
  const wb=load(f);const rows=XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{header:1,raw:false,defval:''});
  const H=rows[0];const iOtpr=H.indexOf('Номер отправления'),iAcc=H.indexOf('Принят в обработку'),iStatus=H.indexOf('Статус'),iArt=H.indexOf('Артикул'),iSku=H.indexOf('SKU'),iQty=H.indexOf('Количество');
  /* ЦЕНА ЗАКАЗА — ОЗОН ПЕРЕИМЕНОВАЛ КОЛОНКУ (08.09.2026). Была «Ваша цена», стала
     «Предельная цена»; значения совпадают (сверено построчно с «Суммой отправления»).
     Ищем по списку имён: молча взять первую попавшуюся нельзя — если ни одна не найдётся,
     деньги залились бы нулями, а штуки нет, и день выглядел бы как «продажи без выручки».
     Именно так и случилось 08.09: 339 шт при 0 ₽. Поэтому ниже стоит явная ошибка. */
  const tariffNames=['Сумма для расчета тарифа','Сумма для расчёта тарифа'];
  const PRICE_COLS=[...tariffNames,'Ваша цена','Предельная цена'];
  let iPrice=-1, priceCol=null;
  for(const n of PRICE_COLS){ const i=H.indexOf(n); if(i>=0){ iPrice=i; priceCol=n; break; } }
  if(iPrice<0) throw new Error('не нашёл колонку цены в '+path.basename(f)
    +' — искал: '+PRICE_COLS.join(' / ')+'. Колонки файла: '+H.filter(Boolean).join(' | '));
  /* ВТОРАЯ ЦЕНА — «Оплачено покупателем». Копим СПРАВОЧНО, для сверки с будущим финотчётом
     Ozon. ВЫРУЧКОЙ ЕЁ СЧИТАТЬ НЕЛЬЗЯ (проверено 08.09.2026):
       · это сумма ОТПРАВЛЕНИЯ — в смешанном отправлении стоит на каждой строке целиком
         (07.09 арт. 487176: предельная 6 332 ₽, «оплачено» 26 813 ₽);
       · не включает оплату баллами Ozon (24.08 арт. 487192: толокар 1 857 ₽ при 52,64 ₽);
       · разрыв с потолком НЕ новый — 68,7–72,6% и до 31.08, и после, то есть к смене
         методики 31.08 отношения не имеет.
     Что реально изменилось 31.08 — воронка Ozon перешла на «цену реализации» (70,7–75,2%
     от потолка при совпадающих штуках). Наш ряд заказов остаётся на потолке до финотчёта. */
  const iPaid=H.indexOf('Оплачено покупателем');
  const fresh=tariffNames.includes(priceCol);
  if(fresh){
    if([iPaid,iQty,iArt,iSku,iOtpr,iAcc].includes(-1))throw Error('Неполная схема заказов Ozon');
    for(const r of rows.slice(1)){
      const shipment=String(r[iOtpr]).trim();
      if(!skuByShipment.has(shipment))skuByShipment.set(shipment,new Set());
      skuByShipment.get(shipment).add(String(r[iSku]).trim());
    }
  }
  function amount(r,idx,line){
    const raw=String(r[idx]??'').trim().replace(/\s/g,'').replace(',','.');
    if(!/^\d+(?:\.\d{1,2})?$/.test(raw)||!Number.isFinite(Number(raw))||Number(raw)<=0)
      throw Error('Строка '+line+', артикул '+r[iArt]+': неверное значение «'+H[idx]+'» = «'+r[idx]+'»');
    return Number(raw);
  }
  // берём УНИКАЛЬНЫЕ строки дат по всему файлу — так формат определяется надёжно
  const dset=new Set();for(let i=1;i<rows.length;i++){const s=(''+(rows[i][iAcc]||'')).trim().split(' ')[0];if(s)dset.add(s);}
  const fmt=detectFmt([...dset]);
  for(let i=1;i<rows.length;i++){const r=rows[i];const a=(''+(r[iArt]||'')).trim();if(!OUR.take(a))continue;
    const shipment=String(r[iOtpr]).trim();
    const rub=amount(r,iPrice,i+1);
    if(fresh){
      for(const field of PRICE_COLS){const j=H.indexOf(field);if(j>=0 && j!==iPrice && amount(r,j,i+1)!==rub)throw Error('Строка '+(i+1)+': расходятся цены продавца');}
      if(!shipment||!String(r[iSku]).trim()||Number(r[iQty])!==1||skuByShipment.get(shipment).size!==1)
        throw Error('Строка '+(i+1)+', артикул '+a+': требуется детализация по SKU и единице');
      if(H.includes('Код валюты покупателя') && r[H.indexOf('Код валюты покупателя')]!=='RUB')throw Error('Строка '+(i+1)+': другая валюта покупателя');
    }
    const key=shipment+'|'+String(r[iSku]||'').trim();
    const o=parts(r[iAcc],fmt);
    if(!o && fresh)throw Error('Строка '+(i+1)+', отправление '+shipment+': неизвестная дата заказа');
    if(!o)continue;
    const d=iso(o);newDates.add(d);
    if(d>=SALE_MODEL_FROM && !fresh)throw Error('Ozon '+d+' / '+a+': для расчёта нужны тарифная сумма и цена реализации из свежей выгрузки.');
    const q=num(r[iQty])||1, st=(''+(r[iStatus]||'')).trim();
    const paid=fresh?amount(r,iPaid,i+1):iPaid>=0?num(r[iPaid]):0;
    const prior=rowsByKey.get(key);
    if(prior){
      if(fresh && (d!==prior.d || a!==prior.a || rub!==prior.rub || paid!==prior.paid || q!==prior.q))
        throw Error('Разные суммы или товар у отправления '+key);
      continue;
    }
    rowsByKey.set(key,{d,a,q,st,rub,paid,fresh}); ours++;
  }
  process.stderr.write('.'+f.split('/').pop().slice(0,8)+'('+fmt+')');
}
// Мерж в существующий снимок — АДДИТИВНЫЙ, с дедупом по «номер отправления + SKU».
// Раньше дни из новых файлов ЗАМЕЩАЛИ те же дни снимка. Это ломалось, когда продавец
// дробит большую выгрузку на части: стыковой день попадал в оба файла лишь частично,
// и вторая загрузка затирала первую половину дня (реальный случай: 15.06 — 144 → 53 шт).
// Поэтому ключи отправлений хранятся В САМОМ своде (M.keys) и повтор просто пропускается:
// один и тот же файл можно грузить сколько угодно раз, части склеиваются без потерь.
// Флаг --reset очищает накопитель (нужен, если WB/Озон прислали исправленную историю).
const outPath=path.join(OUT,'ozon-orders.json');
const ex=!RESET && fs.existsSync(outPath)?JSON.parse(fs.readFileSync(outPath,'utf8')):{};
const M={
  byDateArt:Object.assign({},ex.byDateArt||{}), byDateArtNet:Object.assign({},ex.byDateArtNet||{}),
  byDateArtRub:Object.assign({},ex.byDateArtRub||{}), byDateArtPaid:Object.assign({},ex.byDateArtPaid||{}), byDateArtBuyRub:Object.assign({},ex.byDateArtBuyRub||{}),
  byDate:Object.assign({},ex.byDate||{}), byDateNet:Object.assign({},ex.byDateNet||{}),
  statuses:Object.assign({},ex.statuses||{}),
  salePrices:ex.salePrices||{},
};
const known=new Set(ex.keys||[]);
// Обновлённую форму выгружают и за прошлые дни. Копейки принадлежат
// данным этой формы, независимо от даты принятия заказа.
const exactDates=new Set(ex.exactOrderMoneyDates||[]);
let skipped=0;
for(const [key,rec] of rowsByKey){
  if(rec.d>=SALE_MODEL_FROM){
    if(skuByShipment.get(key.split('|')[0])?.size!==1)
      throw Error('Несколько SKU в отправлении '+key+' — нужна детализация сумм');
    const day=M.salePrices[rec.d]??={};
    const prices=day[rec.a]??={};
    const line=[Math.round(rec.rub*100),Math.round(rec.paid*100)];
    if(prices[key] && (prices[key][0]!==line[0] || prices[key][1]!==line[1]))
      throw Error('Изменилась ранее загруженная цена заказа '+rec.d+' / '+key);
    prices[key]??=line;
  }
  if(known.has(key)){ skipped++; continue; }
  known.add(key);
  const {d,a,q,st,rub,paid}=rec;
  if(rec.fresh) exactDates.add(d);
  M.byDate[d]=(M.byDate[d]||0)+q; M.byDateArt[d+'_'+a]=(M.byDateArt[d+'_'+a]||0)+q;
  M.byDateArtRub[d+'_'+a]=(M.byDateArtRub[d+'_'+a]||0)+rub;
  M.byDateArtPaid[d+'_'+a]=(M.byDateArtPaid[d+'_'+a]||0)+(paid||0);
  if(st==='Доставлен') M.byDateArtBuyRub[d+'_'+a]=(M.byDateArtBuyRub[d+'_'+a]||0)+rub;
  if(st!=='Отменён'){ M.byDateNet[d]=(M.byDateNet[d]||0)+q; M.byDateArtNet[d+'_'+a]=(M.byDateArtNet[d+'_'+a]||0)+q; }
  M.statuses[st]=(M.statuses[st]||0)+q;
}
M.keys=[...known];
if(exactDates.size) M.exactOrderMoneyDates=[...exactDates].sort();
// perArt/perArtNet пересобираем из по-дневных карт (кросс-датные — иначе накопится задвоение)
M.perArt={}; for(const [k,v] of Object.entries(M.byDateArt)){ const a=k.slice(11); M.perArt[a]=(M.perArt[a]||0)+v; }
M.perArtNet={}; for(const [k,v] of Object.entries(M.byDateArtNet)){ const a=k.slice(11); M.perArtNet[a]=(M.perArtNet[a]||0)+v; }
M.builtAt=new Date().toISOString();
fs.writeFileSync(outPath,JSON.stringify(M));
const totG=Object.values(M.byDate).reduce((a,b)=>a+b,0), totN=Object.values(M.byDateNet).reduce((a,b)=>a+b,0);
const allDates=[...new Set(Object.keys(M.byDateArt).map(k=>k.slice(0,10)))].sort();
{ const rep=OUR.report('заказы Ozon'); if(rep) console.log('\n'+rep); }
console.log('\nozon-orders.json'+(RESET?' (ПЕРЕСОБРАН с нуля)':' (мерж)')+': наших строк из файлов',ours,
  '· уже были в своде (пропущено):',skipped,'· добавлено:',(ours-skipped));
console.log('  дни в файлах:',[...newDates].sort()[0],'…',[...newDates].sort().slice(-1)[0]);
console.log('  итог снимка: дней',allDates.length,'['+allDates[0]+' … '+allDates[allDates.length-1]+'] · заказано',totG,'· net',totN,'· выкуп%',(totN/totG*100).toFixed(1),'· артикулов',Object.keys(M.perArt).length);
