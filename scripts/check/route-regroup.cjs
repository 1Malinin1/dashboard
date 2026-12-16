'use strict';
const assert = require('node:assert/strict');
const {create,warehouseStock,sourcesFor} = require('../../calc/resupply.js');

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
