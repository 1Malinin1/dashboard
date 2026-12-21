'use strict';
const assert = require('node:assert/strict');
const {create,warehouseStock,shipmentStock,sourcesFor} = require('../../calc/resupply.js');

// Первые пять срочных кодов и 14 паллет шестого дают 19.
// Только сочетание с кодами из следующей группы проходит порог 20.
function checkRouteRegroup(){
  // В одной ведомости есть розница, назначенные контейнеры и недействующие склады.
  const mixed={'FBS':480,'Склад ШЛП':264,'Склад Евросиб':755,'Склад ОЗОН ЦФО':400,
    'Склад ОЗОН СФО':300,'РВБ Клин':600,'СХ Солнечногорск':100,'РЦ Солнечногорский':50};
  const stock=warehouseStock(mixed,'2026-12-16');
  assert.deepEqual(sourcesFor('2026-12-16'),['shlp','nsk1']);
  assert.equal(stock.wbFree,744);
  assert.equal(stock.ozFree,744);
  assert.equal(stock.available,744);
  assert.equal(stock.q.ozsfo,300);
  assert.equal(stock.q.ozcfo,400);
  assert.equal(stock.q.retail,755);
  assert.equal(warehouseStock(mixed,'2026-12-15').wbFree,700);
  assert.equal(warehouseStock(mixed,'2026-12-15').ozFree,100);
  // Намеренно противоречивый срез. Свободный остаток не может вырасти из-за отрицательного резерва.
  const date='2026-12-21', free={'Склад FBS':240,'Склад ШЛП':6,'Склад Евросиб':125,'Ozon ЦФО':40};
  const held={'Склад FBS':10,'Склад ШЛП':-6};
  const rd={warehouse:{date,bySup:{A:{wh:free}}},whHistory:{[date]:{reserve:{A:{wh:held}}}}};
  const checked=shipmentStock(rd,'A');
  assert.equal(checked.available,240);
  assert.equal(checked.issues[0].excluded,6);
  assert.equal(checked.sourceFree.shlp,0);
  assert.equal(checked.sourceFree.nsk1,240);
  assert.equal(free['Склад ШЛП'],6);
  held['Склад ШЛП']=-2;
  assert.equal(shipmentStock(rd,'A').sourceFree.shlp,4);
  held['Склад ШЛП']=-10;
  assert.equal(shipmentStock(rd,'A').sourceFree.shlp,0);
  held['Склад FBS']=-24;
  assert.equal(shipmentStock(rd,'A').available,216);
  rd.warehouse.date='2026-12-22';
  assert.equal(shipmentStock(rd,'A').available,246,'Чужая дата резерва');
  assert.equal(shipmentStock(rd,'A').issues.length,0);
  for(const extra of [0, 9, 10]){
    const rows=[1,1,1,1,1,14,4,2,1].map((base,i)=>{
      const free=i===5?extra:0;
      const pal={shlp:base,nsk1:0};
      const d={pal,days:i,need:base,ship:base,spd:1,cov:i,roll:0,topUp:0};
      return {sup:String(i),palOz:1,D:{oKzn:d},pool:{...pal,shlp:free},
        sourceFree:{shlp:base+free},hold:{shlp:0}};
    });
    const plan=[];
    create({}).topUpTrucks(rows,['oKzn'],plan);
    const route=plan[0];
    assert.equal(route.trucks.length,extra===10?1:0);
    if(extra===10){
      assert.equal(route.trucks[0].base,23);
      assert.equal(route.trucks[0].pallets,33);
      assert.equal(route.trucks[0].items.length,6);
      assert.equal(route.droppedPallets,3);
    }
    for(const r of rows){
      assert.equal(r.pool.shlp+r.D.oKzn.ship,r.sourceFree.shlp);
      assert.equal(r.hold.shlp,r.D.oKzn.roll);
    }
  }
}
module.exports={checkRouteRegroup};
if(require.main===module) checkRouteRegroup();
