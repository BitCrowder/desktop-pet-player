// Only list actions that the active pack actually provides. The optional
// tail-wait sheet already contains the entire shorter tail-nap sequence.
function catalogFor(animations, momonga) {
  if (!animations) return [];
  const rest = animations['tail-wait'] ? 'tail-wait' : 'tail-nap';
  return [
    { id: 'idle', label: '待机眨眼' },
    { id: 'tiny-steps', direction: -1, label: '向左散步' },
    { id: 'tiny-steps', direction: 1, label: '向右散步' },
    { id: 'glide', label: '滑翔' },
    { id: 'act-cute', label: '捧脸装可爱' },
    { id: rest, label: '抱尾巴小睡' },
    { id: 'snack', label: momonga ? '小球杂耍' : '喂点心' },
    { id: 'tantrum-roll', label: '耍赖打滚' },
    { id: 'sneaky-peek', label: '探头偷看' },
    { id: 'nose-cross-step', label: '捂鼻跨步' },
  ].filter(action => animations[action.id]);
}

function makeRoamer(random = Math.random) {
  let source, deck = [], last;
  function next(animations, bounds, area) {
    if (animations !== source || !deck.length) {
      source = animations;
      // Idle plays between every two draws. Give each other action one turn.
      deck = catalogFor(animations, false).filter(a => a.id !== 'idle');
      for (let i = deck.length - 1; i > 0; --i) {
        const j = Math.floor(random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
    }
    const feasible = a => !a.direction || space(bounds, area, a.direction) >= 24;
    let index = deck.findIndex(a => feasible(a) && a.id !== last);
    if (index < 0) index = deck.findIndex(feasible);
    if (index < 0) index = 0;
    const action = deck.splice(index, 1)[0];
    if (!action) return;
    last = action.id;
    return { ...action, automatic: true };
  }
  return { next, delay: () => 4500 + Math.floor(4500 * random()) };
}

function space(bounds, area, sign) {
  return Math.max(0, sign < 0 ? bounds.x - area.x :
    area.x + area.width - bounds.x - bounds.width);
}

function planTravel({ id, direction, automatic = false, facing, bounds, area }, random = Math.random) {
  const glide = id === 'glide';
  const left = space(bounds, area, -1);
  const right = space(bounds, area, 1);
  let sign = direction || (left > right ? -1 : 1);
  if (automatic && glide && Math.min(left, right) > 160) sign = random() < 0.5 ? -1 : 1;
  if (automatic && space(bounds, area, sign) < 24) sign = -sign;
  const distance = automatic ? Math.round(glide ? 170 + 230 * random() : 86 + 112 * random()) : glide ? 126 : 94;
  // Leave room for the next step in either direction. Otherwise an automatic
  // glide can pin the pet to the edge and reverse the last walk of the round.
  const margin = automatic && glide ? Math.min(72, Math.floor((left + right) / 3)) : 0;
  const available = Math.max(0, space(bounds, area, sign) - margin);
  const endX = bounds.x + sign * Math.min(distance, available);
  // A wandering glide can cross between heights. Walks and manual glides stay
  // level. No second vertical arch on top of the lift in the artwork.
  let endY = bounds.y;
  if (automatic && glide) {
    const bottom = Math.max(area.y, area.y + area.height - bounds.height);
    const amount = Math.round(60 + random() * 140);
    let dy = random() < 0.5 ? -amount : amount;
    if (bounds.y + dy < area.y || bounds.y + dy > bottom) dy = -dy;
    endY = Math.max(area.y, Math.min(bottom, bounds.y + dy));
  }
  const orientation = facing ?? (glide ? 'front' : 'left');
  const flip = orientation !== 'front' && (orientation === 'left' ? sign > 0 : sign < 0);
  return { endX, endY, flip };
}
module.exports = { catalogFor, makeRoamer, planTravel };
