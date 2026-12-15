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

function group(id) {
  if (id === 'tiny-steps' || id === 'glide') return 'travel';
  if (['snack', 'nose-cross-step', 'tantrum-roll'].includes(id)) return 'show';
  if (id === 'tail-wait' || id === 'tail-nap') return 'nap';
  return 'expression';
}

function makeRoamer(random = Math.random) {
  let source, deck = [], last;
  const ranges = {
    start: [6, 10], manual: [12, 18], expression: [8, 12], travel: [8, 13],
    show: [14, 20], nap: [17, 24],
  };
  function delay(type = 'expression') {
    const [min, max] = ranges[type] || ranges[group(type)];
    return min * 1000 + Math.floor((max - min) * 1000 * random());
  }
  function refill(animations) {
    const pool = catalogFor(animations, false).filter(a => a.id !== 'idle');
    for (let i = pool.length - 1; i > 0; --i) {
      const j = Math.floor(random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    // Find a whole round up front so the final two cards cannot both be
    // performances or trips. The two walks share a group but keep directions.
    const order = [];
    function arrange(remaining) {
      if (!remaining.length) return true;
      const previous = order.at(-1)?.id ?? last;
      for (const action of remaining) {
        const kind = group(action.id);
        if (!order.length && (kind === 'show' || action.id === 'glide')) continue;
        if (kind === 'nap' && remaining.length > 3) continue;
        if (previous && (previous === action.id ||
            (kind === group(previous) && kind !== 'expression'))) continue;
        order.push(action);
        if (arrange(remaining.filter(x => x !== action))) return true;
        order.pop();
      }
      return false;
    }
    return arrange(pool) ? order : pool;
  }
  function next(animations, bounds, area, canNap = true, canPeek = true) {
    if (animations !== source || !deck.length) {
      source = animations;
      deck = refill(animations);
    }
    const ready = a => (canNap || group(a.id) !== 'nap') && (canPeek || a.id !== 'sneaky-peek');
    const spaced = a => !last || (a.id !== last && (group(a.id) !== group(last) || group(last) === 'expression'));
    let index = deck.findIndex(a => ready(a) && spaced(a));
    if (index < 0) index = deck.findIndex(ready);
    if (index < 0) return;
    const chosen = deck[index];
    if (chosen.direction && space(bounds, area, chosen.direction) < 24) {
      const other = deck.findIndex(a => a.direction === -chosen.direction);
      if (other >= 0) index = other;
    }
    const action = deck.splice(index, 1)[0];
    last = action.id;
    return { ...action, automatic: true };
  }
  function interacted(id, direction) {
    if (id === 'idle') return;
    last = id;
    // A manual trick or a real hover counts for this round.
    const i = deck.findIndex(a => a.id === id && a.direction === direction);
    if (i >= 0) deck.splice(i, 1);
  }
  return { next, delay, interacted };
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
