const assert = require('node:assert/strict');
const test = require('node:test');
const { fitFrame, animationFrame, planPlayback } = require('../app/playback.js');

test('rectangular art is centered in the canvas at its original ratio', () => {
  const wide = fitFrame(160, 96, 384, 384);
  const tall = fitFrame(96, 160, 384, 384);
  assert.ok(Math.abs(wide.w / wide.h - 160 / 96) < 0.00001);
  assert.ok(Math.abs(tall.w / tall.h - 96 / 160) < 0.00001);
  assert.equal(wide.x, 0);
  assert.equal(tall.y, 0);
  assert.equal(2 * wide.y + wide.h, 384);
  assert.equal(2 * tall.x + tall.w, 384);
});

test('a run always completes the last stride, then the main process can return it to idle', () => {
  const cycle = 560;
  const item = { cycle, frameDurationsMs: [100,90,90,100,90,90], loop: true };
  const plan = planPlayback('tiny-steps', item);
  assert.deepEqual(plan, { duration: 2240, repeatFrames: true });
  assert.equal(animationFrame(item, plan.duration - 1, true), item.frameDurationsMs.length - 1);
  assert.equal(animationFrame(item, plan.duration, true), 0);
});

test('a glide stays on its final frame until the window lands', () => {
  const item = { cycle: 3000, frameDurationsMs: Array(12).fill(250), loop: true };
  assert.deepEqual(planPlayback('glide', item), { duration: 3000, repeatFrames: false });
  assert.equal(animationFrame(item, 3500, false), 11);
});

const { makeRoamer, catalogFor, planTravel } = require('../app/roaming.cjs');
const { place, square, canvasPoint } = require('../app/geometry.cjs');
const area = { x: -1920, y: -200, width: 1920, height: 1040 };
const full = Object.fromEntries(['idle','tiny-steps','act-cute','glide','tail-nap','tail-wait','sneaky-peek','snack','nose-cross-step','tantrum-roll'].map(k => [k, {}]));

test('the menu exposes both directions and only the full nap with a legacy fallback', () => {
  const all = catalogFor(full, true);
  assert.deepEqual(all.filter(a => a.direction).map(a => a.direction), [-1,1]);
  assert.deepEqual(all.filter(a => a.id.startsWith('tail-')).map(a => a.id), ['tail-wait']);
  assert.equal(catalogFor({ 'tail-nap': {} }, false)[0].id, 'tail-nap');
  for (const id of ['tail-nap','tail-wait','snack','nose-cross-step']) {
    assert.deepEqual(planPlayback(id, {loop:true,frameDurationsMs:[80,90,100]}), {duration:270,repeatFrames:false});
  }
});

test('each shuffle covers all available actions, including both walks, even with constant RNG', () => {
  const key = a => a.id + (a.direction ?? '');
  const expected = ['tiny-steps-1','tiny-steps1','act-cute','glide','snack','tantrum-roll','nose-cross-step','tail-wait','sneaky-peek'].sort();
  for (const value of [0, 0.5, 0.999]) {
    const roamer = makeRoamer(() => value);
    const start = square({ x: -183, y: 0 }, 176, area);
    for (let i=0;i<30;i++) {
      const run = Array.from({ length:expected.length }, () => key(roamer.next(full, start, area)));
      assert.deepEqual(run.sort(), expected);
    }
    assert.ok(roamer.delay() >= 8000 && roamer.delay() < 12000);
    roamer.next(full,start,area);
    assert.equal(roamer.next({ idle:{}, 'tail-nap':{} },start,area).id,'tail-nap');
  }
});

test('opposite travel and glides stay inside a non-primary work area', () => {
  for (const size of [128,176,224]) {
    const bounds = square({ x:-900, y:40 },size,area);
    for (const direction of [-1,1]) {
      const t = planTravel({ id:'tiny-steps', bounds, area, direction, facing:'right' });
      assert.equal(t.endX,bounds.x + 94 * direction);
      assert.equal(t.endY,bounds.y);
      assert.equal(t.flip,direction === -1);
    }
    for (const x of [-1920,-1200,-size]) for (const y of [-200,200,840-size]) {
      const b = square({x,y},size,area);
      for (const value of [0,0.95]) {
        const t = planTravel({ id:'glide', automatic:true,bounds:b, area }, () => value);
        assert.ok(t.endX >= area.x && t.endX + size <= 0 && t.endY >= area.y && t.endY+size <=840);
        assert.notEqual(t.endY,y);
        assert.equal(t.flip,false);
      }
    }
  }
});

test('move calls never recycle a rounded or stretched OS window size', () => {
  for (const size of [128,176,224]) {
    let last = { x:-1800,y:0,width:size,height:size };
    const win = {
      getBounds: () => ({ ...last,width:last.width+2,height:last.height-1 }),
      setBounds(b) { assert.equal(b.width,size); assert.equal(b.height,size); last=b; },
    };
    for(let i=0;i<500;i++) place(win,{x:-1800+i,y:150},size,area);
    assert.deepEqual(last,{x:-1301,y:150,width:size,height:size});
    const bigger={x:50,y:10,width:size+40,height:size+20};
    assert.deepEqual(canvasPoint({x:70,y:20},bigger,size),{x:0,y:0});
  }
});

test('walks actually travel in both directions each round after landing near an edge', () => {
  let seed = 1216324219;
  const random = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
  for (const size of [176,128,224]) {
    const roamer = makeRoamer(random);
    let b = square({x:-size-20, y:0}, size, area);
    for (let round=0;round<500;round++) {
      const directions = [];
      for (let j=0;j<9;j++) {
        const action = roamer.next(full, b, area);
        if (!action.direction && action.id !== 'glide') continue;
        const t = planTravel({...action, bounds:b, area}, random);
        if (action.direction) directions.push(Math.sign(t.endX-b.x));
        b = square({x:t.endX,y:t.endY},size,area);
      }
      assert.deepEqual(directions.sort(), [-1,1]);
    }
  }
});

test('fractional DPI keeps both native edges on pixels without losing fine travel', () => {
  for (const scaleFactor of [1,1.25,1.5,1.75,2,2.25,2.5,3]) for (const size of [128,176,224]) {
    const display = {scaleFactor,bounds:{x:-1920,y:-200}};
    const work = {...area,x:-1917,width:1913,height:1039};
    let b = {x:0,y:0};
    const win = { getBounds:()=>b, setBounds:next=>{b=next;} };
    for (let i=0;i<2000;i++) {
      const pos = square({x:work.x+i,y:work.y+i},size,work);
      const offset=place(win,pos,size,work,display);
      for(const key of ['x','y']) {
        assert.equal(b[key]+offset[key],pos[key]);
        const px = (b[key]-display.bounds[key])*scaleFactor;
        assert(Number.isInteger(px) && Number.isInteger(px+size*scaleFactor));
        assert(Math.abs(offset[key])<=3);
      }
      assert.deepEqual(square(b,size,work),b);
    }
  }
});

test('a quiet opening, spaced performances, and a late finite nap survive reshuffles', () => {
  let seed = 43;
  const rnd = () => ((seed = (Math.imul(1664525,seed)+1013904223) >>> 0) / 4294967296);
  const group = id => ['tiny-steps','glide'].includes(id) ? 'travel' :
    ['snack','tantrum-roll','nose-cross-step'].includes(id) ? 'show' : id;
  const legacy = {...full};
  delete legacy['nose-cross-step'];
  delete legacy['tail-wait'];
  for (const pack of [full,legacy]) {
    const rover = makeRoamer(rnd);
    const count = catalogFor(pack,true).length - 1;
    let last;
    for (let k=0;k<300;k++) {
      const round=[];
      for (let i=0;i<count;i++) {
        const { id } = rover.next(pack, square({x:-320,y:20},128,area), area);
        if (!i) assert(['tiny-steps','sneaky-peek','act-cute'].includes(id));
        if (id.startsWith('tail-')) assert(i >= count-3);
        assert.notEqual(group(id),group(last));
        round.push(id);
        last=id;
      }
      assert.deepEqual(round.sort(),catalogFor(pack,true).slice(1).map(x=>x.id).sort());
    }
  }
});

test('rest is deferred during interaction and never lost, manual tricks count in the round', () => {
  const b=square({x:-500,y:10},128,area);
  const rover=makeRoamer(()=>0.3);
  rover.next(full,b,area,false);
  rover.interacted('snack');
  for(let i=0;i<6;i++) {
    const {id}=rover.next(full,b,area,false);
    assert(!['snack','tail-nap','tail-wait'].includes(id));
  }
  assert.equal(rover.next(full,b,area,false),undefined);
  assert.equal(rover.next(full,b,area,true).id,'tail-wait');
  for (const [id,low,high] of [['start',6,10],['manual',12,18],['sneaky-peek',8,12],
    ['tiny-steps',8,13],['glide',8,13],['snack',14,20],['nose-cross-step',14,20],
    ['tantrum-roll',14,20],['tail-wait',17,24],['tail-nap',17,24]]) {
    for (const value of [0,0.99999]) {
      const wait=makeRoamer(()=>value).delay(id);
      assert(wait>=low*1000 && wait<high*1000);
    }
  }
});

test('a real hover and scheduled peek share a cooldown, without dropping a card', () => {
  const b=square({x:-500,y:10},128,area);
  const rover=makeRoamer(()=>0.13);
  rover.interacted('sneaky-peek');
  for(let i=0;i<8;i++) assert.notEqual(rover.next(full,b,area,true,false).id,'sneaky-peek');
  assert.equal(rover.next(full,b,area,true,false),undefined);
  assert.equal(rover.next(full,b,area,true,true).id,'sneaky-peek');
});
