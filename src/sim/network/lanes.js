// Lane use (spec 6, "Lane changing"): which turns each lane of a link may
// make at its end, and which lane of the next link each lane leads to.
// Lanes are numbered from the right: lane 0 is the right-most lane.
//
// With `turn:lanes` the tag decides. Without it the right lane serves right
// turns and the left lane serves left turns (and U-turns); through traffic
// may use every lane. A turn is only allowed from as many lanes as its
// target road has lanes, so two lanes never feed the same lane.

const TAG_TURN = {
  left: 'left', slight_left: 'left', sharp_left: 'left',
  right: 'right', slight_right: 'right', sharp_right: 'right',
  through: 'through', reverse: 'uturn', none: 'through',
  merge_to_left: 'through', merge_to_right: 'through',
};

/**
 * Lane turn type of each movement: its own turn, except that where a link
 * has only one way on (a bend at a joint, a merge), it counts as through.
 * @param {any} net
 * @returns {string[]} indexed by movement id
 */
export function laneTurns(net) {
  const byFrom = new Map();
  for (const m of net.movements) {
    if (!byFrom.has(m.from)) byFrom.set(m.from, []);
    byFrom.get(m.from).push(m);
  }
  const out = net.movements.map((m) => m.turn);
  for (const ms of byFrom.values()) {
    const real = ms.filter((m) => m.turn !== 'uturn');
    if (real.length === 1) out[real[0].id] = 'through';
  }
  return out;
}

/**
 * Turns allowed from each lane of each link.
 * @param {any} net
 * @param {string[]} [turnsByMove]  From laneTurns.
 * @returns {Set<string>[][]} [link][lane] (lane 0 = right-most)
 */
export function laneUse(net, turnsByMove = laneTurns(net)) {
  const avail = net.links.map(() => new Set());
  for (const m of net.movements) avail[m.from].add(turnsByMove[m.id]);
  return net.links.map((L) => {
    const n = Math.max(1, L.lanes);
    const A = avail[L.id];
    if (A.size === 0) return Array.from({ length: n }, () => new Set());
    let use = null;
    if (Array.isArray(L.turnLanes) && L.turnLanes.length === n) {
      // OSM lists lanes left to right.
      use = [...L.turnLanes].reverse().map((tags) => new Set(tags.map((t) => TAG_TURN[t] ?? 'through').filter((t) => A.has(t))));
      const tagged = use;
      // A tag that misses a movement, or leaves a lane with nothing to do, is not used.
      if ([...A].some((t) => !tagged.some((x) => x.has(t))) || tagged.some((x) => x.size === 0)) use = null;
    }
    if (!use) use = defaultUse(n, A);
    return use;
  });
}

function defaultUse(n, A) {
  if (n === 1) return [new Set(A)];
  const use = [];
  for (let i = 0; i < n; i++) {
    const s = new Set();
    if (A.has('through')) s.add('through');
    if (i === n - 1) { if (A.has('left')) s.add('left'); if (A.has('uturn')) s.add('uturn'); }
    if (i === 0 && A.has('right')) s.add('right');
    use.push(s);
  }
  // Lanes with nothing to do (no through movement): serve the nearer side.
  for (let i = 0; i < n; i++) {
    if (use[i].size > 0) continue;
    const leftSide = ['left', 'uturn'].filter((t) => A.has(t));
    const rightSide = A.has('right') ? ['right'] : [];
    const pick = i >= n / 2 ? (leftSide.length ? leftSide : rightSide) : (rightSide.length ? rightSide : leftSide);
    for (const t of pick) use[i].add(t);
  }
  return use;
}

/**
 * For each movement, the lane of the next link that each lane leads to, or
 * -1 where the lane does not serve the movement (a turn lane for another
 * direction, or a lane that ends: its vehicles must change lanes first).
 * @param {any} net
 * @param {Set<string>[][]} use  From laneUse.
 * @param {string[]} [turnsByMove]  From laneTurns.
 * @returns {Int16Array[]} indexed by movement id
 */
export function laneMaps(net, use, turnsByMove = laneTurns(net)) {
  return net.movements.map((m) => {
    const from = net.links[m.from];
    const to = net.links[m.to];
    const n = Math.max(1, from.lanes);
    const k = Math.max(1, to.lanes);
    const t = turnsByMove[m.id];
    const map = new Int16Array(n).fill(-1);
    const lanes = [];
    for (let i = 0; i < n; i++) if (use[m.from][i].has(t)) lanes.push(i);
    if (t === 'left' || t === 'uturn') {
      // From the left-most lane into the left-most lane.
      lanes.reverse().forEach((i, j) => { if (j < k) map[i] = k - 1 - j; });
    } else {
      lanes.forEach((i, j) => { if (j < k) map[i] = j; });
    }
    return map;
  });
}

/**
 * Lanes of the next link each lane may enter on a through movement into a
 * wider road: the outer lanes of the movement also reach the added lanes
 * (a driver picks the lane it needs there). Turns end in the nearest lane.
 * @param {any} net
 * @param {Int16Array[]} maps  From laneMaps.
 * @param {string[]} [turnsByMove]  From laneTurns.
 * @returns {{lo: Int16Array, hi: Int16Array}[]} indexed by movement id; -1 where the lane does not serve it.
 */
export function laneSpans(net, maps, turnsByMove = laneTurns(net)) {
  return net.movements.map((m) => {
    const map = maps[m.id];
    const lo = Int16Array.from(map);
    const hi = Int16Array.from(map);
    if (turnsByMove[m.id] === 'through') {
      const k = Math.max(1, net.links[m.to].lanes);
      let first = -1;
      let last = -1;
      for (let i = 0; i < map.length; i++) {
        if (map[i] < 0) continue;
        if (first < 0 || map[i] < map[first]) first = i;
        if (last < 0 || map[i] > map[last]) last = i;
      }
      if (first >= 0) { lo[first] = 0; hi[last] = k - 1; }
    }
    return { lo, hi };
  });
}
