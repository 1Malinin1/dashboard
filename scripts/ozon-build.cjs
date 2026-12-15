// Собирает блок REAL_DATA.ozon (каталог Озона + заказы по дням + остатки) и вписывает
// его в decrypted/wb-data.js. Источники:
//   - каталог: лист «Июль» рабочего файла Озона (Артикул + Наименование + Вид товара);
//   - заказы: decrypted/ozon-orders.json (свод byDateArt из отчётов «Заказы»);
//   - остатки: отчёт Озона «Остатки на складах», лист «Товары» (опционально, 2-й арг).
// Артикул Озона = арт. поставщика = WB supplierCode → связка с ВБ (поле wbSku).
//
// Использование: node scripts/ozon-build.cjs <файл_с_листом_Июль.xlsx> [остатки.xlsx] [дата_остатков=сегодня]
'use strict';
const fs=require('fs'),vm=require('vm'),path=require('path');
const XLSX=require('./node_modules/xlsx');
const ROOT=path.join(__dirname,'..'), OUT=path.join(ROOT,'decrypted');
// Первый арг — файл с листом «Июль» (пересобрать каталог) ИЛИ «--reuse» (взять существующий
// каталог Озона из снимка: сохранить name/category/wbSku/ozonSku, обновить только заказы+остатки).
let _args=process.argv.slice(2), reuse=false;
if(_args[0]==='--reuse'){ reuse=true; _args=_args.slice(1); }
const catalogFile = reuse? null : _args[0];
const stockFile = reuse? _args[0] : _args[1];
const stockDate = (reuse? _args[1] : _args[2]) || new Date().toISOString().slice(0,10);
if(!reuse && !catalogFile){console.error('usage: node scripts/ozon-build.cjs (<файл_Июль.xlsx> | --reuse) [остатки.xlsx] [дата]');process.exit(1);}
function num(v){const n=parseFloat((''+v).replace(/[\s ]/g,'').replace(',','.'));return isNaN(n)?0:n;}

// 1) WB каталог → карта supplierCode → sku
const ctx={};vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(OUT,'wb-data.js'),'utf8')+'\nglobalThis.__RD=REAL_DATA;',ctx);
const RD=ctx.__RD;
// товары продавца из выгрузки XWAY Ozon (02.11.2026) — признак «наш» для новинок без карточки ВБ
const XW_CODES=new Set((RD.ozon&&RD.ozon.meta&&RD.ozon.meta.adSpend&&RD.ozon.meta.adSpend.codes)||[]);
// единый признак «наш» (lib/our-codes.cjs, 16.11.2026): XWAY Ozon + реестр новых кодов + каталоги + ряд заказов
const OUR=require('./lib/our-codes.cjs')(RD);
const supToWb={}, wbCatBySku={};RD.catalog.forEach(c=>{const s=(''+(c.supplierCode||'')).trim();if(s)supToWb[s]=c.sku; wbCatBySku[c.sku]=c.category;});

// 2) Озон-каталог: из листа «Июль» (обычный режим) ИЛИ из существующего снимка (--reuse)
const ozCat=[]; const byA={}; const seen=new Set();
function ensure(art){ if(seen.has(art)) return byA[art]; seen.add(art);
  const c={sku:art, name:art, category:'Без категории', wbSku:supToWb[art]||null,
           ozStock:0, ozTransit:0, ozReq:0, ozWay:0};
  byA[art]=c; ozCat.push(c); return c; }
if(reuse){
  // Сохраняем существующий каталог целиком (name/category/wbSku/ozonSku и пр.).
  // Остатки обнуляем ТОЛЬКО если передан отчёт остатков — он полный снимок, и товар,
  // которого в нём нет, обязан стать нулём. Без отчёта остатки остаются как были:
  // раньше обнуление стояло безусловно, и заливка одних ЗАКАЗОВ молча стирала
  // остатки и «в пути» на Озоне (27 337 и 3 160 шт превратились бы в нули).
  const prev=(RD.ozon&&RD.ozon.catalog)||[];
  if(!prev.length){ console.error('--reuse: в снимке нет каталога Озона. Соберите его один раз из файла «Июль».'); process.exit(1); }
  prev.forEach(c=>{ const cc=Object.assign({},c);
    if(stockFile){ cc.ozStock=0; cc.ozTransit=0; cc.ozReq=0; cc.ozWay=0; }
    byA[cc.sku]=cc; ozCat.push(cc); seen.add(cc.sku); });
} else {
  const wb=XLSX.read(fs.readFileSync(catalogFile),{type:'buffer',cellStyles:false,cellFormula:false});
  const rows=XLSX.utils.sheet_to_json(wb.Sheets['Июль'],{header:1,raw:false,defval:''});
  for(let i=1;i<rows.length;i++){
    const art=(''+(rows[i][0]||'')).trim(); if(!art||art==='Всего') continue;
    const c=ensure(art); c.name=(''+(rows[i][1]||art)).trim(); c.category=(''+(rows[i][2]||'')).trim()||'Без категории';
  }
}

// 3) Заказы по дням из свода.
// Накопитель decrypted/ozon-orders.json — эфемерный (gitignored) и не переживает
// пересоздание контейнера. Сами заказы при этом лежат в снимке, поэтому в режиме
// --reuse без накопителя мы НЕ пересобираем заказы, а сохраняем как есть и обновляем
// только остатки. Раньше скрипт просто падал с ENOENT.
const ordFile=path.join(OUT,'ozon-orders.json');
const keepOrders = reuse && !fs.existsSync(ordFile);
if(keepOrders) console.log('  накопителя заказов нет — заказы берём из снимка как есть (обновляем только остатки)');
const ord = keepOrders
  ? {byDateArt:{},byDateArtRub:{},byDateArtPaid:{},byDateArtBuyRub:{},perArt:{},perArtNet:{},byDateArtNet:{}}
  : JSON.parse(fs.readFileSync(ordFile,'utf8'));
const dates=[...new Set(Object.keys(ord.byDateArt).map(k=>k.split('_')[0]))].sort();
const dIdx={};dates.forEach((d,i)=>dIdx[d]=i);
Object.keys(ord.byDateArt).map(k=>k.slice(11)).forEach(a=>ensure(a)); // артикулы с заказами
const byArt={}; ozCat.forEach(c=>{ byArt[c.sku]=new Array(dates.length).fill(0); });
Object.entries(ord.byDateArt).forEach(([k,q])=>{ const d=k.slice(0,10),a=k.slice(11); byArt[a][dIdx[d]]=q; });
// ₽ по дням: money = {дата:{арт:[заказано₽,выкуплено₽]}} (выкуплено = статус «Доставлен»)
const ozMoney={};
const {SALE_MODEL_FROM}=require('../calc/ozon-fin.js');
const orderAmount=(day,v)=>day>=SALE_MODEL_FROM?Math.round(v*100)/100:Math.round(v);
Object.entries(ord.byDateArtRub||{}).forEach(([k,v])=>{ const d=k.slice(0,10),a=k.slice(11); (ozMoney[d]||(ozMoney[d]={}))[a]=[orderAmount(d,v),0]; });
/* ТРЕТЬЕ ЧИСЛО В КАРТЕ — «ОПЛАЧЕНО ПОКУПАТЕЛЕМ». С 31.08.2026 Ozon перестроил ценовую логику:
   «Предельная цена» (ex «Ваша цена») — это ПОТОЛОК, а не цена продажи. Замер 08.09: оплачено
   покупателем = 72,6% от потолка, и это совпало с «Заказано на сумму» из воронки (73%) —
   два независимых источника. До 30.08 обе базы совпадали (96–104%), перелом ровно 31.08.
   ЧТО ИЗ ЭТОГО ПОЛУЧАЕТ ПРОДАВЕЦ — не подтверждено: нужен финотчёт Ozon («Начисления»).
   Поэтому копим ОБА числа: money[d][a] = [предельная, выкуплено, оплачено покупателем].
   Прибыль пока считается по первому — переключение будет правкой одной строки в ozFinRows. */
Object.entries(ord.byDateArtPaid||{}).forEach(([k,v])=>{ const d=k.slice(0,10),a=k.slice(11);
  const e=(ozMoney[d]||(ozMoney[d]={}))[a]||(ozMoney[d][a]=[0,0]); e[2]=orderAmount(d,v); });
Object.entries(ord.byDateArtBuyRub||{}).forEach(([k,v])=>{ const d=k.slice(0,10),a=k.slice(11); const m=(ozMoney[d]||(ozMoney[d]={})); if(!m[a])m[a]=[0,0]; m[a][1]=Math.round(v); });

// 4) Остатки (лист «Товары»): 0 Артикул · 9 Доступно к продаже
//    6 Дней до конца остатка (озоновский) · 7 Среднесут. продажи 28д
// «В пути на склад Ozon» — родительская шапка над ДВУМЯ подколонками:
//   [18] «В заявках на поставку»  — заявка создана, товар назначен на отгрузку;
//   [19] «В поставках в пути»     — партия физически едет на склад Озона.
// Это две непересекающиеся стадии одного пути, поэтому `ozTransit` = их СУММА
// (решение продавца: заявка = «товар уже направлен на Озон»).
// СТАДИИ ХРАНЯТСЯ И ПОРОЗНЬ — `ozReq` (заявки) и `ozWay` (физически в пути), 13.10.2026.
// Зачем: виртуальные склады «Ozon СФО/ЦФО» в ведомости 1С описывают ТУ ЖЕ партию, что
// заявка Озона, только раньше по времени, и складывать их нельзя (см. `ozTransitEff`
// в index.html). А вот «в поставках в пути» — товар, который физически уехал со склада,
// он с виртуальным складом не пересекается. Без разделения отличить одно от другого нечем.
// НЕ путать с `ozIncoming` —
// это наши данные из файла «на оптовых» (то, что ещё только собираемся отправить).
let stockRows=0, stockSum=0, sumZayav=0, sumPath=0;
if(stockFile){
  /* ЧИТАТЬ ТОЛЬКО НУЖНЫЙ ЛИСТ (05.11.2026): в отчёте остатков Ozon 5 листов, «Товар-склад» — 312 тыс. строк (весь общий кабинет);
     полный разбор книги висел 12+ минут на 2,4 ГБ памяти. Один лист — 3–4 с. */
  const swb=XLSX.read(fs.readFileSync(stockFile),{type:'buffer',cellStyles:false,cellFormula:false,sheets:['Товары']});
  const sr=XLSX.utils.sheet_to_json(swb.Sheets['Товары'],{header:1,raw:false,defval:''});
  // ищем колонки по имени в двухэтажной шапке (индексы «плывут» между версиями отчёта)
  const h0=(sr[0]||[]).map(x=>(''+x).replace(/\s+/g,' ').trim()), h1=(sr[1]||[]).map(x=>(''+x).replace(/\s+/g,' ').trim());
  const findCol=(re,def)=>{ for(let i=0;i<Math.max(h0.length,h1.length);i++){ if(re.test(h1[i]||'')||re.test(h0[i]||'')) return i; } return def; };
  const cAvail=findCol(/^Доступно к.продаже/i,9), cZayav=findCol(/^В.заявках на.поставку/i,18), cPath=findCol(/^В.поставках в.пути/i,19);
  for(let i=4;i<sr.length;i++){ const r=sr[i]; const art=(''+(r[0]||'')).trim(); if(!art) continue;
    // берём наши: уже в каталоге Озона, есть как арт. поставщика ВБ ИЛИ это 6-значный код 1С.
    /* НОВИНКИ ТЕРЯЛИСЬ МОЛЧА (поймано 02.11.2026): отчёт остатков — из СВОЕГО кабинета, но строка без
       карточки ВБ отбрасывалась, и трансформеры 519574 (960 шт) / 519575 (455 шт) неделю лежали на Ozon,
       а в дашборде их не было вовсе — ни в подсорте, ни в рекламе. Заказы при этом ensure() брал без фильтра.
       Теперь 6-значный код берётся всегда (с пометкой), всё прочее отсеянное печатается списком. */
    if(!byA[art] && !supToWb[art]){
      // кабинет общий (в отчёте ~14 тыс. строк чужого ассортимента), поэтому «наш» новый код = есть в выгрузке XWAY
      // продавца (adSpend.codes копит ozon-ads-spend.cjs: 163 его товара); без карточки ВБ, но с остатком
      if(!OUR.take(art)) continue;   // было: только XW_CODES — новинка из реестра new-codes без рекламы выпадала
      (global.__newStock=global.__newStock||[]).push(art);
    }
    const c=ensure(art); if(c.name===art){ const nm=(''+(r[1]||'')).trim(); if(nm) c.name=nm; }
    const zayav=num(r[cZayav]), path=num(r[cPath]);
    sumZayav+=zayav; sumPath+=path;
    // Один артикул может идти НЕСКОЛЬКИМИ строками — у Озона это разные карточки (SKU)
    // под одним арт. поставщика: «Маркируемый» и «Уценка, Маркируемый». Остатки по ним
    // СКЛАДЫВАЕМ (`+=`, не присваиваем): раньше пустая строка уценки шла последней и
    // затирала реальный остаток нулём (арт. 493370: 25 шт и 936 в заявках превращались в 0).
    const avail=num(r[cAvail]);
    c.ozStock+=avail; c.ozTransit+=zayav+path;
    c.ozReq=(c.ozReq||0)+zayav; c.ozWay=(c.ozWay||0)+path;
    const dl=num(r[6]); if(dl>0) c.ozDaysLeftReport=Math.round(dl);
    const av=num(r[7]); if(av>0) c.ozAvg28=av;
    stockRows++; stockSum+=avail;
    if(!byArt[art]) byArt[art]=new Array(dates.length).fill(0);
  }
}

/* КАТЕГОРИИ: ДВЕ ШТУКИ, И ЭТО НАМЕРЕННО (27.08.2026).
   Раньше Озон-категория ЗАМЕНЯЛАСЬ ВБ-категорией, чтобы фильтр работал одинаково на обеих
   площадках. Продавец попросил вернуть родные названия Озона: одинаковые подписи на двух
   площадках мешали работать. Но связка «Всего» держится именно на общей классификации,
   поэтому ВБ-категория никуда не девается — она живёт в `wbCategory`:
     · `category`   — как называется у Озона (задаёт `ozon-category.cjs` из отчёта аналитики);
     · `wbCategory` — категория из ВБ-каталога, КЛЮЧ СВЯЗКИ для режима «Всего».
   Озон-категории крупнее (269 «Каталка» против ВБ «Пушкары»/«Толокары» и т.п.), поэтому
   каноничной для «Всего» остаётся ВБ-категория — она детальнее и покрывает обе площадки.
   Если родной категории ещё нет (каталог собран до этой правки) — подставляем ВБ-категорию,
   чтобы фильтр не обнулился. Не заменяй `category` обратно. */
ozCat.forEach(c=>{
  if(c.wbSku && wbCatBySku[c.wbSku]) c.wbCategory = wbCatBySku[c.wbSku];
  if(!c.category || c.category==='Без категории') c.category = c.wbCategory || 'Без категории';
});

// Процент выкупа: окно 14 дней, заканчивающееся за 7 дней до последней даты.
// Последние 7 дней пропускаем — заказы ещё в пути, выкуп «не дозрел» (статус «Доставляется»).
// Если истории мало (< HOLD+1 дней) — берём весь период.
const HOLD=7, WIN=14;
const endIdx=dates.length-1-HOLD, startIdx=Math.max(0,endIdx-WIN+1);
const winDates = endIdx>=0 ? dates.slice(startIdx,endIdx+1) : dates.slice();
const winSet=new Set(winDates);
const wGross={},wNet={}; let wGrossAll=0,wNetAll=0;
Object.entries(ord.byDateArt||{}).forEach(([k,q])=>{ if(winSet.has(k.slice(0,10))){const a=k.slice(11);wGross[a]=(wGross[a]||0)+q;wGrossAll+=q;} });
Object.entries(ord.byDateArtNet||{}).forEach(([k,q])=>{ if(winSet.has(k.slice(0,10))){const a=k.slice(11);wNet[a]=(wNet[a]||0)+q;wNetAll+=q;} });
const buyoutAll = wGrossAll>0 ? wNetAll/wGrossAll : 1;
/* НАКОПИТЕЛЬ КОРОЧЕ ОКНА — % ВЫКУПА НЕ ПЕРЕСЧИТЫВАЕМ (16.11.2026). Новый контейнер → накопителя нет → в нём только
   свежая партия (13–15.11, три дня, выкуп не дозрел: одни отмены, 92% вместо 88–94% по товарам). Пересчёт затёр бы
   ozBuyout всех 213 товаров. Если в накопителе меньше HOLD+WIN дней, % выкупа, его окно и общий % берём из снимка. */
const shortAcc = reuse && !keepOrders && dates.length < HOLD+WIN;
if(shortAcc) console.log('  в накопителе заказов '+dates.length+' дн. (< '+(HOLD+WIN)+') — % выкупа по товарам оставляю из снимка');
// без накопителя оставляем ozBuyout из снимка (в --reuse каталог перенесён целиком)
if(!keepOrders && !shortAcc) ozCat.forEach(c=>{ const g=wGross[c.sku]||0, n=wNet[c.sku]||0;
  c.ozBuyout = g>=10 ? +(n/g).toFixed(4) : +buyoutAll.toFixed(4); });
const buyoutWindow = winDates.length ? winDates[0]+'…'+winDates[winDates.length-1] : null;

// ВАЖНО: воронку Озона (её печёт ozon-funnel-build.cjs) переносим как есть — раньше
// объект ozon пересобирался с нуля и каждый прогон молча стирал `funnel`, из-за чего
// вкладка «Товар» на Озоне оставалась пустой. Не убирай перенос.
const prevFunnel = (RD.ozon && RD.ozon.funnel) || [];
const prevSeries = (RD.ozon && RD.ozon.orderSeries) || null;
const prevMeta   = (RD.ozon && RD.ozon.meta) || {};
// без накопителя заказы и всё, что из них считается (% выкупа, окно, ordersMeta),
// берём из снимка — пересчитывать не из чего
/* ДОБОР ИСТОРИИ ИЗ СНИМКА. Накопитель `ozon-orders.json` эфемерный (gitignored) и не
   переживает пересоздание контейнера. Если после этого залить свежую партию отчётов,
   в накопителе будут ТОЛЬКО её дни — и пересборка ряда стёрла бы всю прежнюю историю
   заказов Озона (реальный риск 24.08: в накопителе 07–23.08, в снимке 03.05–06.08).
   Поэтому дни, которых в накопителе нет, переносим из снимка как есть. Дни, которые
   в накопителе ЕСТЬ, всегда берутся из него — он свежее и учитывает переотгрузки. */
let finalDates=dates, finalByArt=byArt, finalMoney=ozMoney, backfilled=[];
if(!keepOrders && prevSeries && (prevSeries.dates||[]).length){
  const accSet=new Set(dates);
  backfilled=prevSeries.dates.filter(d=>!accSet.has(d));
  if(backfilled.length){
    finalDates=[...new Set(prevSeries.dates.concat(dates))].sort();
    const fIdx={}; finalDates.forEach((d,i)=>fIdx[d]=i);
    const pIdx={}; prevSeries.dates.forEach((d,i)=>pIdx[d]=i);
    const prevByArt=prevSeries.byArt||{};
    finalByArt={};
    new Set([...Object.keys(byArt),...Object.keys(prevByArt)]).forEach(a=>{
      const row=new Array(finalDates.length).fill(0);
      const old=prevByArt[a]; if(old) backfilled.forEach(d=>{ row[fIdx[d]]=old[pIdx[d]]||0; });
      const cur=byArt[a];     if(cur) dates.forEach((d,i)=>{ row[fIdx[d]]=cur[i]||0; });
      finalByArt[a]=row;
    });
    // деньги — карта по дням: дни накопителя перекрывают, прочие остаются из снимка
    finalMoney=Object.assign({},prevSeries.money||{});
    Object.keys(ozMoney).forEach(d=>{ finalMoney[d]=ozMoney[d]; });
    // каждый товар каталога обязан иметь ряд ровно длиной с ось дат
    ozCat.forEach(c=>{ if(!finalByArt[c.sku]) finalByArt[c.sku]=new Array(finalDates.length).fill(0); });
    const bad=Object.entries(finalByArt).filter(([,r])=>r.length!==finalDates.length);
    if(bad.length){ console.error('ряды заказов разной длины ('+bad.length+') — снимок не записан'); process.exit(1); }
  }
}
const series = keepOrders && prevSeries ? prevSeries : {dates:finalDates,byArt:finalByArt,money:finalMoney};
if(!keepOrders && finalDates.some(d=>d>=SALE_MODEL_FROM)){
  series.salePrices={...prevSeries?.salePrices};
  for(const d of dates.filter(d=>d>=SALE_MODEL_FROM)){
    const incoming=ord.salePrices?.[d]||{}, previous=series.salePrices[d]||{};
    const pos=finalDates.indexOf(d);
    for(const a of new Set([...Object.keys(previous),...Object.keys(incoming),...Object.keys(finalMoney[d]||{})])){
      const prices=incoming[a]||{};
      for(const [key,line] of Object.entries(previous[a]||{})){
        if(!prices[key] || line[0]!==prices[key][0] || line[1]!==prices[key][1])
          throw Error('Ozon: повторная загрузка потеряла или изменила отправление '+d+' / '+key);
        prices[key]=line; // сохраняем известные выплаты партнёров из сверки
      }
      const lines=Object.values(prices), amounts=finalMoney[d]?.[a]||[];
      if(lines.length!==finalByArt[a]?.[pos] || lines.reduce((s,v)=>s+v[0],0)!==Math.round(amounts[0]*100)
          || lines.reduce((s,v)=>s+v[1],0)!==Math.round(amounts[2]*100))
        throw Error('Ozon: детализация не сходится с дневным рядом '+d+' / '+a);
    }
    series.salePrices[d]=incoming;
  }
}
/* ЭТОТ БЛОК ПЕРЕПИСЫВАЕТ RD.ozon ЦЕЛИКОМ — значит всё, что живёт рядом и собирается ДРУГИМИ
   скриптами, обязано переноситься здесь явно. Иначе обычная заливка заказов молча стирает
   чужую работу (та же ловушка, что с MODELED_FINANCE в wb-reports.js).
   Сейчас переносим:
     · `stockHistory` — история остатков по дням (scripts/ozon-stock-history.cjs). Восстановить
       её нельзя ничем: отчёт Озона это снимок на момент выгрузки, за прошлые дни его не достать.
     · `meta.adRate` — доля расхода на рекламу Озона (продавец 03.09.2026: «9%, это уже в выкупе,
       у меня подключена фиксированная плата за рекламу»). Задаётся человеком, из данных
       не выводится, поэтому потерять её = молча обнулить рекламу Озона.
     · `meta.terms` — тариф ИУ 2026 (scripts/ozon-finance.cjs): сколько площадка забирает
       себе, 42,7% от выручки в выкупе. Тоже задаётся человеком по его индивидуальным условиям.
       Пропажу видно НЕ СРАЗУ и не по ошибке: `ozTerms()` в index.html вернёт null, и вся
       прибыль Озона на «Главной» просто исчезнет. Ровно это и случилось 07.09.2026 — заливка
       одних остатков стёрла тариф, залитый 04.09. */
const prevStockHist = (RD.ozon && RD.ozon.stockHistory) || {};
/* ШЕСТОЙ КАПКАН: `ozon.clusters` — РАЗРЕЗ ПО КЛАСТЕРАМ — тоже терялся при пересборке
   (поймано 25.09.2026). Его кладут другие скрипты (`ozon-clusters.cjs` из листа
   «Товар-кластер», `ozon-stock-detail.cjs` из детального отчёта по складам), а этот блок
   переписывает `RD.ozon` целиком — в списке переносимых полей `clusters` не было, и
   заливка ОДНИХ ЗАКАЗОВ молча стёрла спрос по кластерам (298,7 продаж/день по 25 кластерам).
   Ни ошибки, ни пустой таблицы: расчёт «сколько везти в какой округ» просто остаётся без
   спроса. Любое новое поле в `RD.ozon`, которое кладёт НЕ этот скрипт, добавляй сюда же. */
const prevClusters = (RD.ozon && RD.ozon.clusters) || null;
/* СЕДЬМОЙ КАПКАН: `ozon.clusterHistory` — ИСТОРИЯ остатка по кластерам (07.10.2026).
   Копит `ozon-clusters.cjs`, нужна для ответа «в какой округ приехал товар»: `clusters` —
   это только текущий срез, он перезаписывается каждой выгрузкой. Потерять историю значит
   молча лишиться разреза приходов по округам, причём заметить это можно только по числу
   точек. Ровно та же ошибка, что была с `clusters` 25.09. */
const prevClusterHist = (RD.ozon && RD.ozon.clusterHistory) || {};
RD.ozon={
  catalog:ozCat,
  funnel:prevFunnel,
  orderSeries:series,
  stockHistory:prevStockHist,
  clusters:prevClusters,
  clusterHistory:prevClusterHist,
  ordersMeta: keepOrders && RD.ozon && RD.ozon.ordersMeta ? RD.ozon.ordersMeta
    : {period:finalDates[0]+'…'+finalDates[finalDates.length-1], totalOrdered:ord.statuses?Object.values(ord.statuses).reduce((a,b)=>a+b,0):0, cancelled:(ord.statuses&&ord.statuses['Отменён'])||0},
  meta:{ stockDate: stockFile? stockDate : prevMeta.stockDate||null,
    buyoutAll: (keepOrders||shortAcc)? (prevMeta.buyoutAll!=null? prevMeta.buyoutAll : +buyoutAll.toFixed(4)) : +buyoutAll.toFixed(4),
    buyoutWindow: (keepOrders||shortAcc)? (prevMeta.buyoutWindow||null) : buyoutWindow,
    adRate: prevMeta.adRate!=null? prevMeta.adRate : null,
    adRateBasis: prevMeta.adRateBasis || null,
    terms: prevMeta.terms || null,
    // база выручки (k с даты) — её кладёт ozon-revbase.cjs, здесь только переносим
    revBase: prevMeta.revBase || null,
    // история замеров % выкупа «от закрытых» — её кладёт ozon-buyout-window.cjs
    buyoutWin: prevMeta.buyoutWin || null,
    // отчёты «Юнит-экономика» — их кладёт ozon-unit-report.cjs; из них берётся СТАВКА РЕКЛАМЫ
    // по дате дня. Потерять их — значит молча вернуть фиксированные 10% и занизить прибыль
    // (на августе это было 1,53 млн ₽). Тот же капкан, что с terms/revBase/buyoutWin.
    unitReports: prevMeta.unitReports || [],
    // ФАКТ расхода на рекламу по товарам — его кладёт ozon-ads-spend.cjs. Перекрывает ставку
    // у своих товаров; потерять — значит вернуть им общую ставку и разойтись с выгрузкой XWAY.
    // Тот же капкан, что с terms/revBase/buyoutWin/unitReports.
    adSpend: prevMeta.adSpend || null,
    // ВОСЬМОЙ КАПКАН: список товаров с ВКЛЮЧЁННОЙ оплатой за заказ — его ведёт ozon-ozz.cjs
    // со слов продавца (в данных этого не видно). От него зависит, добавлять ли к факту XWAY
    // базовые 5% за заказ: у товаров ИЗ списка ставка 10/23% их заменяет и уже внутри выгрузки,
    // у всех остальных 5% платятся сверх и в выгрузку не попадают. Потерять список — значит
    // начислить 5% тем трём, кому не надо (двойной счёт). Тот же капкан, что с adSpend.
    ozzOn: prevMeta.ozzOn || null,
    // ДЕВЯТЫЙ КАПКАН: ФАКТ оплаты за заказ из отчёта Ozon «Оплата за заказ (все товары)» по
    // дням и товарам — его кладёт ozon-order-fee.cjs. В покрытые дни он ЗАМЕНЯЕТ модельную
    // ставку из unitReports; потерять — значит молча вернуть модель (на 01–14.10.2026 она
    // давала 780 тыс. ₽ против 512 тыс. ₽ факта — прибыль занижена на 268 тыс. ₽).
    orderFee: prevMeta.orderFee || null,
    ...(prevMeta.ue ? {ue:prevMeta.ue} : {}),
    ...(prevMeta.realizationLag ? {realizationLag:prevMeta.realizationLag} : {}) }
};
if(!RD.ozon.meta.terms) console.log('  ВНИМАНИЕ: тарифа ИУ нет в снимке — прибыль Озона считаться не будет.'
  +' Запустите: node scripts/ozon-finance.cjs');
if(!RD.ozon.meta.revBase) console.log('  ВНИМАНИЕ: правила базы выручки нет в снимке — вся история Озона'
  +' будет считаться по «Предельной цене». Запустите: node scripts/ozon-revbase.cjs measure');

// 5) переписать wb-data.js
/* ВОЗВРАТ СТАТУСА «На вывод», ЕСЛИ ОСТАТОК КОНЧИЛСЯ. Логика одна на все загрузчики
   остатков — см. lib/out-when-empty.cjs (правило продавца 13.10.2026). Проверка стоит
   ПЕРЕД записью снимка, чтобы изменённый статус попал в тот же файл. */
require('./lib/out-when-empty.cjs').check(RD);
fs.writeFileSync(path.join(OUT,'wb-data.js'),
  '// Автосгенерировано из выгрузки продавца. Обновляется целиком при новой загрузке.\n'
  +'const REAL_DATA = '+JSON.stringify(RD)+';\n');

const linked=ozCat.filter(c=>c.wbSku).length;
console.log('REAL_DATA.ozon собран:');
console.log('  каталог Озона:',ozCat.length,'товаров · связано с ВБ:',linked,'· без связки:',ozCat.length-linked);
console.log('  заказы:', keepOrders
  ? ('из снимка без изменений — дней '+series.dates.length+' ('+series.dates[0]+'…'+series.dates[series.dates.length-1]+')')
  : ('дней '+finalDates.length+' ('+finalDates[0]+'…'+finalDates[finalDates.length-1]+') · товаров с заказами: '
     +ozCat.filter(c=>series.byArt[c.sku]&&series.byArt[c.sku].some(x=>x>0)).length));
if(!keepOrders) console.log('    из них из свежих отчётов: '+dates.length+' дн ('+dates[0]+'…'+dates[dates.length-1]+')'
  +' · перенесено из снимка: '+backfilled.length+' дн'+(backfilled.length? ' ('+backfilled[0]+'…'+backfilled[backfilled.length-1]+')':''));
{ const rep=OUR.report('остатки Ozon'); if(rep) console.log('  '+rep); }
if(global.__newStock&&global.__newStock.length) console.log('  ⚠ НОВЫЕ КОДЫ в остатках Ozon (нет карточки ВБ, добавлены в каталог Ozon): '+[...new Set(global.__newStock)].join(', ')+' — проверь себестоимость (missing-cost-report.cjs)');
console.log('  остатки:',stockFile?('строк '+stockRows+' · сумма «Доступно» '+stockSum+' шт · дата '+stockDate):'(файл не передан)');
if(stockFile) console.log('  в пути на Озон:',(sumZayav+sumPath),'шт = заявки на поставку '+sumZayav+' + физически в пути '+sumPath);
{ const sh=Object.keys(RD.ozon.stockHistory||{}).sort();
  console.log('  история остатков: '+(sh.length? sh.length+' дн. ('+sh[0]+'…'+sh[sh.length-1]+') — перенесена' : 'пуста'));
  console.log('  реклама Озона: '+(RD.ozon.meta.adRate!=null
    ? (RD.ozon.meta.adRate*100).toFixed(1)+'% от выручки '+(RD.ozon.meta.adRateBasis==='buyout'?'в выкупе':'в заказах')
    : 'ставка не задана')); }
console.log('  товаров с остатком >0:',ozCat.filter(c=>c.ozStock>0).length);
console.log('  % выкупа: окно '+(RD.ozon.meta.buyoutWindow||'—')+' · общий '+Math.round(RD.ozon.meta.buyoutAll*100)+'%'+(keepOrders?' (из снимка)':''));
console.log('  воронка Озона: перенесена без изменений —',prevFunnel.length,'строк'
  +(prevFunnel.length? ' ('+[...new Set(prevFunnel.map(r=>r.date))].sort().slice(-1)[0]+' последняя дата)' : ' (пусто — запеките ozon-funnel-build.cjs)'));
