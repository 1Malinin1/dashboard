// Запекает воронку продаж Озона в REAL_DATA.ozon.funnel (внутри decrypted/wb-data.js).
// Источник — отчёт Озона «Аналитика → По товарам, подённо» (лист «По товарам»):
// многоуровневая шапка (секция «Воронка продаж»), данные с ~13-й строки, по строке на товар×день.
// Колонки ищем ПО ИМЕНИ (в под-строке шапки) — у Озона индексы «плывут».
// Ступени → как у ВБ-воронки: Показы всего · Посещения карточки · В корзину всего ·
// Заказано товаров · Доставлено товаров (=аналог «Выкупили» у ВБ, «дозревает»).
// Артикул продавца = связка с ВБ (= supplierCode = ozon.catalog.sku). Берём только НАШИ товары.
// Мерж по ключу «дата+артикул» — отчёт можно дробить по строкам и грузить частями, не боясь
// ни потерь, ни задвоения. Дальше: node scripts/encrypt.cjs <код>.
//
// Использование: node scripts/ozon-funnel-build.cjs <отчёт.xlsx> [ещё.xlsx ...]
'use strict';
const fs=require('fs'),vm=require('vm'),path=require('path');
const XLSX=require('./node_modules/xlsx');
const OUT=path.join(__dirname,'..','decrypted');
const files=process.argv.slice(2);
if(!files.length){console.error('usage: node scripts/ozon-funnel-build.cjs <отчёт.xlsx> ...');process.exit(1);}
// Озон-формат чисел: запятая = разделитель тысяч, точка = десятичная, суффиксы ₽/%.
function num(v){const n=parseFloat((''+v).replace(/[\s ,₽%]/g,''));return isNaN(n)?0:n;}

// каталог: наши артикулы (supplierCode ВБ) + имена/категории из ozon-каталога (или ВБ)
const cd={};vm.createContext(cd);
vm.runInContext(fs.readFileSync(path.join(OUT,'wb-data.js'),'utf8')+'\nglobalThis.__RD=REAL_DATA;',cd);
const RD=cd.__RD;
const OUR=require('./lib/our-codes.cjs')(RD), supSet=OUR.all;   // единый признак «наш» (16.11.2026)
const wbBySup={}; RD.catalog.forEach(c=>{const s=(''+(c.supplierCode||'')).trim();if(s)wbBySup[s]=c;});
const ozCat=(RD.ozon&&RD.ozon.catalog)||[];
const ozBySku={}; ozCat.forEach(c=>ozBySku[(''+c.sku).trim()]=c);
if(!RD.ozon){console.error('В снимке нет RD.ozon — сначала соберите каталог Озона (ozon-build.cjs).');process.exit(1);}

function idxOf(row,pred){ for(let i=0;i<row.length;i++){ if(pred((''+(row[i]||'')).replace(/\s+/g,' ').trim())) return i; } return -1; }

function readReport(f){
  const wb=XLSX.read(fs.readFileSync(f),{type:'buffer',cellStyles:false,cellFormula:false});
  const sh=wb.Sheets['По товарам']||wb.Sheets[wb.SheetNames[0]];
  const rows=XLSX.utils.sheet_to_json(sh,{header:1,raw:false,defval:''});
  // строка-шапка: где встречается «Товары» (первый столбец) и «Артикул»/«День»
  let hr=-1; for(let i=0;i<20;i++){ if((''+(rows[i]&&rows[i][0])).trim()==='Товары'){hr=i;break;} }
  if(hr<0) throw new Error('не нашёл шапку («Товары») в '+f);
  const top=rows[hr], sub=rows[hr+1]||[];
  const cArt=idxOf(top,v=>v==='Артикул'), cDay=idxOf(top,v=>v==='День'), cOzSku=idxOf(top,v=>v==='SKU');
  // метрики воронки — по под-строке шапки
  /* ИМЕНА КОЛОНОК ВОРОНКИ ПЛАВАЮТ — ДЕРЖИМ СПИСОК, А НЕ ОДНО ИМЯ (07.10.2026).
     Было «Показы всего» / «Добавления в корзину всего», стало «Показы в поиске и каталоге» /
     «Добавления из карточки в корзину». Скрипт падал на поиске колонок, то есть воронка Озона
     просто переставала заливаться. Новое имя ДОБАВЛЯЙ, старое не удаляй: продавец присылает
     и старые выгрузки. */
  const anyOf=(...patterns)=>{
    for(const pattern of patterns){
      const col=idxOf(sub,v=>pattern.test(v));
      if(col>=0) return col;
    }
    return -1;
  };
  const cImp=anyOf(/^Показы всего/,/^Показы в поиске/);
  const cCard=anyOf(/^Посещения карточки/);
  const cCart=anyOf(/^Добавления в корзину всего/,/^Добавления из карточки в корзину/);
  const cOrd=anyOf(/^Заказано товаров/);
  const cDeliv=anyOf(/^Доставлено товаров/);
  const cCancel=anyOf(/^Отменено товаров/);
  // «Заказано на сумму» с 25.09.2026 приходит ДВУМЯ колонками: «(по цене реализации)» —
  // новая база Ozon (~73% от потолка, см. перелом 31.08) и «(по предельной цене)» — цена
  // продавца. Весь наш снимок (orderSeries.money, финансы Озона) считается по ПРЕДЕЛЬНОЙ,
  // поэтому берём её, иначе ломается инвариант «Σ ordersSum воронки = orderSeries.money»
  // и вкладка «Товар» расходится с «Главной» на ~27%. В старых файлах колонка одна —
  // тогда фолбэк на первое совпадение (там это и есть цена реализации, как было).
  let cSum=idxOf(sub,v=>/^Заказано на сумму/.test(v)&&/предельной/i.test(v));
  const cSumReal=idxOf(sub,v=>/^Заказано на сумму/.test(v)&&/реализаци/i.test(v));
  const sumBase=cSum>=0?'предельная цена':'цена реализации';
  if(cSum<0) cSum=idxOf(sub,v=>v.startsWith('Заказано на сумму'));
  /* «ДОСТАВЛЕНО» И «ОТМЕНЕНО» В ВЫГРУЗКЕ МОГУТ ОТСУТСТВОВАТЬ — ЭТО НЕ ПОВОД ПАДАТЬ (07.10.2026).
     В аналитике Ozon набор показателей выбирает человек, и в присланном файле секция «Воронка
     продаж» пришла из четырёх колонок: показы, карточка, корзина, заказы. Показы и заказы —
     полезные данные, терять их из-за отсутствия доставки неправильно. Но и писать НОЛЬ в уже
     заполненные поля нельзя: мерж идёт по ключу «дата+артикул», и повторная заливка того же
     дня урезанным файлом молча обнулила бы дозревшую доставку. Поэтому такие строки помечаются
     `noDeliv`, и при мерже прежние `buyoutQty`/`buyoutSum`/`cancelQty` СОХРАНЯЮТСЯ. */
  const noDeliv=cDeliv<0;
  /* ОТЧЁТ ЗА ОДИН ДЕНЬ БЕЗ КОЛОНКИ «ДЕНЬ» (13.11.2026: «analytics_report_…» вместо «…_daily_…» — тот же лист «По товарам»,
     но строка на товар за период). Если в шапке «Период: ДД.ММ.ГГГГ – ДД.ММ.ГГГГ» и даты совпадают — это подённый отчёт за
     один день, дату берём из шапки. Период длиннее дня — не воронка по дням, такой файл не берём. */
  let fixedDay=null;
  if(cDay<0){ const per=rows.slice(0,hr).map(r=>(''+(r[0]||''))).join(' ').match(/Период:\s*(\d{2})\.(\d{2})\.(\d{4})\s*[–-]\s*(\d{2})\.(\d{2})\.(\d{4})/);
    if(per && per[1]===per[4] && per[2]===per[5] && per[3]===per[6]) fixedDay=per[3]+'-'+per[2]+'-'+per[1];
    else throw new Error('в '+f+' нет колонки «День», а период в шапке не один день — нужен отчёт «По товарам, подённо»'); }
  if([cArt,cImp,cCard,cCart,cOrd].some(x=>x<0))
    throw new Error('не нашёл ключевые колонки воронки в '+f+' (арт='+cArt+' день='+cDay+' показы='+cImp+' карточка='+cCard+' корзина='+cCart+' заказы='+cOrd+')');
  const recs=[]; let matched=0, skipped=0; const ozSkuByArt={};   // артикул продавца → числовой SKU Озона (для ссылки)
  const tot={imp:0,card:0,cart:0,ord:0,deliv:0,sum:0,sumReal:0,base:sumBase,noDeliv,bothCols:cSumReal>=0&&sumBase==='предельная цена'};
  for(let i=hr+1;i<rows.length;i++){
    const r=rows[i]; const art=(''+(r[cArt]||'')).trim(); const day=fixedDay? (art? fixedDay : '') : (''+(r[cDay]||'')).trim();
    if(!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;          // не строка данных (напр. «Итого и среднее»)
    // наш товар: карточка ВБ, каталог Ozon или 6-значный код 1С (новинки без карточки ВБ терялись молча — 02.11.2026)
    if(!OUR.take(art) && !ozBySku[art]){ skipped++; continue; }   // каталог Ozon теперь сам берёт новинки с остатком (ozon-build)
    if(cOzSku>=0 && !ozSkuByArt[art]){ const s=(''+(r[cOzSku]||'')).trim(); if(s) ozSkuByArt[art]=s; }
    const oz=ozBySku[art], wb=wbBySup[art];
    const name=(oz&&oz.name)||(wb&&wb.name)||(''+(r[0]||'')).trim()||art;
    const category=(wb&&wb.category)||(oz&&oz.category)||'Без категории';
    const imp=num(r[cImp]),card=num(r[cCard]),cart=num(r[cCart]),ord=num(r[cOrd]),deliv=noDeliv?0:num(r[cDeliv]),
      cancel=cCancel>=0?num(r[cCancel]):0, sum=cSum>=0?num(r[cSum]):0;
    // отчёт Озона не отдаёт «Доставлено на сумму» — ОЦЕНКА: доставлено × средний чек заказа (sum/ord)
    const avg = ord>0 ? sum/ord : 0;
    const buyoutSum = Math.round(deliv*avg);
    const sourceSku=cOzSku<0?'':String(r[cOzSku]||'').trim();
    recs.push({id:day+'_'+art,date:day,sku:art,name,category,sourceSku,
      impressions:imp,cardViews:card,addCart:cart,addFav:0,
      ordersQty:ord,buyoutQty:deliv,cancelQty:cancel,
      ordersSum:Math.round(sum),buyoutSum,cancelSum:0,wbStock:0,ownStock:0,noDeliv});
    matched++;
    tot.imp+=imp;tot.card+=card;tot.cart+=cart;tot.ord+=ord;tot.deliv+=deliv;tot.sum+=sum;
    if(cSumReal>=0) tot.sumReal+=num(r[cSumReal]);
  }
  return {recs,matched,skipped,tot,ozSkuByArt};
}

const byDate={}; const ozSkuByArt={};
for(const f of files){
  const {recs,matched,skipped,tot,ozSkuByArt:m}=readReport(f);
  recs.forEach(r=>{ (byDate[r.date]||(byDate[r.date]=[])).push(r); });
  Object.assign(ozSkuByArt,m);
  console.log('  '+path.basename(f)+': строк наших '+matched+' (пропущено чужих '+skipped+') · показы '+tot.imp.toLocaleString('ru-RU')
    +' · заказы '+tot.ord+' · доставлено '+(tot.noDeliv?'нет колонки в файле':tot.deliv)+' · заказано '+Math.round(tot.sum).toLocaleString('ru-RU')+' ₽'
    +'  [база суммы: '+tot.base+']');
  { const rep=OUR.report(''); if(rep) console.log('    '+rep); OUR.skipped.clear(); }
  if(tot.bothCols) console.log('    в файле ЕСТЬ обе колонки: по предельной '+Math.round(tot.sum).toLocaleString('ru-RU')
    +' ₽ · по цене реализации '+Math.round(tot.sumReal).toLocaleString('ru-RU')+' ₽ ('
    +(tot.sum?Math.round(tot.sumReal/tot.sum*100):0)+'% от предельной) — в снимок идёт ПРЕДЕЛЬНАЯ, как orderSeries.money');
}
// вписать числовой SKU Озона в каталог (для прямой ссылки на ozon.ru/product/{ozonSku})
let ozLinked=0; ozCat.forEach(c=>{ const s=ozSkuByArt[String(c.sku)]; if(s){ c.ozonSku=s; ozLinked++; } });
console.log('  SKU Озона проставлен у '+ozLinked+' товаров каталога (для ссылок)');

// Мерж по ключу «дата + артикул», а НЕ по дню целиком. Продавец дробит один большой отчёт
// на части ПО СТРОКАМ (шапка та же, дни те же, товары разные), поэтому замена дня целиком
// затирала бы товары из уже загруженной части. При таком ключе:
//   · одна и та же строка, залитая дважды, просто перезаписывает сама себя (задвоения нет);
//   · части одного дня складываются;
//   · исправленная выгрузка корректно перекрывает старые цифры.
const old=(RD.ozon.funnel||[]);
const map={}; old.forEach(r=>{ map[r.date+'_'+r.sku]=r; });
let replaced=0, fresh=0;
let keptDeliv=0;
Object.values(byDate).forEach(list=>list.forEach(r=>{ const k=r.date+'_'+r.sku;
  const prev=map[k];
  const sourceSku=r.sourceSku;
  delete r.sourceSku;
  if(prev) replaced++; else fresh++;
  // В одной карточке продавца бывают разные SKU Ozon, в том числе уценённые.
  // Заменяем только вклад конкретного SKU и сохраняем прежние части при повторной загрузке.
  if(sourceSku){
    const fields=['impressions','cardViews','addCart','ordersQty','buyoutQty','cancelQty','ordersSum','buyoutSum'];
    const parts=Object.assign({},prev&&prev.skuParts);
    if(prev&&prev.sourceSku&&!prev.skuParts) parts[prev.sourceSku]=fields.map(field=>prev[field]);
    const values=fields.map(field=>r[field]);
    if(r.noDeliv && parts[sourceSku]){
      for(const field of ['buyoutQty','buyoutSum','cancelQty']){
        const index=fields.indexOf(field);
        values[index]=parts[sourceSku][index];
      }
    }
    parts[sourceSku]=values;
    if(Object.keys(parts).length===1) r.sourceSku=sourceSku;
    else {
      r.skuParts=parts;
      fields.forEach((field,index)=>{r[field]=Object.values(parts).reduce((sum,part)=>sum+part[index],0);});
    }
  }
  // в файле нет «Доставлено» — не затираем уже дозревшую доставку прежней заливки
  if(r.noDeliv && prev && ((prev.buyoutQty||0)||(prev.cancelQty||0))){
    r.buyoutQty=prev.buyoutQty||0; r.buyoutSum=prev.buyoutSum||0; r.cancelQty=prev.cancelQty||0; keptDeliv++; }
  delete r.noDeliv;
  map[k]=r; }));
const merged=Object.values(map).sort((a,b)=>a.date<b.date?-1:(a.date>b.date?1:(a.sku<b.sku?-1:1)));
RD.ozon.funnel=merged;
console.log('  строк товар×день: новых '+fresh+' · перезаписано (уже были) '+replaced
  +(keptDeliv? ' · у '+keptDeliv+' сохранена прежняя доставка (в файле колонки нет)':''));

fs.writeFileSync(path.join(OUT,'wb-data.js'),
  '// Автосгенерировано из выгрузки продавца. Обновляется целиком при новой загрузке.\n'
  +'const REAL_DATA = '+JSON.stringify(RD)+';\n');

const allDates=[...new Set(merged.map(r=>r.date))].sort();
const skus=new Set(merged.map(r=>r.sku)).size;
console.log('\nВоронка Озона в снимке: '+merged.length+' строк · дней '+allDates.length
  +' ('+allDates[0]+' … '+allDates[allDates.length-1]+') · товаров '+skus);
console.log('Дальше: node scripts/encrypt.cjs <код> → git add wb-secure.js');
