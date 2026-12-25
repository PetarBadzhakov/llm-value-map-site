// SPDX-License-Identifier: AGPL-3.0-or-later
// The price axis and the ground between the pins. No imports: the page
// imports this, and tests can import it directly in Node.
//
// Price axis: half real log spacing, half "room where the models are".
// The order and the labels stay true; distances do not. `fx` maps
// log2(cost) to the axis (0..10), `inv` maps back.
// Ground: the height (value for money, 0..1) at axis position `u` and
// score `y`. At a pin it equals the pin's value from the analysis;
// between pins it follows the value envelope (see makeValue) with the
// ground pressed down near pins, as in the sketch.

// The value envelope, as in the sketch: H(W) = max(score - W*x) over
// rows with at least half the best score, W from 1 to 6 in 100 steps.
// The value at (x, y) is 10 / (10 + loss), loss being the distance of
// (x, y) below that envelope, plus a penalty below half the best score.
// `best(x)` is the envelope at a price, the slow part; `at` does the rest.
export function makeValue(X, score) {
  const half = 0.5 * Math.max(...score);
  const W = Array.from({ length: 100 }, (_, i) => 1 + 5 * i / 99);
  const H = W.map(w => Math.max(...score.map((v, i) => v >= half ? v - w * X[i] : -1e9)));
  return {
    best: x => W.reduce((d, w, k) => Math.min(d, H[k] + w * x), 1e9),
    at: (best, y) => 10 / (10 + Math.max(0, best - y) + 4 * Math.max(0, half - y)),
  };
}

export const WIDE = 10;
const FADE = 0.3;                                   // the ground falls to 0 this close to either end of the axis
const USUAL = [Math.log2(0.02), Math.log2(50)];     // the axis runs from $0.02 to $50 unless a pin needs more

// `seen` is [log2(cost), score] per pin. An end moves out, a quarter
// doubling at a time, until every pin stands clear of the fade.
export function makePriceAxis(seen, mix = 0.55) {
  if (!seen.length) throw new Error('makePriceAxis: at least one pin is required');
  const first = Math.min(...seen.map(p => p[0])), last = Math.max(...seen.map(p => p[0]));
  let [a, b] = USUAL, axis;
  for (;;) {
    axis = axisOver(a, b, seen, mix);
    const low = first < a || axis.fx(first) < FADE, high = last > b || axis.fx(last) > WIDE - FADE;
    if (!low && !high) return axis;
    if (low) a -= 0.25;
    if (high) b += 0.25;
  }
}

function axisOver(XA, XB, seen, mix) {
  const N = 600;
  const crowd = Array.from({ length: N + 1 }, (_, i) => {
    const x = XA + (XB - XA) * i / N;
    return seen.reduce((a, p) => a + 1 / (1 + Math.exp(-(x - p[0]) / 0.45)), 0);
  });
  const table = crowd.map((c, i) => WIDE * ((1 - mix) * i / N + mix * (c - crowd[0]) / (crowd[N] - crowd[0])));
  const fx = x => {
    const t = Math.min(N - 1e-9, Math.max(0, (x - XA) / (XB - XA) * N));
    const i = t | 0;
    return table[i] + (table[i + 1] - table[i]) * (t - i);
  };
  const inv = u => {
    let a = 0, b = N;
    while (b - a > 1) {
      const m = (a + b) >> 1;
      if (table[m] <= u) a = m; else b = m;
    }
    return XA + (XB - XA) * (a + (u - table[a]) / (table[b] - table[a])) / N;
  };
  return { fx, inv, XA, XB, WIDE };
}

// Round prices for the axis labels and the floor lines, inside the axis.
export function priceTicks(axis) {
  const out = [];
  for (let e = Math.floor(axis.XA * Math.log10(2)); e <= axis.XB * Math.log10(2); e++) {
    for (const m of [1, 2, 5]) {
      const c = Number(`${m}e${e}`), x = Math.log2(c);
      if (x >= axis.XA - 1e-9 && x <= axis.XB + 1e-9) out.push(c);
    }
  }
  return out;
}

const step = t => {
  t = Math.min(1, Math.max(0, t));
  return t * t * (3 - 2 * t);
};
const edge = (v, [a, b], l, r) => step((v - a) / l) * step((b - v) / r);

// Everything the map needs from an analysis: X[i] = log2(cost), U[i] =
// its place on the price axis, the score range [YA, YB] all lenses
// share, and ground(lens key) -> height(u, y).
export function makeField(D) {
  const X = D.rows.map(r => Math.log2(r.cost));
  const seen = D.lens_order.flatMap(k => D.lenses[k].pins.map(r => [X[r], D.lenses[k].score[r]]));
  const axis = makePriceAxis(seen), U = X.map(axis.fx);
  const ys = seen.map(p => p[1]);
  const YA = Math.floor((Math.min(...ys) - 2) / 5) * 5, YB = Math.ceil((Math.max(...ys) + 4) / 5) * 5;
  const ground = k => makeTerrain({ axis, U, score: D.lenses[k].score, pins: D.lenses[k].pins,
    value: makeValue(X, D.lenses[k].score), YA, YB });
  return { X, U, axis, YA, YB, ground };
}

// Only pins raise the ground. A pin's two bumps are products of a part
// that depends on u and one that depends on y, so each part is worked
// out once per grid column and once per grid row, not in every cell.
function makeTerrain({ axis, U, score, pins, value, YA, YB }) {
  const bell = (d, w) => Math.exp(-0.5 * (d / w) ** 2);
  const once = make => { const m = new Map(); return v => { let r = m.get(v); if (!r) m.set(v, r = make(v)); return r; }; };
  const column = once(u => ({ best: value.best(axis.inv(u)), fade: edge(u, [0, WIDE], FADE, FADE),
    near: pins.map(i => bell(u - U[i], 0.6)), far: pins.map(i => bell(u - U[i], 1.8)) }));
  const line = once(y => ({ fade: edge(y, [YA, YB], 2, 3),
    near: pins.map(i => bell(y - score[i], 4.5)), far: pins.map(i => bell(y - score[i], 12)) }));
  return (u, y) => {
    const a = column(u), b = line(y);
    let c = 1, far = 1;
    for (let i = 0; i < pins.length; i++) {
      c *= 1 - a.near[i] * b.near[i];
      far *= 1 - a.far[i] * b.far[i];
    }
    const v = value.at(a.best, y);
    return (v * (1 - c) + c * 0.35 * Math.min(v, 0.4) * (1 - far)) * a.fade * b.fade;
  };
}
