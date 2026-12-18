// Vehicle mix editor (spec 5): a number field and a slider per vehicle
// type (0–100 % in 0.1 % steps), a running total that must be exactly
// 100 %, a Normalize button, and optionally "Reset to scenario default".

import { mixIsValid, mixTotal, normalizeMix, roundTenth } from '../shared/mix.js';

export class MixEditor {
  /**
   * @param {HTMLElement} root
   * @param {{ types: Record<string, {label: string}>, onChange: (mix: Record<string, number>) => void,
   *           getDefault?: () => Record<string, number> }} opts
   *   getDefault: when given, a "Reset to scenario default" button restores its copy.
   */
  constructor(root, opts) {
    this.root = root;
    this.opts = opts;
    /** @type {Record<string, number>} */
    this.mix = {};
    this.rows = {};
    root.classList.add('mix-editor');
    const table = document.createElement('div');
    table.className = 'mix-rows';
    for (const [key, t] of Object.entries(opts.types)) {
      const row = document.createElement('div');
      row.className = 'mix-row';
      const label = document.createElement('label');
      label.textContent = t.label;
      label.htmlFor = `mix-${root.id}-${key}`;
      const range = document.createElement('input');
      range.type = 'range';
      range.min = '0';
      range.max = '100';
      range.step = '0.1';
      range.setAttribute('aria-label', `${t.label} percent`);
      const num = document.createElement('input');
      num.type = 'number';
      num.min = '0';
      num.max = '100';
      num.step = '0.1';
      num.id = `mix-${root.id}-${key}`;
      const pct = document.createElement('span');
      pct.textContent = '%';
      // Slider: live while dragging, committed on release.
      range.oninput = () => { this.#set(key, Number(range.value), false); };
      range.onchange = () => { this.#set(key, Number(range.value), true); };
      num.onchange = () => { this.#set(key, Number(num.value), true); };
      row.append(label, range, num, pct);
      table.append(row);
      this.rows[key] = { range, num };
    }
    this.total = document.createElement('div');
    this.total.className = 'mix-total';
    const buttons = document.createElement('div');
    buttons.className = 'rp-row';
    const norm = document.createElement('button');
    norm.type = 'button';
    norm.textContent = 'Normalize';
    norm.title = 'Scale the values so they total 100%';
    norm.onclick = () => {
      const m = normalizeMix(this.mix);
      if (m) this.#commit(m);
    };
    buttons.append(norm);
    if (opts.getDefault) {
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.textContent = 'Reset to scenario default';
      reset.onclick = () => this.#commit({ ...opts.getDefault?.() });
      buttons.append(reset);
    }
    this.normButton = norm;
    root.replaceChildren(table, this.total, buttons);
  }

  /** Show a mix (copied). @param {Record<string, number>} mix */
  show(mix) {
    this.mix = { ...mix };
    this.#render();
  }

  #set(key, value, commit) {
    const v = Number.isFinite(value) ? Math.min(100, Math.max(0, roundTenth(value))) : 0;
    this.mix = { ...this.mix, [key]: v };
    this.#render();
    if (commit) this.opts.onChange({ ...this.mix });
  }

  #commit(mix) {
    this.mix = mix;
    this.#render();
    this.opts.onChange({ ...mix });
  }

  #render() {
    for (const [key, { range, num }] of Object.entries(this.rows)) {
      const v = this.mix[key] ?? 0;
      range.value = String(v);
      if (document.activeElement !== num || Number(num.value) !== v) num.value = String(v);
    }
    const total = mixTotal(this.mix);
    const ok = mixIsValid(this.mix);
    this.total.textContent = ok ? 'Total 100%' : `Total ${total}% — must be exactly 100%`;
    this.total.classList.toggle('bad', !ok);
    this.normButton.disabled = ok || total <= 0;
  }
}
