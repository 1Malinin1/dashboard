// Заливает «свои» остатки и то, что едет к продавцу, из выгрузок 1С.
//
//   node scripts/update-warehouse.cjs stock  <файл.xls> [дата]   — остатки на СВОИХ складах
//   node scripts/update-warehouse.cjs china  <файл.xls> [дата]   — товары в пути из Китая
//   node scripts/update-warehouse.cjs order  <файл.xls> [дата]   — открытые заказы производству
//
// Пишет:
//   REAL_DATA.warehouse = {date, split:false, byWh:{склад:шт}, bySup:{код:{qty, wh:{склад:шт}}}}
//   REAL_DATA.inbound   = {china:{date,total,bySup}, order:{date,total,bySup}}
// Ключ везде — «Номенклатура.Код» = арт. поставщика = WB supplierCode = артикул Озона.
//
// Форматы 1С, которые понимает скрипт:
//   A. «Ведомость по товарам на складах» — шапка со «Номенклатура.Код» и колонками складов + «Итог».
//      Каждая колонка склада становится отдельным складом (Евросиб = Новосибирск, СХ Солнечногорск = Москва).
//   B. «Ведомость по заказам поставщикам» — строки-заголовки «Заказ поставщику …», под ними код/кол-во.
//      Берём только строки с числовым кодом; отрицательные и служебные ±1 игнорируем.
// Числа: «1,234.000» = 1234. Коды: «487 160» = 487160 (1С печатает с разделителем разрядов).
//
// Дальше: node scripts/encrypt.cjs <код>
'use strict';
const fs=require('fs'),vm=require('vm'),path=require('path');
const XLSX=require('./node_modules/xlsx');
const OUT=path.join(__dirname,'..','decrypted');
let argv=process.argv.slice(2);
/* --wh <склад> — ЯВНО СКАЗАТЬ, ЧЕЙ ЭТО ФАЙЛ. Складов у продавца три, и два из них
   в Новосибирске: «FBS» (Нск-1) и «Евросиб» (Нск-2). 1С печатает в шапке одну и ту же
   подпись, поэтому по имени колонки их не различить — выгрузка второго склада молча
   затирала бы первый. Значение: msk | nsk1 | nsk2 (или прямое имя склада). */
const takeArg=k=>{const i=argv.indexOf(k); if(i<0) return null; const v=argv[i+1]; argv.splice(i,2); return v;};
const whArg=takeArg('--wh');
const kind=(argv[0]||'').toLowerCase();
const file=argv[1];
const dateArg=argv[2]||new Date().toISOString().slice(0,10);
const current=kind==='stock' && require('../calc/resupply.js').currentWarehouses(dateArg);
if(!['stock','china','order'].includes(kind)||!file){
  console.error('usage: node scripts/update-warehouse.cjs [--wh msk|nsk1|nsk2] <stock|china|order> <файл.xls> [ГГГГ-ММ-ДД]');process.exit(1);}

const S=v=>(''+(v==null?'':v)).replace(/ /g,' ').replace(/\s+/g,' ').trim();
// 1С печатает разделитель разрядов и пробелом, и ЗАПЯТОЙ: «487 160» и «474,092» → 487160/474092.
// Без срезания запятой строки не проходили /^\d+$/ и файл молча читался как пустой.
const code=v=>S(v).replace(/[\s ,]/g,'');
const num=v=>{ const s=S(v).replace(/[\s ]/g,'').replace(/,/g,''); if(!s) return 0;
  const n=parseFloat(s); return isNaN(n)?0:n; };
// Продавец выгружает склад с разными подписями колонки: «Склад Евросиб», «Нск», «Новосибирск».
// Без приведения к одному имени мерж по складам добавил бы ВТОРОЙ склад рядом со старым
// и задвоил остаток (старый бы сохранился как «отсутствующий в файле»). Приводим к каноничным
// именам — тем, что понимает дашборд (whShort в index.html).
// С 16.12 в подсорте только ШЛП и FBS. Прежняя схема ниже относится к истории.
/* «РВБ Клин» — ПЯТЫЙ СВОЙ СКЛАД, появился 05.10.2026. Продавец: «это мой ещё один новый склад
   временного товара для вб, с него впоследствии товар уезжает на WB FBO». То есть это ПЕРЕВАЛКА
   под Wildberries: товар уже наш и физически лежит, но ещё не принят в FBO (в отчёте остатков ВБ
   его нет, задвоения с `wbStock` не будет) и покупателю с него НЕ продаётся.
   С 27.10.2026 (ЗАП-08) Клин — обычный склад-источник на ОБЕ площадки, разбирается первым; по FBS с него
   не торгуют, в покрытие ВБ (`wbFbsBySup`) не входит. ВНИМАНИЕ: автоотгрузка ниже (падение Клина → запись
   «уехало на ВБ» в `shipments`) верна, пока с Клина едут машины только на ВБ; когда поедет Клин → Ozon,
   её надо разводить по плану машин.
   ВНИМАНИЕ: правило ловит ИМЕННО «Клин». Общее `/рвб/` писать НЕЛЬЗЯ — под него попадёт
   «Склад РВБ ПФО», а это баг выгрузки, который продавец велел не считать (31.08.2026). */
/* «Склад ОЗОН СФО» и «Склад ОЗОН ЦФО» — ШЕСТОЙ И СЕДЬМОЙ СВОИ СКЛАДЫ, ВИРТУАЛЬНЫЕ,
   появились 13.10.2026. Продавец дословно: «то что находится на этих складах скоро уедет
   на озон, то есть я когда распределяю контейнера (когда товар приходит) некоторое кол-во
   я сразу распределяю на озон и он перемещается на эти виртуальные два склада, позже они
   едут согласно этому направлению».
   То есть это РОВНО ТА ЖЕ СУЩНОСТЬ, ЧТО «РВБ Клин», только направление другое: товар наш,
   физически лежит у нас, но уже НАЗНАЧЕН на Ozon и в конкретный округ (СФО / ЦФО).
   Следствия (см. WHS/whKey/ozAssignedBySup в index.html и дубль в resupply-report.cjs):
     · из отгрузочного запаса ВЫЧТЕНЫ — иначе подсорт предложит отгрузить их второй раз;
     · идут в покрытие OZON как «в пути», поэтому уменьшают потребность площадки;
     · в покрытие FBS ВБ не входят и на ВБ не отгружают.
   ЭТО ОТМЕНА ПРАВИЛА 31.08.2026 ДЛЯ ЭТИХ ДВУХ ИМЁН. Тогда в выгрузке появились «Склад ОЗОН
   ПФО», «Склад ОЗОН СФО», «Склад РВБ ПФО», и продавец сказал, что товара за ними нет — баг.
   Сейчас он объяснил механику сам, поэтому СФО и ЦФО считаем. **«Склад ОЗОН ПФО» и «Склад
   РВБ ПФО» по-прежнему НЕ считаем** — про них подтверждения не было; появятся в файле —
   уйдут в блок «не посчитано», и это правильно. Правило ловит ОЗОН+СФО / ОЗОН+ЦФО, а не
   любое «озон»: расширять его нельзя. */
const WH_MSK='СХ Солнечногорск', WH_MSK2='РЦ Солнечногорский', WH_NSK1='Склад FBS', WH_NSK2='Склад Евросиб',
      WH_KLIN='РВБ Клин', WH_OZS='Ozon СФО', WH_OZC='Ozon ЦФО';
const WH_SHLP='Склад ШЛП';
const WH_ALIAS={msk:WH_MSK, msk2:WH_MSK2, nsk1:WH_NSK1, fbs:WH_NSK1, shlp:WH_SHLP, nsk2:WH_NSK2, klin:WH_KLIN,
                ozsfo:WH_OZS, ozcfo:WH_OZC};
const KNOWN_WH=new Set(current ? [WH_NSK1, WH_NSK2, WH_OZS, WH_OZC, WH_SHLP] :
  [WH_MSK, WH_MSK2, WH_NSK1, WH_NSK2, WH_KLIN, WH_OZS, WH_OZC]);
const whForced=whArg? (WH_ALIAS[(''+whArg).toLowerCase()]||S(whArg)) : null;
/* «РЦ Солнечногорский (Москва)» — ОТДЕЛЬНАЯ площадка, появилась 28.08.2026. Держим её
   отдельным складом, а не сливаем с «СХ Солнечногорск»: продавец видит обе строки, а на
   маршрутизацию это не влияет — оба московских склада ведут себя одинаково (только FBS
   для Wildberries, никуда не отгружают), и `whKey()` в index.html разбирает их по «солнечногор».
   Проверка порядка важна: правило РЦ стоит ДО общего московского, иначе он бы схлопнулся. */
/* «Склад ответхранения Евросиб (магазины)» — товар на ответственном хранении под РОЗНИЧНЫЕ
   магазины, а не наш отгрузочный запас. Имя содержит «Евросиб», поэтому правило ниже слило бы
   его со «Складом Евросиб» и раздуло остаток, доступный к отгрузке на площадки. Возвращаем имя
   как есть — оно не попадёт в KNOWN_WH и честно уйдёт в блок «не посчитано».
   Правило обязано стоять ДО «евросиб». В файле 07.09.2026 колонка пустая, но появиться может. */
const canonWh=v=>{ if(whForced) return whForced; const s=S(v);
  if(/^(?:склад\s+)?шлп$/i.test(s)) return WH_SHLP;
  if(/ответхран|отв\.?\s*хран/i.test(s)) return s;
  // виртуальные склады «назначено на Ozon» — ТОЛЬКО СФО и ЦФО, см. блок выше
  if(/(озон|ozon)/i.test(s) && /сфо/i.test(s)) return WH_OZS;
  if(/(озон|ozon)/i.test(s) && /цфо/i.test(s)) return WH_OZC;
  if(/клин/i.test(s)) return WH_KLIN;            // «РВБ Клин» — ДО правила FBS: это не FBS-склад
  if(/(^|\W)fbs(\W|$)|фбс/i.test(s)) return WH_NSK1;
  if(/евросиб/i.test(s)) return WH_NSK2;
  if(/рц\s*солнечногор/i.test(s)) return WH_MSK2;
  if(/солнечногор|москв|^мск$/i.test(s)) return WH_MSK;
  if(/новосиб|^нск$/i.test(s)) return WH_NSK2;   // «просто Новосибирск» без уточнения — Евросиб
  return s; };

const ctx={};vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(OUT,'wb-data.js'),'utf8')+'\nglobalThis.__RD=REAL_DATA;',ctx);
const RD=ctx.__RD;
/* «НАШ» — единый признак lib/our-codes.cjs (16.11.2026): раньше только карточки ВБ, и свой остаток
   новинок, которые продаются только на Ozon, считался «розничным» и в подсорт Ozon не шёл. */
const supSet=require('./lib/our-codes.cjs')(RD).all;
/* Коды из файла заказов на производство без карточки ВБ (новые товары) в склад не пишем — как и раньше, —
   но их остаток копим отдельно (`RD.prodStockHist`): по нему lib/prod-arrivals.cjs ловит приход партии
   нового товара ещё до появления карточки (ЗАП-15). «Не для маркетплейсов» (`prodOrders.notMp`) — нет. */
const notMpSet=new Set(((RD.prodOrders&&RD.prodOrders.notMp)||[]).map(x=>S(x.sup)));
const prodSet=new Set(((RD.prodOrders&&RD.prodOrders.rows)||[]).map(r=>S(r.sup)).filter(k=>!supSet.has(k)&&!notMpSet.has(k)));
const prodX={};
const nameBySup={}; RD.catalog.forEach(c=>{ const s=S(c.supplierCode); if(s&&!nameBySup[s]) nameBySup[s]=c.name; });

const wb=XLSX.read(fs.readFileSync(file),{type:'buffer',cellStyles:false,cellFormula:false});
const rows=XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{header:1,raw:false,defval:''});

// ---- определяем раскладку ----
// Заголовок «Номенклатура.Код» встречается и в описании отчёта («Группировки строк: …»),
// поэтому ищем ТОЧНОЕ совпадение ячейки. Раскладку «по заказам» опознаём по строкам
// «Заказ поставщику …» — в ней колонок складов нет вообще.
const isOrders = rows.some(r=>(r||[]).some(x=>/^Заказ поставщику\b/i.test(S(x))));
/* Колонка кода: в ведомости 1С это «Номенклатура.Код», а в рабочем файле продавца
   (свод по трём складам) — просто «Код». Ищем по точному совпадению обеих подписей. */
const CODE_HDRS=['Номенклатура.Код','Код'];
let hr=-1, iCodeFound=-1;
for(let i=0;i<Math.min(24,rows.length);i++){
  const idx=(rows[i]||[]).findIndex(x=>CODE_HDRS.includes(S(x)));
  if(idx>=0){ hr=i; iCodeFound=idx; break; } }
const layout = isOrders ? 'B' : 'A';
if(layout==='A'&&hr<0){ console.error('не нашёл строку-шапку с ячейкой «Номенклатура.Код» или «Код»'); process.exit(1); }
const bySup={}, byWh={}; let taken=0, skipped={}, total=0;
const dirBySup={}; let iMarker=-1;   // направление товара из колонки «Артикул для WB» (ЗАП-19)
const autoMp=[];                     // коды с «WB» в этой колонке, которых не было в каталогах/реестре (18.11.2026)
let cols=[];   // колонки-склады из шапки (нужны и ниже, при мерже по складам)
const inbCols={china:[],order:[]};   // колонки «едет ко мне» — это не склад
const mpCols=[]; const mpBy={};      // незнакомые колонки — не считаем (белый список KNOWN_WH)
const inbBy={china:{},order:{}};
const reserveBy={}, reserveBySup={}; let reserveSum=0;   // резерв (товар собирают в отгрузку): печать + история по кодам

if(layout==='A'){
  const H=rows[hr].map(S);
  const iCode=iCodeFound>=0? iCodeFound : H.findIndex(x=>CODE_HDRS.includes(x));
  /* НАПРАВЛЕНИЕ ТОВАРА — колонка «Артикул для WB (св-во Номенклатура)» (продавец 10.11.2026, ЗАП-19):
     «RF» или пусто — только розница; «WB» — только маркетплейсы (ВБ и Ozon); «RF/WB» — и маркетплейсы, и розница.
     С 16.12 весь Евросиб остаётся рознице независимо от признака. */
  iMarker=H.findIndex(x=>/артикул\s+для\s+wb/i.test(x));
  /* ТОВАР МАРКЕТПЛЕЙСОВ — ПО ЭТОЙ ЖЕ КОЛОНКЕ, А НЕ ТОЛЬКО ПО КАТАЛОГАМ (18.11.2026). Продавец (18.11): «где идут позиции
     с RF/WB либо WB — эти товары будут в продаже для маркетплейса, где пусто — розничные». 18.11 десять новинок с «RF/WB»,
     кодами ВБ и Ozon в 1С и 11 тыс. шт свободного остатка (519377–519380, 519578, 519579, 520305–520311) скрипт счёл
     «розничными»: их не было ни в каталогах, ни в реестре новинок, а признак «наш» смотрел только туда. Теперь код
     с «WB» в колонке — наш: остаток берём, код сам заносится в реестр новинок (meta.newCodes) с артикулами ВБ/Ozon
     из 1С; карточки ВБ заводит new-codes.cjs wb-cards --apply, Ozon — ozon-build из stocks_report. */
  if(iMarker>=0){
    const iWbC=H.findIndex(x=>/^код\s*wildberries/i.test(x)), iOzC=H.findIndex(x=>/^код\s*ozon/i.test(x)), iNmC=H.findIndex(x=>/^номенклатура$/i.test(x));
    for(let i=hr+1;i<rows.length;i++){ const r=rows[i]; const k=code(r[iCode]); if(!k||!/^\d+$/.test(k)) continue;
      const mk=S(r[iMarker]).toUpperCase().replace(/\s+/g,''); if(!['WB','RF/WB'].includes(mk)||supSet.has(k)) continue;
      supSet.add(k);
      autoMp.push({code:k, dir:mk, name:iNmC>=0? S(r[iNmC]) : '', wbSku:iWbC>=0? S(r[iWbC]).replace(/\D/g,'') : '', ozonSku:iOzC>=0? S(r[iOzC]).replace(/\D/g,'') : ''}); }
  }
  // колонки складов — всё между кодом и «Итог» (сам «Итог» не берём, чтобы не задвоить)
  for(let i=iCode+1;i<H.length;i++){ const h=H[i]; if(!h) continue; if(/^Итог/i.test(h)) break;
    // «плановый запас» и прочие справочные колонки складами не являются
    if(/плановый|запас|норма/i.test(h)) continue;
    /* Рабочий файл продавца везёт рядом со складами справочные колонки: вместимость
       паллеты («Паллет Озон (св-во Номенклатура)») и название («Номенклатура»).
       Складами они не являются — иначе вместимость попала бы в остаток как отдельный склад. */
    if(/^паллет/i.test(h) || /^номенклатура$/i.test(h) || /наименован|название/i.test(h)) continue;
    /* Справочные колонки-свойства номенклатуры: «Код Ozon (св-во Номенклатура)»,
       «Артикул для WB», «Кратность отгрузки», «Паллет Озон». Складами не являются.
       Признак «(св-во …)» надёжнее любого списка имён — 1С помечает так все свойства.
       ВАЖНО: этот отсев должен идти ДО проверки на склады маркетплейсов, иначе
       «Код Ozon (св-во Номенклатура)» попадёт туда как «склад Озона». */
    if(/св-во|кратност|артикул/i.test(h)) continue;
    if(/^код(\s|$)/i.test(h)) continue;

    // В одном файле продавец присылает и склады, и то, что едет К НЕМУ. Это НЕ склад:
    // «в пути ко мне (Китай)» → inbound.china, «заказано производству» → inbound.order.
    // Без этого разделения колонка Китая становилась бы третьим складом и попадала
    // в покрытие/подсорт как реальный остаток.
    if(/китай|в пути ко мне/i.test(h)){ inbCols.china.push({i,name:h}); continue; }
    if(/заказан|производств|свободн/i.test(h)){ inbCols.order.push({i,name:h}); continue; }
    /* СЧИТАЕМ ТОЛЬКО ИЗВЕСТНЫЕ СКЛАДЫ — БЕЛЫЙ СПИСОК, А НЕ ЧЁРНЫЙ (правило продавца 31.08.2026).
       В выгрузке начали появляться колонки вроде «Склад ОЗОН ПФО», «Склад ОЗОН СФО»,
       «Склад РВБ ПФО». Продавец подтвердил: этого товара нет ни у него на складе, ни на
       площадке — это баг выгрузки, считать его нельзя. Раньше любая незнакомая колонка молча
       становилась новым складом и попадала в остаток. Берём склады по дате среза,
       всё остальное складываем в «не посчитано» и печатаем списком, чтобы это было видно.
       Явный ярлык --wh белый список обходит: это осознанное решение оператора. */
    const w=canonWh(h);
    if(!whForced && !KNOWN_WH.has(w)){ mpCols.push({i,name:h}); continue; }
    cols.push({i,name:w}); }
  if(!cols.length){ console.error('не нашёл колонок складов в шапке: '+JSON.stringify(H)); process.exit(1); }
  /* С 28.10.2026 под каждым складом три подколонки: «Остаток» · «Зарезервировано» · «Свободный остаток»
     (название склада — только над первой). Раньше в файле был один свободный остаток, и весь учёт
     (подсорт, приход партий ЗАП-15, «в пути на ВБ») стоит на нём: резерв — это товар, который уже
     собирают в отгрузку (ЗАП-07). Берём «Свободный остаток»; взяв «Остаток», получили бы резерв
     как фантомный приход партии. Резерв печатаем для сведения. */
  const SH=(rows[hr+1]||[]).map(S);
  const reserveCols=[];
  if(SH.some(x=>/свободн/i.test(x))){
    const nextHdr=i=>{ for(let j=i+1;j<H.length;j++) if(H[j]) return j; return H.length; };
    const pick=c=>{ const end=nextHdr(c.i); let free=-1;
      for(let j=c.i;j<end;j++){ if(/свободн/i.test(SH[j])) free=j; else if(/зарезерв|резерв/i.test(SH[j])) reserveCols.push({i:j,name:c.name}); }
      if(free<0){ console.error('у склада «'+c.name+'» нет подколонки «Свободный остаток»: '+JSON.stringify(SH.slice(c.i,end))); process.exit(1); }
      c.i=free; };
    cols.forEach(pick); mpCols.forEach(c=>{ const end=nextHdr(c.i); for(let j=c.i;j<end;j++) if(/свободн/i.test(SH[j])){ c.i=j; break; } });
    console.log('подколонки складов: берём «Свободный остаток»'+(reserveCols.length?' (резерв — отдельно, в остаток не входит)':''));
  }
  console.log('раскладка «ведомость по складам» · шапка в строке '+(hr+1)+' · склады: '+cols.map(c=>c.name).join(' · '));
  for(let i=hr+1;i<rows.length;i++){
    const r=rows[i]; const k=code(r[iCode]);
    if(!k||!/^\d+$/.test(k)) continue;                       // «Итог» и пустые строки
    const mk=iMarker>=0? S(r[iMarker]).toUpperCase().replace(/\s+/g,'') : '';
    if(mk==='WBES'){ dirBySup[k]=mk; supSet.delete(k); continue; }
    if(iMarker>=0 && supSet.has(k)) dirBySup[k]=mk||'RF';
    if(current && iMarker>=0 && !['WB','RF/WB'].includes(mk)) continue;
    const mpOnly=!current && /WB/.test(mk) && !/RF/.test(mk);
    let sum=0; const wh={};
    cols.forEach(c=>{ const v=num(r[c.i]); if(v>0){ const nm=(mpOnly && /евросиб/i.test(c.name))? c.name+' (МП)' : c.name;
      wh[nm]=(wh[nm]||0)+v; sum+=v; } });
    let inbSum=0;
    ['china','order'].forEach(t=>inbCols[t].forEach(c=>{ const v=num(r[c.i]); if(v>0){ inbSum+=v;
      if(supSet.has(k)) inbBy[t][k]=(inbBy[t][k]||0)+v; } }));
    mpCols.forEach(c=>{ const v=num(r[c.i]); if(v>0) mpBy[c.name]=(mpBy[c.name]||0)+v; });
    if(supSet.has(k)) reserveCols.forEach(c=>{ const v=num(r[c.i]); if(v!==0){
      if(v<0) console.warn('Отрицательный резерв в 1С: '+k+' · '+c.name+' · '+v+' шт. Проверьте строку при отгрузке.');
      reserveBy[c.name]=(reserveBy[c.name]||0)+v; reserveSum+=v;
      const e=reserveBySup[k]||(reserveBySup[k]={qty:0,wh:{}}); e.qty+=v; e.wh[c.name]=(e.wh[c.name]||0)+v; } });
    if(sum<=0 && inbSum<=0) continue;
    if(!supSet.has(k)){ skipped[k]=(skipped[k]||0)+sum+inbSum;
      if(prodSet.has(k) && sum>0){ const e=prodX[k]||(prodX[k]={qty:0,wh:{}}); e.qty+=sum; Object.entries(wh).forEach(([n,v])=>{ e.wh[n]=(e.wh[n]||0)+v; }); }
      continue; }
    if(sum<=0) continue;   // только «в пути» — склада нет, но inbound уже записан выше
    const e=bySup[k]||(bySup[k]={qty:0,wh:{}});
    e.qty+=sum; Object.entries(wh).forEach(([n,v])=>{ e.wh[n]=(e.wh[n]||0)+v; byWh[n]=(byWh[n]||0)+v; });
    taken++; total+=sum;
  }
} else {
  // Б: строки-заголовки «Заказ поставщику …», под ними пары код/количество.
  // Колонку кода берём из шапки, количество — следующая за ней.
  const HB=(hr>=0? rows[hr]:[]).map(S);
  const iCode=Math.max(1,HB.findIndex(x=>CODE_HDRS.includes(x)));
  const iQty=iCode+1;
  console.log('раскладка «ведомость по заказам поставщикам»');
  let orders=0;
  for(let i=0;i<rows.length;i++){
    const r=rows[i]; const c0=S(r[iCode]);
    if(/^Заказ поставщику/i.test(c0)){ orders++; continue; }
    const k=code(r[iCode]); if(!k||!/^\d+$/.test(k)) continue;
    const q=num(r[iQty]); if(q<=0) continue;                 // отрицательные/нулевые остатки заказа — мусор
    if(!supSet.has(k)){ skipped[k]=(skipped[k]||0)+q; continue; }
    const e=bySup[k]||(bySup[k]={qty:0,wh:{}});
    e.qty+=q; taken++; total+=q;
  }
  console.log('заказов поставщикам в файле: '+orders);
}

// Страховка: если из файла не взято НИ ОДНОЙ строки — это почти всегда сбой разбора
// (сменился формат кода/шапки), а не «склад опустел». Пишем ошибку и НЕ трогаем снимок.
if(taken===0){
  console.error('\n❌ Из файла не взято ни одной строки — снимок НЕ изменён.');
  console.error('   Проверьте колонку с кодом («Номенклатура.Код») и формат кодов в файле.');
  process.exit(1);
}
if(kind==='stock'){
  // МЕРЖ ПО СКЛАДАМ, а не замена целиком. Продавец присылает и полную ведомость (все склады
  // в шапке), и выгрузку по ОДНОМУ складу («Номенклатура.Код» + «СХ Солнечногорск»). Полная
  // замена во втором случае молча обнуляла бы второй склад — а он реальный.
  // Правило: склады, названные в шапке файла, перезаписываются целиком (нет строки = 0 там),
  // склады, которых в файле нет, сохраняются как были.
  const fileWh=new Set(Object.keys(byWh));
  cols.forEach(c=>{ fileWh.add(c.name); if(/евросиб/i.test(c.name)) fileWh.add(c.name+' (МП)'); });   // и те, что в шапке, но без остатков
  const prev=(RD.warehouse&&RD.warehouse.bySup)||{};
  const kept=new Set();
  Object.entries(prev).forEach(([k,v])=>{
    if(dirBySup[k]==='WBES'||(current&&dirBySup[k]==='RF')) return;
    const keep={}; let sum=0;
    // ЗАП-35. Удалённые склады остаются в истории. При частичной загрузке сохраняем остальные действующие.
    Object.entries(v.wh||{}).forEach(([n,q])=>{
      const name=current && n===WH_NSK2+' (МП)' ? WH_NSK2 : n;
      if(fileWh.has(name) || (current&&!KNOWN_WH.has(name))) return;
      keep[name]=(keep[name]||0)+q; sum+=q; kept.add(name);
    });
    if(sum<=0) return;
    const e=bySup[k]||(bySup[k]={qty:0,wh:{}});
    e.qty+=sum; Object.entries(keep).forEach(([n,q])=>{ e.wh[n]=(e.wh[n]||0)+q; byWh[n]=(byWh[n]||0)+q; });
  });
  console.log('склады из файла (перезаписаны): '+[...fileWh].join(' · ')
    +(kept.size? ' | сохранены как были: '+[...kept].join(' · ') : ' | других складов в снимке не было'));

  /* ТОВАР УШЁЛ С «РВБ КЛИН» → САМ ЗАВОДИМ ОТГРУЗКУ НА ВБ (просьба продавца 05.10.2026:
     «как только видишь, что с клина товар пропал, жди его в последующих отчётах по вб,
     будет рост по остаткам, только так мы сможем понять, что товар приняли»).
     ЗАЧЕМ. Клин — товар, уже назначенный на ВБ, он считается в покрытии через `transit`.
     Пока он лежит на Клине, всё сходится. Но в день, когда склад его физически отправил,
     он исчезает из ведомости, а на ВБ ещё не появился — покрытие проваливается на ровном
     месте, и продавец видит дефицит, которого нет. Руками это не ловится: он сам сказал,
     что по двум отчётам (свой склад и ВБ) понять момент приёмки не может.
     КАК. Пропажу с Клина записываем в тот же журнал `REAL_DATA.shipments`, которым
     пользуется `wb-shipment.cjs`, — и приход закрывается АВТОМАТИЧЕСКИ в `update-wb-stock.cjs`
     по РОСТУ остатка ВБ (продажи остаток только уменьшают, поэтому рост = приёмка).
     Новой механики не вводим: уже есть и «в пути», и авто-закрытие по росту.
     ВАЖНО: срабатывает ТОЛЬКО когда файл реально отчитался по Клину (иначе мерж сохранил
     прежние цифры, и «пропажа» была бы артефактом выгрузки по одному складу). */
  const klinQty=src=>{ const o={};
    Object.entries(src||{}).forEach(([k,v])=>{ let q=0;
      Object.entries(v.wh||{}).forEach(([n,x])=>{ if(/клин/i.test(n)) q+=x; });
      if(q>0) o[k]=q; });
    return o; };
  const klinHad=klinQty(prev), klinNow=klinQty(bySup);
  const klinInFile=[...fileWh].some(n=>/клин/i.test(n));
  // С 02.12 физическое убытие сверяем по истории остатков и резервов с последующей приёмкой.
  if(dateArg<'2026-12-02' && klinInFile && Object.keys(klinHad).length){
    RD.shipments=RD.shipments||[];
    const left=Object.keys(klinHad).filter(k=>(klinHad[k]-(klinNow[k]||0))>0);
    if(left.length){
      const catBySup={}; RD.catalog.forEach(c=>{ const s=(''+(c.supplierCode||'')).trim();
        if(s)(catBySup[s]||(catBySup[s]=[])).push(c); });
      let gone=0, skip=[];
      console.log('\nС «РВБ Клин» УШЁЛ ТОВАР — записываю как отгрузку на ВБ (закроется сама по росту остатка ВБ):');
      left.forEach(k=>{
        const q=klinHad[k]-(klinNow[k]||0), cat=catBySup[k];
        if(!cat){ skip.push(k); return; }
        const id='wb-'+dateArg.replace(/-/g,'')+'-'+k;
        const ex=RD.shipments.find(s=>s.id===id);
        if(ex){ ex.qty+=q; ex.left+=q; } else RD.shipments.push({id,mp:'wb',sup:k,
          sku:cat[0].sku,qty:q,left:q,date:dateArg,arrived:[],src:'klin'});
        gone+=q;
        console.log('   1С '+k+' · '+q.toLocaleString('ru-RU')+' шт  (на Клине было '
          +klinHad[k].toLocaleString('ru-RU')+', стало '+(klinNow[k]||0).toLocaleString('ru-RU')+')  '
          +(cat[0].name||'').slice(0,40));
      });
      if(skip.length) console.log('   не нашёл в каталоге ВБ (пропущено): '+skip.join(', '));
      const openAll=RD.shipments.filter(s=>s.left>0);
      console.log('   итого отправлено с Клина: '+gone.toLocaleString('ru-RU')+' шт · всего «в пути на ВБ» теперь '
        +openAll.reduce((a,s)=>a+s.left,0).toLocaleString('ru-RU')+' шт по '+openAll.length+' позициям');
      console.log('   приёмку поймает рост остатка ВБ при следующей заливке update-wb-stock.cjs');
    }
  }
  RD.warehouse={date:dateArg, split:false, byWh, bySup};
  if(Object.keys(dirBySup).length){ RD.warehouse.dirBySup=dirBySup;
    const cnt={}; Object.values(dirBySup).forEach(m=>cnt[m]=(cnt[m]||0)+1);
    let eRet=0, eMp=0; Object.values(bySup).forEach(v=>Object.entries(v.wh||{}).forEach(([n,q])=>{ if(/евросиб/i.test(n)){ if(/\(мп\)/i.test(n)) eMp+=q; else eRet+=q; } }));
    console.log('Направление товара (колонка «Артикул для WB», ЗАП-19): '+Object.entries(cnt).map(([m,c])=>m+' '+c).join(' · ')
      +' | Евросиб, розница '+(eRet+eMp).toLocaleString('ru-RU')+' шт'); }

  /* ИСТОРИЯ СВОЕГО СКЛАДА ПО ДНЯМ — `RD.whHistory[дата]` (заведено 05.10.2026 под вкладку
     «Остатки»). Зачем: ведомость 1С — СНИМОК НА МОМЕНТ выгрузки, прошлые дни из неё не достать,
     а продавцу нужно видеть движение: «отдал складу файл на сборку — позиции пропали, и дальше
     я их не вижу до самого прихода на площадку». Остаток ВБ по дням уже лежит в воронке
     (`BAKED_FUNNEL.wbStock/ownStock` с 14.07), остаток Озона копит `ozon-stock-history.cjs`,
     а свой склад не копил НИКТО — поэтому стрелку «ушло со склада → приехало на площадку»
     построить было не из чего.
     Храним ровно то же, что в `warehouse`, но датой: без разбивки по складам нельзя отличить
     «уехало на отгрузку» от «продалось по FBS», а это разные события.
     Точка за ту же дату ПЕРЕЗАПИСЫВАЕТСЯ — за день может прийти уточнённая ведомость. */
  RD.whHistory=RD.whHistory||{};
  const wasPoint=!!RD.whHistory[dateArg];
  RD.whHistory[dateArg]={byWh:JSON.parse(JSON.stringify(byWh)),
    bySup:Object.fromEntries(Object.entries(bySup).map(([k,v])=>[k,{qty:v.qty,wh:Object.assign({},v.wh)}]))};
  /* Резерв по кодам (с 28.10.2026 ведомость его показывает): товар, который собирают в отгрузку. В остаток
     `bySup` НЕ входит. Копим по дням — по нему видно, какая машина уже в сборке, и (когда наберётся история)
     приход партий можно будет считать по полному остатку «свободный + резерв», не боясь снятого резерва. */
  if(Object.keys(reserveBySup).length) RD.whHistory[dateArg].reserve=reserveBySup;
  const hDays=Object.keys(RD.whHistory).sort();
  console.log('История своего склада: '+(wasPoint?'ОБНОВЛЕНА':'добавлена')+' точка '+dateArg
    +' · всего дней '+hDays.length+' ['+hDays[0]+' … '+hDays[hDays.length-1]+']');
  RD.prodStockHist=RD.prodStockHist||{};
  RD.prodStockHist[dateArg]=prodX;
  /* ПРИХОД ПАРТИЙ ПРОИЗВОДСТВА (ЗАП-15) — пересчёт после каждой ведомости: сколько пришло по каждой
     партии из файла заказов, `inbound` = заказано − пришло. Печатаем приходы этой ведомости — их нужно
     сказать продавцу вместе с подсортом. */
  if(RD.prodOrders){ const ARR=require('./lib/prod-arrivals.cjs');
    const before=hDays.filter(d=>d<dateArg).pop()||null;
    ARR.printArrivals(ARR.computeArrivals(RD), RD, before); }
  // колонки «едет ко мне» из этого же файла — полная замена соответствующего слоя
  ['china','order'].forEach(t=>{ if(!inbCols[t].length) return;
    /* С 27.10.2026 заказы на производство — ТОЛЬКО файл заказов продавца (prod-plan.cjs, ЗАП-15). Колонка
       «заказано производству» из ведомости дала бы вторую копию тех же партий мимо файла. */
    if(t==='order' && RD.prodOrders){ console.log('Колонка «заказано производству» пропущена: заказы — по файлу заказов (prod-plan.cjs, ЗАП-15)'); return; }
    const tot=Object.values(inbBy[t]).reduce((a,b)=>a+b,0);
    RD.inbound=RD.inbound||{};
    const was=(RD.inbound[t]&&RD.inbound[t].total)||0;
    RD.inbound[t]={date:dateArg, total:tot, bySup:inbBy[t]};
    console.log((t==='china'?'Едет из Китая':'Заказано производству')+': '
      +was.toLocaleString('ru-RU')+' → '+tot.toLocaleString('ru-RU')+' шт (позиций '+Object.keys(inbBy[t]).length+')');
  });
} else {
  if(kind==='order' && RD.prodOrders){ console.error('«order» устарел с 27.10.2026 (ЗАП-15): заказы на производство — node scripts/prod-plan.cjs <файл заказов>'); process.exit(1); }
  RD.inbound=RD.inbound||{};
  RD.inbound[kind]={date:dateArg, total, bySup:Object.fromEntries(Object.entries(bySup).map(([k,v])=>[k,v.qty]))};
}
/* ВОЗВРАТ СТАТУСА «На вывод», ЕСЛИ ОСТАТОК КОНЧИЛСЯ. Логика одна на все загрузчики
   остатков — см. lib/out-when-empty.cjs (правило продавца 13.10.2026). Проверка стоит
   ПЕРЕД записью снимка, чтобы изменённый статус попал в тот же файл. */
require('./lib/out-when-empty.cjs').check(RD);
/* Новые товары маркетплейсов по колонке «Артикул для WB» → реестр новинок (см. выше, 18.11.2026). Уже бывшие в реестре
   не трогаем: там артикулы могли быть поправлены руками (new-codes.cjs check ловит конфликты с 1С). */
if(autoMp.length){ RD.meta=RD.meta||{}; const NC=RD.meta.newCodes||(RD.meta.newCodes={items:[]}); NC.items=NC.items||[];
  const have=new Set(NC.items.map(x=>code(x.code)));
  autoMp.forEach(a=>{ if(have.has(a.code)) return; NC.items.push({code:a.code, addedAt:dateArg,
    note:'товар МП по ведомости 1С («Артикул для WB» = '+a.dir+'), в каталогах дашборда не было — занёс update-warehouse',
    wbSku:a.wbSku||'', ozonSku:a.ozonSku||'', name:a.name}); });
  NC.updatedAt=dateArg; }
fs.writeFileSync(path.join(OUT,'wb-data.js'),
  '// Автосгенерировано из выгрузки продавца. Обновляется целиком при новой загрузке.\n'
  +'const REAL_DATA = '+JSON.stringify(RD)+';\n');

const label={stock:'Остатки своих складов',china:'В пути из Китая',order:'Заказано производству'}[kind];
const uk=Object.keys(skipped);
console.log('\n'+label+' на '+dateArg+': позиций '+Object.keys(bySup).length+' · '+total.toLocaleString('ru-RU')+' шт');
if(kind==='stock') Object.entries(byWh).forEach(([n,v])=>console.log('   '+n+': '+v.toLocaleString('ru-RU')+' шт'));
if(kind==='stock' && Object.keys(reserveBySup).length) console.log('Резерв по ведомости (с учётом знака, отдельно от свободного остатка): '+Math.round(reserveSum).toLocaleString('ru-RU')+' шт · '
  +Object.entries(reserveBy).map(([n,v])=>n+' '+Math.round(v).toLocaleString('ru-RU')).join(' · '));
/* Коды не из каталога — это РОЗНИЧНЫЕ товары продавца, которых нет ни на ВБ, ни на Озоне
   (подтверждено 28.08.2026). Их пропуск — норма, а не потеря данных: связывать их с
   маркетплейсами не нужно. Формулировка мягкая специально, чтобы будущая сессия не начала
   «чинить» это. */
const skipQty=uk.reduce((a,k)=>a+skipped[k],0);
if(mpCols.length){
  console.log('\nНЕИЗВЕСТНЫЕ КОЛОНКИ — НЕ ПОСЧИТАНЫ (считаем ровно четыре своих склада):');
  mpCols.forEach(c=>console.log('   '+c.name+': '+Math.round(mpBy[c.name]||0).toLocaleString('ru-RU')+' шт'));
  console.log('   Если среди них появится ваш реальный склад — добавьте его в KNOWN_WH.');
}
if(autoMp.length) console.log('\n⚠ НОВЫЕ ТОВАРЫ МАРКЕТПЛЕЙСОВ по колонке «Артикул для WB» — в каталогах дашборда их не было ('+autoMp.length
  +'): остаток взят, коды занесены в реестр новинок:\n   '+autoMp.map(a=>a.code+' '+a.dir+' · ВБ '+(a.wbSku||'—')+' · Ozon '+(a.ozonSku||'—')
  +' · своб. '+((bySup[a.code]||{}).qty||0)+' шт · '+String(a.name).slice(0,40)).join('\n   ')
  +'\n   Дальше: node scripts/new-codes.cjs wb-cards --apply (карточки ВБ); карточки Ozon заведёт ozon-build из ближайшего stocks_report.');
console.log('Розничные коды (направление RF/пусто: нет ни на ВБ, ни на Озоне, ни в XWAY, ни в реестре новых кодов — в расчёт не идут): '+uk.length+' кодов · '
  +Math.round(skipQty).toLocaleString('ru-RU')+' шт'
  +(uk.length? ' · '+uk.slice(0,12).map(k=>k+' ('+skipped[k]+')').join(', ')+(uk.length>12?' …':'') : ''));
/* СВЕРКА КОДОВ 1С С КАБИНЕТАМИ (17.11.2026, просьба продавца «несостыковки скидывай мне»): одинаковый «Код Wildberries»/
   «Код Ozon» у двух кодов, код карточки другого товара, незаполненное. Только по снимку; точнее — check-1c-codes.cjs с отчётами площадок. */
if(kind==='stock') try{ const r=require('./check-1c-codes.cjs')(RD,file); if(!Array.isArray(r)){
  if(r.wrong.length) console.log('\n⚠ НЕСТЫКОВКИ КОДОВ 1С С КАБИНЕТАМИ ('+r.wrong.length+') — отдать продавцу:\n   '+r.wrong.join('\n   '));
  if(r.empty.length) console.log('Не заполнено в 1С, хотя карточка есть ('+r.empty.length+'):\n   '+r.empty.join('\n   ')); } }catch(e){ console.log('(сверка кодов 1С не выполнилась: '+e.message+')'); }
const top=Object.entries(bySup).sort((a,b)=>b[1].qty-a[1].qty).slice(0,8);
if(top.length){ console.log('\nТоп по количеству:');
  top.forEach(([k,v])=>console.log('   1С '+k+' · '+v.qty.toLocaleString('ru-RU')+' шт'
    +(Object.keys(v.wh).length? ' ('+Object.entries(v.wh).map(([n,q])=>n+' '+q).join(' / ')+')':'')
    +'  · '+(nameBySup[k]||'').slice(0,38))); }
console.log('\nДальше: node scripts/encrypt.cjs <код>');
