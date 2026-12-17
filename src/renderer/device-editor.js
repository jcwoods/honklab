// Inspector editors for control devices (spec 4): signal phase table with
// timings, ring preview, left-turn modes, turn on red and validation;
// stop/yield settings per approach; flashing colors per approach;
// roundabouts (information only).

import { approachLabel, cycleLength, moveKey, shortName } from '../sim/devices/signal.js';
import { deviceExits, resetSignalPlan, signType, validateDevice } from '../sim/devices/devices.js';
import { TURN_ORDER } from '../sim/devices/junction.js';

export const TYPE_NAMES = {
  signal: 'Traffic signal', flashing: 'Flashing signal', stop: 'Stop sign', yield: 'Yield sign', roundabout: 'Roundabout',
};
const TURN_NAMES = { left: 'Left', through: 'Through', right: 'Right', uturn: 'U-turn' };
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const num = (v) => (Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '');

/** Names of the roads meeting at a junction, e.g. "Peachtree St & 10th St". */
export function junctionName(net, nodes) {
  const set = new Set(nodes);
  const names = [];
  for (const l of net.links) {
    if (!set.has(l.to) && !set.has(l.from)) continue;
    const e = net.edges[l.edge];
    const n = e.name ? shortName(e.name) : null;
    if (n && !names.includes(n)) names.push(n);
  }
  return names.length ? names.slice(0, 3).join(' & ') : 'unnamed junction';
}

/** Short title for lists and prompts. */
export function deviceTitle(net, dev) {
  return `${TYPE_NAMES[dev.type]} · ${junctionName(net, dev.nodes)}`;
}


export class DeviceEditor {
  /**
   * @param {HTMLElement} root
   * @param {{ cfg: any, getNet: () => any,
   *           onEdit: (dev: any, structural: boolean) => void,
   *           onDelete: (dev: any) => void }} opts
   */
  constructor(root, opts) {
    this.root = root;
    this.opts = opts;
    /** @type {any} */
    this.dev = null;
    this.liveState = null;
  }

  /** Show a device (or hide with null). */
  show(dev) {
    this.dev = dev ? structuredClone(dev) : null;
    this.root.hidden = !dev;
    if (dev) this.#render();
  }

  /** Update the live line and ring marker from the engine's signal state. */
  live(state) {
    this.liveState = state;
    if (!this.dev || this.dev.type !== 'signal') return;
    const el = this.root.querySelector('.dev-live');
    if (el) {
      el.textContent = !state ? 'Not running yet.'
        : state.interval === 'dark' ? 'Dark: the timing has no usable cycle (treated as an all-way stop).'
          : `Now: phase ${state.phase + 1}, ${state.interval === 'allRed' ? 'all-red' : state.interval}, ` +
            `${Math.ceil(state.remaining - 1e-6)} s to the next change${state.pending ? ' · new timing waits for the next cycle' : ''}`;
    }
    this.#drawRing();
  }

  // ---------------------------------------------------------------------------

  #render() {
    const d = this.dev;
    const net = this.opts.getNet();
    const head = `<h2>${TYPE_NAMES[d.type]}</h2><p class="dev-where">${esc(junctionName(net, d.nodes))}` +
      `${d.source === 'osm' ? ' <span class="muted">(from OpenStreetMap)</span>' : ''}</p>`;
    if (d.type === 'signal') this.root.innerHTML = head + this.#signalHtml(net);
    else if (d.type === 'flashing') this.root.innerHTML = head + this.#flashingHtml(net);
    else if (d.type === 'stop' || d.type === 'yield') this.root.innerHTML = head + this.#signHtml(net);
    else this.root.innerHTML = head + this.#roundaboutHtml();
    this.#wire();
    if (d.type === 'signal') this.live(this.liveState);
  }

  #errorsHtml(net) {
    const errs = validateDevice(net, this.opts.cfg, this.dev);
    return errs.length ? `<ul class="dev-errors">${errs.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : '';
  }

  #deleteHtml(label) {
    return `<button type="button" data-act="delete">Delete ${label}</button>`;
  }

  #signalHtml(net) {
    const d = this.dev;
    const p = d.plan;
    const exits = deviceExits(net, this.opts.cfg, d);
    const n = p.phases.length;
    const cols = (f) => p.phases.map((ph, i) => f(ph, i)).join('');
    let rows = '';
    for (const a of d.approaches) {
      const turns = TURN_ORDER.filter((t) => (exits.get(a) ?? []).some((x) => x.turn === t));
      if (turns.length === 0) continue;
      rows += `<tr class="appr"><td colspan="${n + 1}">${esc(approachLabel(net, a))}</td></tr>`;
      for (const t of turns) {
        const key = moveKey(a, t);
        const prot = (t === 'left' || t === 'uturn') && p.approaches[a]?.leftMode === 'protected';
        rows += `<tr><td class="mv">${TURN_NAMES[t]}${prot ? ' <span class="muted">(protected)</span>' : ''}</td>` +
          cols((ph, i) => `<td><input type="checkbox" data-mv="${key}" data-ph="${i}"${ph.movements.includes(key) ? ' checked' : ''} aria-label="${esc(approachLabel(net, a))} ${t} in phase ${i + 1}"></td>`) + '</tr>';
      }
    }
    const timing = (f, label) => `<tr class="tm"><td>${label}</td>` +
      cols((ph, i) => `<td><input type="number" step="0.5" data-ph="${i}" data-f="${f}" value="${num(ph[f])}" aria-label="Phase ${i + 1} ${label}"></td>`) + '</tr>';
    const apprRows = d.approaches.map((a) => {
      const s = p.approaches[a] ?? { turnOnRed: true, leftMode: 'permissive' };
      const hasLeft = (exits.get(a) ?? []).some((x) => x.turn === 'left' || x.turn === 'uturn');
      return `<tr><td>${esc(approachLabel(net, a))}</td>` +
        `<td>${hasLeft ? `<select data-left="${a}"><option value="permissive"${s.leftMode === 'permissive' ? ' selected' : ''}>permissive</option><option value="protected"${s.leftMode === 'protected' ? ' selected' : ''}>protected</option></select>` : '—'}</td>` +
        `<td><input type="checkbox" data-tor="${a}"${s.turnOnRed ? ' checked' : ''} aria-label="Turn on red allowed"></td></tr>`;
    }).join('');
    return `
      <p class="dev-live muted"></p>
      <div class="ring-wrap"><canvas class="ring" width="132" height="132"></canvas>
        <div class="ring-info">Cycle <b>${num(cycleLength(p))} s</b><br>${n} phase${n === 1 ? '' : 's'}</div></div>
      <table class="phase-table">
        <thead><tr><th>Movement</th>${cols((ph, i) => `<th>P${i + 1}</th>`)}</tr></thead>
        <tbody>${rows}
          ${timing('green', 'Green (s)')}${timing('yellow', 'Yellow (s)')}${timing('allRed', 'All-red (s)')}
          <tr class="tm"><td></td>${cols((ph, i) => `<td>${n > 1 ? `<button type="button" class="mini" data-delph="${i}" title="Remove phase ${i + 1}">✕</button>` : ''}</td>`)}</tr>
        </tbody>
      </table>
      <div class="rp-row"><button type="button" data-act="addph">Add phase</button></div>
      <h3>Approaches</h3>
      <table class="dev-table"><tr><th>Approach</th><th>Left turn</th><th title="Right turn on red (and left on red from a one-way onto a one-way) allowed">Turn on red</th></tr>${apprRows}</table>
      <div class="form">
        <label>Offset from the scenario start (s) <input type="number" step="1" data-act="offset" value="${num(p.offset)}"></label>
        <label class="row"><input type="checkbox" data-act="lor"${p.leftOnRed ? ' checked' : ''}> Left on red from a one-way onto a one-way (Georgia)</label>
      </div>
      ${this.#errorsHtml(net)}
      <div class="rp-row"><button type="button" data-act="reset">Reset to default phasing</button>${this.#deleteHtml('signal')}</div>
      <p class="muted">Timing changes apply at the start of the next cycle. Changing phases, left-turn modes or the device pauses the run; vehicles stay in place.</p>`;
  }

  #signHtml(net) {
    const d = this.dev;
    const allWay = d.approaches.every((a) => a.control === 'stop');
    const rows = d.approaches.map((a, i) => {
      const opt = (v, label) => `<option value="${v}"${a.control === v ? ' selected' : ''}>${label}</option>`;
      return `<tr><td>${esc(approachLabel(net, a.link))}</td>` +
        `<td><select data-ap="${i}" data-f="control">${opt('stop', 'Stop')}${opt('yield', 'Yield')}${opt('none', 'None')}</select></td>` +
        `<td><input type="number" min="0" step="0.5" data-ap="${i}" data-f="minStop" value="${num(a.minStop)}"${a.control === 'stop' ? '' : ' disabled'} aria-label="Minimum stop time"></td>` +
        `<td><input type="number" min="0" step="0.5" data-ap="${i}" data-f="startupGap" value="${num(a.startupGap)}"${a.control === 'stop' ? '' : ' disabled'} aria-label="Start-up gap"></td>` +
        `<td><input type="number" min="0" step="0.1" data-ap="${i}" data-f="criticalGap" value="${a.criticalGap === null ? '' : num(a.criticalGap)}" placeholder="auto"${a.control === 'yield' ? '' : ' disabled'} aria-label="Critical gap"></td></tr>`;
    }).join('');
    return `
      <p class="muted">${allWay ? 'All-way stop: first to stop goes first; together, the vehicle on the right.' : 'Approaches marked None have the right of way.'}</p>
      <table class="dev-table sign-table"><tr><th>Approach</th><th>Sign</th><th title="Minimum stop time">Min stop</th><th title="Start-up gap after the previous vehicle on this approach leaves">Start-up</th><th title="Critical gap; auto uses the section 6 values by turn">Gap</th></tr>${rows}</table>
      <p class="muted">Times in seconds. Min stop and start-up apply to stop signs, the critical gap to yield signs.</p>
      ${this.#errorsHtml(net)}
      <div class="rp-row">${this.#deleteHtml('sign')}</div>
      <p class="muted">Times apply from the next vehicle that arrives. Changing which approaches have a sign pauses the run; vehicles stay in place.</p>`;
  }

  #flashingHtml(net) {
    const rows = this.dev.approaches.map((a, i) => `<tr><td>${esc(approachLabel(net, a.link))}</td>` +
      `<td><select data-ap="${i}" data-f="color"><option value="red"${a.color === 'red' ? ' selected' : ''}>Flashing red (stop)</option>` +
      `<option value="yellow"${a.color === 'yellow' ? ' selected' : ''}>Flashing yellow (caution)</option></select></td></tr>`).join('');
    return `
      <table class="dev-table"><tr><th>Approach</th><th>Flashes</th></tr>${rows}</table>
      <div class="rp-row">${this.#deleteHtml('flashing signal')}</div>
      <p class="muted">Flashing red works as a stop sign; flashing yellow lets traffic proceed with caution (left turns still yield to oncoming traffic).</p>`;
  }

  #roundaboutHtml() {
    const gap = this.opts.cfg.intersection.roundaboutEntryCriticalGapSeconds;
    return `<p class="muted">${this.dev.mini ? 'Mini roundabout' : 'Roundabout'} from OpenStreetMap, ${this.dev.approaches.length} entries.
      Traffic circulates counter-clockwise; entering vehicles yield to circulating vehicles (critical gap ${gap} s).
      The ring comes from the map geometry, so it cannot be replaced or deleted.</p>`;
  }

  #wire() {
    const r = this.root;
    const d = this.dev;
    const edit = (fn, structural) => { fn(d); this.opts.onEdit(structuredClone(d), structural); };
    r.querySelector('[data-act="delete"]')?.addEventListener('click', () => this.opts.onDelete(d));
    if (d.type === 'signal') {
      const p = d.plan;
      for (const el of r.querySelectorAll('input[data-mv]')) {
        el.addEventListener('change', () => edit(() => {
          const ph = p.phases[Number(el.dataset.ph)];
          ph.movements = el.checked ? [...new Set([...ph.movements, el.dataset.mv])].sort() : ph.movements.filter((k) => k !== el.dataset.mv);
        }, true));
      }
      for (const el of r.querySelectorAll('input[data-f]')) {
        el.addEventListener('change', () => edit(() => { p.phases[Number(el.dataset.ph)][el.dataset.f] = Number(el.value); }, false));
      }
      for (const el of r.querySelectorAll('button[data-delph]')) {
        el.addEventListener('click', () => edit(() => { p.phases.splice(Number(el.dataset.delph), 1); }, true));
      }
      for (const el of r.querySelectorAll('select[data-left]')) {
        el.addEventListener('change', () => edit(() => { p.approaches[el.dataset.left].leftMode = el.value; }, true));
      }
      for (const el of r.querySelectorAll('input[data-tor]')) {
        el.addEventListener('change', () => edit(() => { p.approaches[el.dataset.tor].turnOnRed = el.checked; }, false));
      }
      r.querySelector('[data-act="addph"]').addEventListener('click', () => edit(() => {
        const sc = this.opts.cfg.signals;
        p.phases.push({ green: sc.greenSeconds, yellow: sc.yellowSecondsUpTo35Mph, allRed: sc.allRedSeconds, movements: [] });
      }, true));
      r.querySelector('[data-act="offset"]').addEventListener('change', (e) => edit(() => { p.offset = Number(/** @type {any} */ (e.target).value); }, false));
      r.querySelector('[data-act="lor"]').addEventListener('change', (e) => edit(() => { p.leftOnRed = /** @type {any} */ (e.target).checked; }, false));
      r.querySelector('[data-act="reset"]').addEventListener('click', () => {
        const fresh = resetSignalPlan(this.opts.getNet(), this.opts.cfg, d);
        this.opts.onEdit(fresh, true);
      });
      return;
    }
    for (const el of r.querySelectorAll('[data-ap]')) {
      el.addEventListener('change', () => {
        const a = d.approaches[Number(el.dataset.ap)];
        const f = el.dataset.f;
        if (f === 'control' || f === 'color') {
          edit(() => { a[f] = el.value; if (d.type !== 'flashing') d.type = signType(d); }, true);
        } else if (f === 'criticalGap') {
          edit(() => { a.criticalGap = el.value.trim() === '' ? null : Number(el.value); }, false);
        } else {
          edit(() => { a[f] = Number(el.value); }, false);
        }
      });
    }
  }

  /** Ring preview: the cycle as a donut, phase by phase, with the current time. */
  #drawRing() {
    const canvas = /** @type {HTMLCanvasElement | null} */ (this.root.querySelector('canvas.ring'));
    if (!canvas || !this.dev?.plan) return;
    const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
    const p = this.dev.plan;
    const total = cycleLength(p);
    const W = canvas.width;
    const c = W / 2;
    const R = W / 2 - 6;
    ctx.clearRect(0, 0, W, W);
    if (!(total > 0)) return;
    let t = 0;
    const ang = (x) => -Math.PI / 2 + (2 * Math.PI * x) / total;
    const arc = (from, to, color) => {
      if (to <= from) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = 14;
      ctx.beginPath();
      ctx.arc(c, c, R - 7, ang(from), ang(to));
      ctx.stroke();
    };
    ctx.font = '11px system-ui';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    p.phases.forEach((ph, i) => {
      const g = Math.max(0, ph.green); const y = Math.max(0, ph.yellow); const a = Math.max(0, ph.allRed);
      arc(t, t + g, '#2ecc71');
      arc(t + g, t + g + y, '#f1c40f');
      arc(t + g + y, t + g + y + a, '#e74c3c');
      const mid = ang(t + (g + y + a) / 2);
      ctx.fillStyle = '#e3e5e8';
      ctx.fillText(`P${i + 1}`, c + Math.cos(mid) * (R - 30), c + Math.sin(mid) * (R - 30));
      t += g + y + a;
    });
    const s = this.liveState;
    if (s && s.phase >= 0 && s.cycleLength > 0 && !s.pending) {
      // Position in the cycle from phase, interval and time remaining.
      let x = 0;
      for (let i = 0; i < s.phase; i++) x += p.phases[i].green + p.phases[i].yellow + p.phases[i].allRed;
      const ph = p.phases[s.phase];
      if (ph) {
        const len = s.interval === 'green' ? ph.green : s.interval === 'yellow' ? ph.yellow : ph.allRed;
        x += (s.interval === 'green' ? 0 : s.interval === 'yellow' ? ph.green : ph.green + ph.yellow) + (len - s.remaining);
        const a = ang(x);
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(c + Math.cos(a) * (R - 18), c + Math.sin(a) * (R - 18));
        ctx.lineTo(c + Math.cos(a) * (R + 4), c + Math.sin(a) * (R + 4));
        ctx.stroke();
      }
    }
  }
}

