'use strict';
const assert = require('node:assert/strict');
const {create} = require('../../calc/resupply.js');

// Первые пять срочных кодов и 14 паллет шестого дают 19.
// Только сочетание с кодами из следующей группы проходит порог 20.
function checkRouteRegroup(){
  for(const extra of [0, 9, 10]){
    const rows=[1,1,1,1,1,14,4,2,1].map((base,i)=>{
      const free=i===5?extra:0;
      const pal={klin:base,nsk1:0,nsk2:0,msk:0};
      const d={pal,days:i,need:base,ship:base,spd:1,cov:i,roll:0,topUp:0};
      return {sup:String(i),palOz:1,D:{oKzn:d},pool:{...pal,klin:free},
        sourceFree:{klin:base+free},hold:{klin:0}};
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
      assert.equal(r.pool.klin+r.D.oKzn.ship,r.sourceFree.klin);
      assert.equal(r.hold.klin,r.D.oKzn.roll);
    }
  }
}
module.exports={checkRouteRegroup};
if(require.main===module) checkRouteRegroup();
