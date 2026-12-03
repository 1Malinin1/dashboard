// Заливает вместимость паллеты в REAL_DATA.pallets из файла продавца.
// Отгрузка со своего склада на площадку идёт ТОЛЬКО кратно паллете, а паллеты собираются
// в машину (33 паллеты) и только с ОДНОГО склада — отсюда расчёт в подсорте.
// Вместимость у ВБ и Озона РАЗНАЯ, поэтому в файле две колонки.
//
// Лист с данными ищем по шапке: ключ («Код 1С»/«Артикул»/«Код») + «…паллете Озон» + «…паллете Вб».
// Файл можно слать частями — вместимости МЕРЖАТСЯ в снимок, а не заменяют его целиком.
// Ключ — арт. поставщика (код 1С), в 1С печатается с разделителем разрядов («512,190»).
//
// Использование: node scripts/update-pallets.cjs <файл.xls> [дата]
//   ручная правка одного кода: node scripts/update-pallets.cjs set <код1С> <палл_ВБ> <палл_Озон> [дата]
//   (продавец часто уточняет вместимость по одному коду в переписке — гонять ради этого файл незачем)
// Дальше: node scripts/encrypt.cjs <код>
'use strict';
const fs=require('fs'),vm=require('vm'),path=require('path');
const XLSX=require('./node_modules/xlsx');
const OUT=path.join(__dirname,'..','decrypted');
const file=process.argv[2], dateArg=process.argv[3]||new Date().toISOString().slice(0,10);
if(!file){console.error('usage: node scripts/update-pallets.cjs <файл.xls> [ГГГГ-ММ-ДД]\n'
  +'       node scripts/update-pallets.cjs set <код1С> <палл_ВБ> <палл_Озон> [ГГГГ-ММ-ДД]');process.exit(1);}

const S=v=>(''+(v==null?'':v)).replace(/ /g,' ').replace(/\s+/g,' ').trim();
const code=v=>S(v).replace(/[\s ,]/g,'');
const num=v=>{ const s=S(v).replace(/[\s ]/g,'').replace(/,/g,''); if(!s) return 0;
  const n=parseFloat(s); return isNaN(n)?0:n; };

const ctx={};vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(OUT,'wb-data.js'),'utf8')+'\nglobalThis.__RD=REAL_DATA;',ctx);
const RD=ctx.__RD;
const supSet=require('./lib/our-codes.cjs')(RD).all;
const nameBySup={}; RD.catalog.forEach(c=>{const s=S(c.supplierCode); if(s&&!nameBySup[s]) nameBySup[s]=c.name;});

// ---- ручная правка одного кода (без файла) ----
if(file==='set'){
  const k=code(process.argv[3]), w=num(process.argv[4]), oz=num(process.argv[5]);
  const dt=process.argv[6]||new Date().toISOString().slice(0,10);
  if(!k||!/^\d+$/.test(k)||(!w&&!oz)){
    console.error('usage: node scripts/update-pallets.cjs set <код1С> <палл_ВБ> <палл_Озон> [ГГГГ-ММ-ДД]');process.exit(1);}
  if(!supSet.has(k)){ console.error('код 1С '+k+' не найден в каталоге ВБ (supplierCode)'); process.exit(1); }
  const bySup=Object.assign({},(RD.pallets&&RD.pallets.bySup)||{});
  const was=bySup[k];
  const previous=RD.pallets?.bySup?.[k];
  bySup[k]={wb:w||previous?.wb||0, oz:oz||previous?.oz||0};
  RD.pallets={date:dt, bySup};
  fs.writeFileSync(path.join(OUT,'wb-data.js'),
    '// Автосгенерировано из выгрузки продавца. Обновляется целиком при новой загрузке.\n'
    +'const REAL_DATA = '+JSON.stringify(RD)+';\n');
  console.log('1С '+k+' · '+(nameBySup[k]||'').slice(0,44));
  console.log('  было:  '+(was? 'ВБ '+was.wb+' · Озон '+was.oz : 'вместимости не было'));
  console.log('  стало: ВБ '+(w||0)+' · Озон '+(oz||0));
  console.log('ИТОГО в снимке: '+Object.keys(bySup).length+' кодов · дата '+dt);
  console.log('\nДальше: node scripts/encrypt.cjs <код>');
  process.exit(0);
}

const wb=XLSX.read(fs.readFileSync(file),{type:'buffer',cellStyles:false,cellFormula:false});
let rows=null, hr=-1, iKey=-1, iOz=-1, iWb=-1, sheetName='', aliasWb=false;
for(const sh of wb.SheetNames){
  const r=XLSX.utils.sheet_to_json(wb.Sheets[sh],{header:1,raw:false,defval:''});
  for(let i=0;i<Math.min(10,r.length);i++){
    const H=(r[i]||[]).map(x=>S(x).toLowerCase());
    // ключ ищем по приоритету: «Код 1С» (наш отчёт на заполнение) → «Артикул» → «Код» →
    // «код поставщика». Важно не схватить «Артикул ВБ»/«Артикул Ozon» из нашего же файла.
    let k=-1;
    for(const re of [/^код 1с$/,/^артикул$/,/^код$/,/код поставщ/]){ k=H.findIndex(x=>re.test(x)); if(k>=0) break; }
    const o=H.findIndex(x=>/паллет/.test(x)&&/озон|ozon/.test(x));
    let w=H.findIndex(x=>/паллет/.test(x)&&/вб|wildberries|wb/.test(x));
    /* КОЛОНКА ПАЛЛЕТЫ ВБ В СВОДЕ 1С НАЗЫВАЕТСЯ «Кратность отгрузки» (файл 22.09.2026).
       Там пара колонок-свойств: «Кратность отгрузки (св-во Номенклатура)» и «Паллет Озон
       (св-во Номенклатура)» — это вместимости паллеты у ВБ и у Озона, а НЕ размер контейнера.
       Проверено на 73 кодах файла: у 65 «Кратность отгрузки» совпала с уже залитой паллетой ВБ
       до штуки (500175 → 24, 500174 → 72, 500176 → 72). Размер контейнера у этого продавца
       980–2 893 шт, то есть на порядок больше и перепутать нельзя.
       Фолбэк срабатывает ТОЛЬКО когда явной «Паллет Вб» в шапке нет, и ТОЛЬКО рядом с
       «Паллет Озон» — иначе файл с настоящей кратностью заказа попал бы сюда паллетой. */
    let wAlias=false;
    if(w<0 && o>=0){ const c2=H.findIndex(x=>/кратност/.test(x)&&/отгруз/.test(x));
      if(c2>=0){ w=c2; wAlias=true; } }
    if(k>=0&&o>=0&&w>=0){ rows=r; hr=i; iKey=k; iOz=o; iWb=w; sheetName=sh; aliasWb=wAlias; break; }
  }
  if(rows) break;
}
if(!rows){ console.error('не нашёл лист с колонками «Артикул» + «паллет Озон» + «паллет Вб»'); process.exit(1); }
console.log('лист «'+sheetName+'» · шапка в строке '+(hr+1)+' · колонки: ключ '+iKey+' · Озон '+iOz+' · ВБ '+iWb
  +(aliasWb? '  (паллета ВБ взята из «'+S(rows[hr][iWb])+'»)' : ''));
/* Страховка к фолбэку выше: если в колонке стоят сотни и тысячи — это размер КОНТЕЙНЕРА,
   а не вместимость паллеты, и залить его паллетой значит сломать отгрузку (одна «паллета»
   в тысячу штук увезла бы весь склад). Сравниваем медиану с паллетой Озона в том же файле. */
if(aliasWb){
  const pv=[],ov=[];
  for(let i=hr+1;i<rows.length;i++){ const a=num((rows[i]||[])[iWb]), b=num((rows[i]||[])[iOz]);
    if(a>0) pv.push(a); if(b>0) ov.push(b); }
  const med=a=>{ if(!a.length) return 0; const s=a.slice().sort((x,y)=>x-y); return s[Math.floor(s.length/2)]; };
  const mW=med(pv), mO=med(ov);
  if(mW > Math.max(400, mO*3)){
    console.error('\n⛔ «'+S(rows[hr][iWb])+'» похожа не на паллету, а на размер контейнера:');
    console.error('   медиана '+mW+' шт против '+mO+' шт у паллеты Озона. Ничего не записано.');
    console.error('   Пришлите файл с явной колонкой «Паллет Вб» либо правьте точечно:');
    console.error('   node scripts/update-pallets.cjs set <код1С> <палл_ВБ> <палл_Озон>');
    process.exit(1);
  }
  console.log('   проверка: медиана паллеты ВБ '+mW+' шт · Озона '+mO+' шт — на контейнер не похоже, берём');
}

const bySup={}; let taken=0, unknown=[], noQty=[];
for(let i=hr+1;i<rows.length;i++){
  const r=rows[i]; const k=code(r[iKey]);
  if(!k||!/^\d+$/.test(k)) continue;
  const oz=num(r[iOz]), w=num(r[iWb]);
  if(!supSet.has(k)){ if(oz||w) unknown.push(k); continue; }
  if(!oz && !w){ noQty.push(k); continue; }
  bySup[k]={wb:w||0, oz:oz||0};
  taken++;
}
// МЕРЖ, а не замена: продавец присылает файл частями (сначала общий, потом «дозаполненные»
// коды). Полная замена стёрла бы уже загруженные вместимости.
const prev=(RD.pallets&&RD.pallets.bySup)||{};
let updated=0, kept=0;
Object.keys(prev).forEach(k=>{ if(!bySup[k]){ bySup[k]=prev[k]; kept++; }
  else if(prev[k].wb!==bySup[k].wb||prev[k].oz!==bySup[k].oz) updated++; });
RD.pallets={date:dateArg, bySup};
fs.writeFileSync(path.join(OUT,'wb-data.js'),
  '// Автосгенерировано из выгрузки продавца. Обновляется целиком при новой загрузке.\n'
  +'const REAL_DATA = '+JSON.stringify(RD)+';\n');

console.log('\nВместимость паллеты на '+dateArg+': из файла '+taken+' позиций · было раньше и сохранено '+kept
  +' · изменено '+updated+' · ИТОГО в снимке '+Object.keys(bySup).length);
console.log('  без вместимости в файле (пропущено): '+noQty.length+(noQty.length?' · '+noQty.slice(0,12).join(', ')+(noQty.length>12?' …':''):''));
console.log('  кодов не из нашего каталога: '+unknown.length);
// сколько наших товаров осталось без паллеты — по ним подсорт не переведётся в паллеты
const missing=RD.catalog.filter(c=>{const s=S(c.supplierCode); return s && !bySup[s];});
const uniqMissing=[...new Set(missing.map(c=>S(c.supplierCode)))];
console.log('  БЕЗ вместимости паллеты в каталоге: '+uniqMissing.length+' кодов 1С');
const dif=Object.entries(bySup).filter(([,v])=>v.wb&&v.oz&&v.wb!==v.oz).length;
console.log('  вместимость ВБ ≠ Озон у '+dif+' позиций (у остальных совпадает)');
console.log('\nПримеры:');
Object.entries(bySup).slice(0,8).forEach(([k,v])=>console.log('   1С '+k+' · паллета ВБ '+v.wb+' · Озон '+v.oz+'  · '+(nameBySup[k]||'').slice(0,38)));
console.log('\nДальше: node scripts/encrypt.cjs <код>');
