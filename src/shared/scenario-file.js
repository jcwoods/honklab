// Scenario files (spec 8): one JSON document (.honklab.json) with the
// region, its map data (embedded by default), the devices as edited, the
// generators, destinations, vehicle mix defaults, seed and start time.
// Simulation state is not saved: an opened scenario starts at its start time.
//
// Opening validates against the schema below and reports each problem with
// the path to the bad field. Files from a newer schema version are refused;
// older ones are migrated step by step (MIGRATIONS).

import { isLocalDateTime } from './time.js';
import { toEngineGenerators } from './generators.js';

export const FORMAT = 'honklab-scenario';
/** Format names written before the rename to HonkLab; still opened. */
export const LEGACY_FORMATS = ['trafficsim-scenario'];
export const SCHEMA_VERSION = 1;
export const FILE_EXTENSION = 'honklab.json';

/**
 * Migrations from version n to n + 1, keyed by n. Version 1 is the first
 * released format, so there are none yet; add one here with each change.
 * @type {Record<number, (doc: any) => any>}
 */
export const MIGRATIONS = {};

// ---- A small schema language ------------------------------------------------------
// { t: 'object', props: {k: schema}, optional?: [k], extra?: schema }  (extra: schema of other keys)
// { t: 'array', items: schema, min? }  { t: 'number', int?, min?, max? }  { t: 'string', min?, check?: fn }
// { t: 'boolean' }  { t: 'enum', values }  { t: 'null' }  { t: 'any' }  { t: 'oneOf', of: [schema] }
// { t: 'nullable', of: schema }  { t: 'switch', key, cases: {value: schema} }

const num = (o = {}) => ({ t: 'number', ...o });
const int = (o = {}) => ({ t: 'number', int: true, ...o });
const str = (o = {}) => ({ t: 'string', ...o });
const bool = { t: 'boolean' };
const arr = (items, o = {}) => ({ t: 'array', items, ...o });
const obj = (props, o = {}) => ({ t: 'object', props, ...o });
const nullable = (of) => ({ t: 'nullable', of });
const oneOf = (...values) => ({ t: 'enum', values });
const localTime = (len) => str({ check: (v) => (isLocalDateTime(v) && v.length >= len ? null : `must be a local date-time like ${len === 19 ? '2026-12-17T07:00:00' : '2026-12-17T07:00'}`) });

const bboxSchema = obj({ south: num({ min: -90, max: 90 }), west: num({ min: -180, max: 180 }), north: num({ min: -90, max: 90 }), east: num({ min: -180, max: 180 }) });
const mixSchema = { t: 'object', props: {}, extra: num({ min: 0, max: 100 }) };
const turnProbsSchema = obj({ left: num({ min: 0 }), through: num({ min: 0 }), right: num({ min: 0 }) });

const deviceBase = { id: int({ min: 0 }), type: str(), nodes: arr(int({ min: 0 }), { min: 1 }), source: oneOf('osm', 'user'), osmNodes: arr(int()) };
const deviceOptional = ['source', 'osmNodes'];
const signApproach = obj({
  link: int({ min: 0 }), control: oneOf('stop', 'yield', 'none'), minStop: num({ min: 0 }), startupGap: num({ min: 0 }), criticalGap: nullable(num({ min: 0 })),
}, { optional: ['minStop', 'startupGap', 'criticalGap'] });
const deviceSchema = {
  t: 'switch',
  key: 'type',
  cases: {
    signal: obj({
      ...deviceBase,
      approaches: arr(int({ min: 0 })),
      plan: obj({
        offset: num(),
        leftOnRed: bool,
        approaches: { t: 'object', props: {}, extra: obj({ turnOnRed: bool, leftMode: oneOf('permissive', 'protected') }) },
        phases: arr(obj({ green: num(), yellow: num(), allRed: num(), movements: arr(str()) })),
      }),
    }, { optional: deviceOptional }),
    flashing: obj({
      ...deviceBase,
      approaches: arr(obj({ link: int({ min: 0 }), color: oneOf('red', 'yellow'), minStop: num({ min: 0 }), startupGap: num({ min: 0 }) }, { optional: ['minStop', 'startupGap'] })),
    }, { optional: deviceOptional }),
    stop: obj({ ...deviceBase, approaches: arr(signApproach) }, { optional: deviceOptional }),
    yield: obj({ ...deviceBase, approaches: arr(signApproach) }, { optional: deviceOptional }),
    roundabout: obj({ ...deviceBase, mini: bool, approaches: arr(int({ min: 0 })) }, { optional: deviceOptional }),
  },
};

const generatorSchema = obj({
  id: str({ min: 1 }),
  name: str(),
  link: int({ min: 0 }),
  s: num({ min: 0 }),
  enabled: bool,
  count: int({ min: 0 }),
  unit: oneOf('second', 'minute', 'hour'),
  start: localTime(16),
  stop: localTime(16),
  series: nullable(obj({ intervalMinutes: num({ min: 0 }), rows: arr(obj({ start: localTime(16), count: int({ min: 0 }) })) })),
  mix: mixSchema,
  routing: oneOf('random', 'destinations'),
  turnProbs: nullable(turnProbsSchema),
  destWeights: { t: 'object', props: {}, extra: num({ min: 0 }) },
}, { optional: ['routing', 'turnProbs', 'destWeights'] });

const destinationSchema = {
  t: 'switch',
  key: 'kind',
  cases: {
    boundary: obj({ id: str({ min: 1 }), name: str(), kind: str(), node: int({ min: 0 }), weight: num({ min: 0 }) }),
    point: obj({ id: str({ min: 1 }), name: str(), kind: str(), link: int({ min: 0 }), s: num({ min: 0 }), weight: num({ min: 0 }) }),
  },
};

/** The current schema. */
export const SCENARIO_SCHEMA = obj({
  format: oneOf(FORMAT),
  schemaVersion: int({ min: 1 }),
  name: str(),
  savedAt: str(),
  startTime: localTime(19),
  seed: int({ min: 0, max: 4294967295 }),
  region: obj({ name: str(), bbox: bboxSchema, fetchedAt: nullable(str()) }),
  mapData: nullable({ t: 'object', props: { elements: arr({ t: 'any' }) }, extra: { t: 'any' } }),
  network: obj({ nodes: int({ min: 0 }), links: int({ min: 0 }), hash: str() }),
  defaultMix: mixSchema,
  devices: arr(deviceSchema),
  generators: arr(generatorSchema),
  destinations: arr(destinationSchema),
}, { optional: ['savedAt', 'mapData'] });

/**
 * Problems with a value against a schema, each "path: message".
 * @param {any} v @param {any} schema @param {string} [path]
 * @returns {string[]}
 */
export function checkSchema(v, schema, path = '$') {
  const errs = [];
  const fail = (m) => { errs.push(`${path}: ${m}`); return errs; };
  const typeName = (x) => (x === null ? 'null' : Array.isArray(x) ? 'an array' : typeof x === 'object' ? 'an object' : `a ${typeof x}`);
  switch (schema.t) {
    case 'any': return errs;
    case 'null': return v === null ? errs : fail(`must be null, not ${typeName(v)}`);
    case 'nullable': return v === null ? errs : checkSchema(v, schema.of, path);
    case 'boolean': return typeof v === 'boolean' ? errs : fail(`must be true or false, not ${typeName(v)}`);
    case 'enum': return schema.values.includes(v) ? errs : fail(`must be one of ${schema.values.map((x) => JSON.stringify(x)).join(', ')}`);
    case 'number': {
      if (typeof v !== 'number' || !Number.isFinite(v)) return fail(`must be a number, not ${typeName(v)}`);
      if (schema.int && !Number.isInteger(v)) return fail('must be a whole number');
      if (schema.min !== undefined && v < schema.min) return fail(`must be ≥ ${schema.min}`);
      if (schema.max !== undefined && v > schema.max) return fail(`must be ≤ ${schema.max}`);
      return errs;
    }
    case 'string': {
      if (typeof v !== 'string') return fail(`must be text, not ${typeName(v)}`);
      if (schema.min !== undefined && v.length < schema.min) return fail('must not be empty');
      const m = schema.check?.(v);
      return m ? fail(m) : errs;
    }
    case 'array': {
      if (!Array.isArray(v)) return fail(`must be an array, not ${typeName(v)}`);
      if (schema.min !== undefined && v.length < schema.min) return fail(`must have at least ${schema.min} item(s)`);
      v.forEach((x, i) => errs.push(...checkSchema(x, schema.items, `${path}[${i}]`)));
      return errs;
    }
    case 'object': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(`must be an object, not ${typeName(v)}`);
      const optional = new Set(schema.optional ?? []);
      for (const [k, s] of Object.entries(schema.props)) {
        if (!(k in v)) { if (!optional.has(k)) errs.push(`${path}.${k}: is missing`); continue; }
        errs.push(...checkSchema(v[k], s, `${path}.${k}`));
      }
      for (const k of Object.keys(v)) {
        if (k in schema.props) continue;
        if (schema.extra) errs.push(...checkSchema(v[k], schema.extra, `${path}.${k}`));
        // Unknown keys are ignored (forward-compatible within a version).
      }
      return errs;
    }
    case 'switch': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(`must be an object, not ${typeName(v)}`);
      const c = schema.cases[v[schema.key]];
      if (!c) return [`${path}.${schema.key}: must be one of ${Object.keys(schema.cases).map((x) => JSON.stringify(x)).join(', ')}`];
      return checkSchema(v, c, path);
    }
    default: throw new Error(`unknown schema type ${schema.t}`);
  }
}

/**
 * A short fingerprint of a built road network, to notice when map data
 * fetched again no longer matches the saved devices and generators.
 * @param {any} net
 */
export function networkFingerprint(net) {
  let h = 0x811c9dc5;
  const mix = (x) => { h ^= x & 0xffff; h = Math.imul(h, 0x01000193); h ^= x >>> 16; h = Math.imul(h, 0x01000193); };
  for (const l of net.links) { mix(l.from); mix(l.to); mix(Math.round(l.length * 10)); mix(l.lanes); }
  return { nodes: net.nodes.length, links: net.links.length, hash: (h >>> 0).toString(16).padStart(8, '0') };
}

/**
 * The file document for a scenario.
 * @param {{ name: string, startTime: string, seed: number, defaultMix: Record<string, number>, devices: any[],
 *   generators: any[], destinations: any[], region: { name: string, bbox: any, fetchedAt?: string } }} sc
 * @param {any} network  The built network (for the fingerprint).
 * @param {any | null} mapData  Raw Overpass JSON to embed, or null to store only the bounding box.
 * @param {string} [savedAt]
 */
export function makeScenarioDoc(sc, network, mapData, savedAt = new Date().toISOString()) {
  return {
    format: FORMAT,
    schemaVersion: SCHEMA_VERSION,
    name: sc.name,
    savedAt,
    startTime: sc.startTime,
    seed: sc.seed,
    region: { name: sc.region.name, bbox: { ...sc.region.bbox }, fetchedAt: sc.region.fetchedAt ?? null },
    network: networkFingerprint(network),
    defaultMix: { ...sc.defaultMix },
    devices: structuredClone(sc.devices),
    generators: structuredClone(sc.generators),
    destinations: structuredClone(sc.destinations),
    // Last: the bulk of the file.
    mapData: mapData ?? null,
  };
}

/**
 * Read a scenario file's text: parse, migrate, validate.
 * @param {string} text
 * @returns {{ doc: any, errors: string[], migratedFrom: number | null }}
 */
export function readScenarioDoc(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return { doc: null, errors: [`The file is not valid JSON: ${/** @type {Error} */ (e).message}`], migratedFrom: null };
  }
  if (!doc || typeof doc !== 'object' || (doc.format !== FORMAT && !LEGACY_FORMATS.includes(doc.format))) {
    return { doc: null, errors: ['$.format: this is not a HonkLab scenario file'], migratedFrom: null };
  }
  if (doc.format !== FORMAT) doc = { ...doc, format: FORMAT };
  const v = doc.schemaVersion;
  if (!Number.isInteger(v) || v < 1) return { doc: null, errors: ['$.schemaVersion: must be a whole number ≥ 1'], migratedFrom: null };
  if (v > SCHEMA_VERSION) {
    return { doc: null, errors: [`$.schemaVersion: the file uses schema version ${v}, made by a newer version of the app (this one reads up to ${SCHEMA_VERSION}). Update the app to open it.`], migratedFrom: null };
  }
  let migratedFrom = null;
  if (doc.mapData === undefined) doc.mapData = null; // no map data: refetch by bounding box
  for (let k = v; k < SCHEMA_VERSION; k++) {
    const m = MIGRATIONS[k];
    if (!m) return { doc: null, errors: [`$.schemaVersion: no migration from version ${k}`], migratedFrom: null };
    doc = m(doc);
    doc.schemaVersion = k + 1;
    migratedFrom = v;
  }
  const errors = checkSchema(doc, SCENARIO_SCHEMA);
  // Cross-references the schema cannot express.
  if (errors.length === 0) {
    const ids = new Set();
    doc.generators.forEach((g, i) => { if (ids.has(g.id)) errors.push(`$.generators[${i}].id: "${g.id}" is used twice`); ids.add(g.id); });
    const dids = new Set();
    doc.destinations.forEach((d, i) => { if (dids.has(d.id)) errors.push(`$.destinations[${i}].id: "${d.id}" is used twice`); dids.add(d.id); });
    const devIds = new Set();
    doc.devices.forEach((d, i) => { if (devIds.has(d.id)) errors.push(`$.devices[${i}].id: ${d.id} is used twice`); devIds.add(d.id); });
    doc.generators.forEach((g, i) => {
      for (const k of Object.keys(g.destWeights ?? {})) if (!dids.has(k)) errors.push(`$.generators[${i}].destWeights.${k}: no destination has this id`);
    });
    if (doc.region.bbox.south >= doc.region.bbox.north || doc.region.bbox.west >= doc.region.bbox.east) {
      errors.push('$.region.bbox: south must be below north and west left of east');
    }
  }
  return { doc: errors.length ? null : doc, errors, migratedFrom };
}

/**
 * Problems between an opened scenario and the network built for it: a
 * different network (map data fetched again and changed), or references to
 * links and nodes that do not exist.
 * @param {any} doc @param {any} net
 * @returns {string[]}
 */
export function checkAgainstNetwork(doc, net) {
  const errs = [];
  const fp = networkFingerprint(net);
  if (fp.hash !== doc.network.hash || fp.links !== doc.network.links || fp.nodes !== doc.network.nodes) {
    errs.push('The road network built from the map data differs from the one the scenario was saved with (the map data was probably fetched again and has changed). Devices, generators and destinations may be in the wrong places.');
  }
  const L = net.links.length;
  const N = net.nodes.length;
  doc.generators.forEach((g, i) => { if (g.link >= L) errs.push(`$.generators[${i}].link: road ${g.link} is not in the network`); });
  doc.destinations.forEach((d, i) => {
    if (d.kind === 'point' && d.link >= L) errs.push(`$.destinations[${i}].link: road ${d.link} is not in the network`);
    if (d.kind === 'boundary' && d.node >= N) errs.push(`$.destinations[${i}].node: node ${d.node} is not in the network`);
  });
  doc.devices.forEach((d, i) => {
    if (d.nodes.some((n) => n >= N)) errs.push(`$.devices[${i}].nodes: a node is not in the network`);
  });
  return errs;
}

/**
 * What the engine needs from an opened scenario, for a network built from
 * its map data: the same inputs the app sends to the simulation worker.
 * @param {any} doc @param {any} net
 */
export function engineInputs(doc, net) {
  return {
    startTime: doc.startTime,
    seed: doc.seed,
    devices: structuredClone(doc.devices),
    generators: toEngineGenerators(doc.generators, doc.startTime, net, doc.destinations),
  };
}
