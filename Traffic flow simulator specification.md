# Traffic flow simulator: specification

Dec 17, 2026 · @Jeff Woods

## 1. Overview

This spec describes a desktop tool that simulates road traffic under Georgia law on a real street network from OpenStreetMap (OSM). The user picks a region, edits traffic control devices, adds traffic generators, and watches the simulation at an adjustable speed with a visible clock. It is written for Claude Code to implement.

**Workflow**

1. Select a region on a map. The app downloads its roads and any traffic signals, stop signs and yield signs.
2. Review the imported devices, add or remove devices, and set each device’s timings.
3. Add traffic generators, each with a flow rate, an explicit start and stop time, and a routing mode.
4. Run, pause, step, speed up or slow down the simulation while watching the map and live statistics.
5. Save the scenario to a file and reopen it later.

**In scope (v1)**

- Five vehicle types: car, pickup/SUV, single-unit truck, tractor-trailer, bus.
- Multi-lane roads with lane changes.
- Signals, stop signs, yield signs, uncontrolled intersections and roundabouts.
- Georgia traffic rules (right-hand traffic) (section 6).
- Seeded, reproducible runs.

**Out of scope (v1)**

Pedestrians, bicycles, emergency vehicles, rail crossings, parking, actuated or adaptive signals, weather, 3D, rerouting around congestion, multi-user use.

**Working rules for Claude Code**

- Numeric defaults in this spec are starting values. Keep them in one file, `config/defaults.json`, so they can be tuned without code changes.
- Where this spec is ambiguous or silent, stop and ask the user instead of guessing. Section 10 lists the known open points.
- Build milestone by milestone (section 9). Each milestone ends with passing tests and a short demo the user can run.

## 2. Tech stack and architecture

The app is JavaScript on Electron. The simulation core must run in plain Node with no Electron or DOM dependency, so it can be tested headless and moved into a Web Worker.

| Layer | Choice | Notes |
| --- | --- | --- |
| Shell | Electron, current stable | Main process owns network access, file access and native menus. |
| Language | JavaScript (ES modules) with JSDoc types | No TypeScript unless the user asks. |
| Renderer UI | Plain HTML/CSS plus a small framework only if needed | Keep dependencies few. |
| Map drawing | HTML Canvas 2D | Move to WebGL (e.g. PixiJS) only if the performance targets in section 7 are missed. |
| Region picker map | Leaflet with OSM raster tiles | Used only on the region-selection screen (section 3). |
| Simulation | Pure JS module in a Web Worker | Fixed timestep, seeded random numbers. |
| Tests | Vitest or Node’s built-in runner | Headless scenario tests for the core. |
| Packaging | electron-builder | Windows, macOS, Linux installers. |

**Process layout**

- Main process: Overpass and Nominatim requests, map cache, scenario file open/save, all through IPC. The renderer has no direct network or file access (`contextIsolation: true`, `nodeIntegration: false`, a preload script exposing a narrow API).
- Renderer: UI, drawing, editing tools.
- Simulation worker: owns simulation state, advances it, and posts compact state snapshots (vehicle positions, signal states, counters) to the renderer each frame.

**Suggested source layout**

```text
src/
  main/        # Electron main, IPC handlers, overpass.js, cache.js, files.js
  preload/     # contextBridge API
  renderer/    # UI, canvas renderer, tools, inspectors
  sim/         # pure simulation core (no DOM, no Electron)
    network/   # OSM -> graph builder, geometry, projection
    devices/   # signal, stop, yield, roundabout logic
    vehicles/  # types, IDM car-following, MOBIL lane changing
    routing/   # random-turn and shortest-path routers
    generators/# schedule and random arrival times
    engine.js  # fixed-step loop, clock, stats
  shared/      # scenario schema, validation, units
config/defaults.json
test/          # unit tests and headless scenarios
```

**Units and coordinates.** The simulation works in SI units (meters, seconds, m/s) in a local planar projection centered on the region. The UI shows US units (mph, feet where needed). Latitude/longitude appear only at import and export.

## 3. Region selection and OSM import

**Selecting the region**

- The first screen shows a Leaflet map with OSM tiles. The user can search a place name (Nominatim), type a bounding box, or drag a rectangle.
- Show the area in km² as the rectangle changes. Warn above 5 km² and refuse above 25 km² (both configurable) because the simulation cost grows with network size.
- Display the attribution “© OpenStreetMap contributors” wherever OSM data or tiles appear.
- Respect the Nominatim and tile usage policies: descriptive User-Agent, at most one geocoding request per second, no bulk tile downloads.

**Fetching data (Overpass API)**

Fetch once for the bounding box, from the main process, with a configurable endpoint and a fallback mirror. Query for:

- Ways with `highway` in: motorway, trunk, primary, secondary, tertiary, unclassified, residential, living\_street, service, and the `_link` variants. Exclude ways with `access=no` or `motor_vehicle=no`.
- Nodes tagged `highway=traffic_signals`, `highway=stop`, `highway=give_way`, `highway=mini_roundabout`.
- Ways with `junction=roundabout`.
- Relations of `type=restriction` (turn restrictions).

Keep these tags: `maxspeed`, `lanes`, `lanes:forward`, `lanes:backward`, `oneway`, `junction`, `bridge`, `tunnel`, `layer`, `name`, `direction`, `traffic_signals:direction`, `stop`, `turn:lanes`.

**Caching.** Store the raw response on disk keyed by bounding box and fetch time. Reopening a region uses the cache with no network access; a Refresh button re-downloads. Show a clear error if Overpass times out or returns nothing, and never block the UI during a fetch.

**Building the network**

1. Project coordinates to a local planar system in meters.
2. Split ways at every shared node and at every node with a control device. Each piece is an edge between two intersection nodes.
3. Compute edge length and polyline geometry. Clip at the bounding box: where a way leaves the region, end the edge at the boundary and mark that end as a boundary node. Vehicles can enter and leave there.
4. Lanes per direction: use `lanes:forward` and `lanes:backward` when present; otherwise `lanes` split between the two directions for two-way roads, or all lanes for one-way roads. Minimum one lane per direction. If `lanes` is missing, use defaults by road class.
5. Speed limit: parse `maxspeed`. A value with `mph` is mph; a bare number is km/h per the OSM convention. When missing, use defaults by road class (starting values: motorway 70, trunk 55, primary 45, secondary 40, tertiary 35, residential and living street 30, service 15 mph; the 70 and 30 are Georgia’s statutory limits, the others are typical posted values).
6. Build intersection connections: for every pair of incoming and outgoing lane that is legal (one-way direction, turn restrictions, no U-turns except at dead ends), create a movement with a turn type (left, through, right).
7. Attach imported devices to intersection nodes and to the approaches they apply to.

**How imported devices map to approaches**

| OSM tag | Result |
| --- | --- |
| `highway=traffic_signals` on an intersection node | Signal controlling all approaches, with default two-phase timing (section 4). |
| `highway=stop` with `direction=forward/backward` | Stop sign on that approach of the way containing the node. |
| `highway=stop` with no direction | Treated as an all-way stop at that intersection until the user edits it. |
| `highway=give_way` | Yield sign, handled the same way as `stop`. |
| `junction=roundabout` | Roundabout: entering vehicles yield to circulating traffic. |

After import, show a summary (roads, intersections, signals, stops, yields, roundabouts) and warn if nothing drivable was found.

## 4. Traffic control devices and timing editor

Every device sits on an intersection node and can be selected on the map or from a device list. Imported and user-added devices behave identically and are saved the same way.

**Device types and their timings**

| Device | Editable timings and settings | Starting values |
| --- | --- | --- |
| Traffic signal | Phases (which movements get green), green, yellow and all-red time per phase, cycle offset in seconds, right-turn-on-red allowed per approach, left-on-red (one-way to one-way) allowed per signal | Two-phase for a 4-way (north/south, then east/west); green 30 s; yellow 4 s up to 35 mph, 5 s above; all-red 2 s; offset 0 s; right on red allowed; left on red allowed from the left lane of a one-way street onto a one-way street (Georgia) |
| Flashing signal | Which approaches flash red and which flash yellow | Red on the minor road, yellow on the major road |
| Stop sign | Per approach: applies yes/no; minimum stop time in seconds; start-up gap in seconds | 1.0 s minimum stop |
| Yield sign | Per approach: applies yes/no; critical gap in seconds | Gap values in section 6 |
| None | Intersection uses the uncontrolled right-of-way rules (section 6) |  |

**Signal editor**

- A table of phases. Each row has a movement checklist (approach → left, through, right), green, yellow and all-red durations.
- Show the total cycle length and a ring-style preview of the cycle. Flag errors: a movement in no phase, two conflicting protected movements in one phase, a zero or negative duration.
- A “protected” or “permissive” choice for each left turn. Permissive left turns yield to oncoming traffic (section 6).
- A “Reset to default phasing” button for imported signals.
- Offsets are measured from the scenario start time so neighboring signals can be coordinated.

**Adding, removing and changing devices**

- Toolbar tools: Add signal, Add stop sign, Add yield sign, Add flashing signal. Click an intersection node to place one; if a device exists, ask before replacing it.
- Delete a device to make an intersection uncontrolled.
- A device can only be added at intersection nodes, not mid-block.
- Selecting a device highlights its approaches and shows its inspector.

**Editing while the simulation exists**

- Timing edits can be made while running or paused. They take effect at the start of the next signal cycle (or the next vehicle arrival for stop and yield signs).
- Changing a device’s type or phase structure pauses the simulation first and keeps vehicles in place.

**Live state.** During a run, each signal head shows its current color on the map. The inspector shows the current phase and seconds until the next change.

## 5. Traffic generators

A generator injects vehicles at one point on one direction of a road. Its flow is the number of vehicles that pass that point per unit of time, and each generator runs only between its own start and stop times.

**Fields**

| Field | Description |
| --- | --- |
| Name | Free text, shown on the map. |
| Location | A point on a road edge, chosen by clicking the map. It snaps to the nearest edge and fixes the direction of travel. A two-way count needs two generators. |
| Flow | A count and a unit: per second, per minute or per hour (default per hour). |
| Start and stop | Explicit simulated times (date and time of day). Required. Stop must be after start. |
| Rate series (optional) | A list of consecutive intervals, each with a count, e.g. hourly counts for a day. Can be typed in a table or imported from CSV (`start,count` plus the interval length). |
| Vehicle mix | Percentage per vehicle type, set by the user. Must total 100% (see Vehicle mix below). |
| Lane choice | Distribute across the lanes at that point; default is proportional to free space. |
| Routing mode | Random turns or fixed destinations (below). |
| Enabled | Toggle without deleting. |

**Time window rule.** Start and stop always win. A rate series or a constant flow that extends beyond the window is ignored outside it. Intervals that are cut by the window are scaled by the covered fraction.

**Vehicle mix**

- Each generator has its own mix: one percentage for each of the five vehicle types (car, pickup/SUV, single-unit truck, tractor-trailer, bus). Values run from 0% to 100% in steps of 0.1%. A type at 0% is never generated.
- A scenario-wide default mix lives in Scenario settings and starts at the values in section 6. New generators copy it. Each generator can then be changed on its own, and a “Reset to scenario default” button restores the copy.
- The editor shows a number field and a slider per type and a running total. The total must be exactly 100%. A “Normalize” button scales the entered values to total 100%. A run cannot start while any enabled generator’s total is not 100%, and the message names that generator.
- The mix is applied exactly, not by chance per vehicle. When the arrival schedule is computed, the count of each type over the generator’s window matches its percentage to within one vehicle (largest-remainder rounding). Types are then shuffled across the arrival times with the scenario seed.
- Both the scenario default and each generator’s mix are saved in the scenario file.

**Random arrival times**

- For each interval of the flow unit (for example each hour for “600 per hour”), create exactly N vehicles at independent uniformly random times inside that interval. The counts are exact; only the timing is random.
- For a partial interval at the window edges, the expected count is N × covered fraction; round it up or down at random with that probability.
- All randomness comes from one seeded generator stored in the scenario. A “Re-roll” button picks a new seed. The same seed and scenario always give the same run.
- Pre-compute the arrival schedule when the scenario starts, so the plan is known and testable.

**Insertion.** A vehicle appears at the generator point at its scheduled time and is inserted only if the lane has room at a safe gap. If not, it waits in a virtual queue at the point and enters as soon as there is room. Never drop a scheduled vehicle silently. Count and report delayed insertions in the statistics.

**Routing modes** (chosen per generator)

1. **Random turns.** At each intersection the vehicle picks an outgoing movement by turn probabilities (left, through, right). Defaults are configurable by road class; each generator can override them. U-turns are not chosen. The vehicle leaves the simulation at a boundary node. A safety limit (default 60 simulated minutes) removes vehicles that wander too long and counts them as timed out.
2. **Fixed destinations.** The user places one or more destination markers on the map (any road point or boundary node) with weights. Each vehicle picks a destination by weight and follows the shortest-travel-time path, computed at insertion using free-flow speeds, turn restrictions and one-way rules. It leaves the simulation on arrival. No rerouting later. If a destination is unreachable, the scenario check fails with a message naming the generator.

**Validation before a run.** Stop after start; counts are non-negative whole numbers; mix totals 100%; the location is on a drivable edge; all destinations are reachable.

## 6. Simulation engine: vehicles, routing, Georgia rules

**Time stepping**

- Fixed timestep of 0.1 s of simulated time, independent of frame rate and of the speed multiplier.
- Deterministic: same scenario and seed give identical vehicle states at any simulated time, on any run.
- The worker runs as many steps per frame as the speed multiplier needs. If it cannot keep up, it runs as fast as it can and reports the achieved speed.

**Vehicle types (starting values)**

| Type | Length (m) | Width (m) | Max accel (m/s²) | Comfortable decel (m/s²) | Default mix |
| --- | --- | --- | --- | --- | --- |
| Car | 4.6 | 1.8 | 2.6 | 2.5 | 78% |
| Pickup/SUV | 5.5 | 2.0 | 2.2 | 2.5 | 14% |
| Single-unit truck | 9.0 | 2.4 | 1.5 | 2.0 | 4% |
| Tractor-trailer | 21.0 | 2.6 | 1.0 | 1.8 | 3% |
| Bus | 12.0 | 2.5 | 1.3 | 2.0 | 1% |

**Driving behavior**

- Car following: Intelligent Driver Model (IDM). Starting values: time headway 1.5 s (1.8 s for trucks and buses), minimum gap 2 m, maximum braking 7 m/s².
- Desired speed: the edge speed limit times a per-vehicle factor drawn once at insertion (starting values: mean 1.0, standard deviation 0.08, clipped to 0.8–1.2; heavy vehicles capped at 1.0).
- Lane changing: MOBIL model for discretionary changes on multi-lane roads. Mandatory changes toward the lane that serves the vehicle’s next turn start well before the intersection (default 150 m). Honor `turn:lanes` when present; otherwise the right lane serves right turns and the left lane serves left turns.
- Never drive on the left side of the road, never pass using oncoming lanes.
- Stopping for a red light, stop sign or yielding vehicle is modeled as a stationary leader at the stop line.
- Vehicles must not overlap. The test suite fails if two vehicles ever overlap.
- “Don’t block the box”: a vehicle does not enter an intersection unless there is room for it beyond the intersection (on by default, configurable).
- Gridlock handling: if a circular wait lasts more than 120 s, log it, show a warning on the map, and let the vehicle that waited longest proceed.

**Georgia traffic rules to implement**

The rules follow Georgia law (Official Code of Georgia, Title 40, Chapter 6) and the MUTCD. Georgia is the only rule set in v1. Keep the rule parameters in \`config/rules-ga.json\` so another state can be added later.

1. Drive on the right; overtake on the left. Georgia’s passing-lane law applies: on a road with two or more lanes in one direction, a vehicle in the left-most lane that is being overtaken moves right, except to turn left, to exit, or when traffic requires it.
2. Green: proceed, yielding to vehicles already in the intersection.
3. Steady yellow: stop if it can be done with at most the comfortable deceleration; otherwise proceed. A vehicle already past the stop line continues.
4. Red: stop behind the stop line. Right turn on red is allowed after a full stop, yielding to cross traffic, unless the approach is marked “no turn on red”. Left turn on red is allowed only from the left lane of a one-way street onto a one-way street where traffic moves toward the driver’s left, after a full stop and yielding to cross traffic. It is on by default for such movements, and any approach can be marked “no turn on red”.
5. Protected left turn: goes only during its phase. Permissive left turn on green: yields to oncoming through and right-turning vehicles.
6. Stop sign: full stop at the stop line for at least the minimum stop time, then go when the conflicting traffic gap is acceptable.
7. All-way stop: first to stop goes first. If two stop together, the vehicle on the right goes first. A vehicle going straight goes before one turning left from the opposite approach.
8. Yield sign: slow down, give way to conflicting traffic, stop only if needed.
9. Uncontrolled intersection: yield to a vehicle already in the intersection; if two arrive together, yield to the vehicle on the right; a left-turning vehicle yields to oncoming traffic.
10. Roundabout: counter-clockwise; entering vehicles yield to circulating vehicles.
11. Merges and lane drops: the merging vehicle yields to through traffic and needs an acceptable gap.
12. Stopped at a stop line, a vehicle stays behind it (no creeping into the intersection).

**Gap acceptance** for yielding movements uses critical gaps (seconds), starting from approximate Highway Capacity Manual two-way-stop values: left turn from the major road 4.1, right turn from the minor road 6.2, through from the minor road 6.5, left turn from the minor road 7.1. Follow-up headway 2.2–4.0 s. All of these live in `config/defaults.json`.

**Not modeled:** pedestrians and crosswalk yielding, Georgia’s truck and bus lane restrictions on multilane highways, school buses, emergency vehicles, railroad crossings, parked or double-parked vehicles. Make this limitation visible in the app’s About text.

**Georgia sources:** [Georgia DDS driver’s manual, traffic laws](https://dds.georgia.gov/book/export/html/33646) (turns on red, stop and four-way stop order, left-turn yielding, passing lane) and [O.C.G.A. § 40-6-181](https://law.justia.com/codes/georgia/2022/title-40/chapter-6/article-9/section-40-6-181/) (statutory speed limits: 30 mph urban or residential, 55 mph elsewhere, 70 mph interstate).

## 7. Visualization and time controls

**Map view**

- Roads are drawn from the imported vector geometry on Canvas 2D (no raster tiles), with lane width scaled to real size. Color roads by class. Draw lane dividers when zoomed in.
- Vehicles are rotated rectangles at true length and width. Color by vehicle type, with an option to color by speed (red slow to green fast).
- Signals show the current state per approach at the stop line. Stop and yield signs show their symbols. Generators and destinations have distinct markers with their name and flow.
- Pan with drag, zoom with the wheel, and a “Fit region” button.
- Selecting a vehicle shows its type, speed, lane, route and destination (Should).

**Clock and speed**

- The simulated date and time of day (`HH:MM:SS`, plus day number if the run passes midnight) is always visible in the top bar, in large type.
- Controls: Play, Pause, Step (one second of simulated time), Reset to the scenario start.
- Speed multiplier: presets 0.1×, 0.25×, 0.5×, 1×, 2×, 5×, 10×, 30×, 60× and Max, plus a typed custom value. 1× means one simulated second per real second.
- Show the achieved speed next to the setting. If it is lower than requested, show a “can’t keep up” indicator.
- Changing speed never changes the outcome of the run, only how fast it plays.
- Jumping forward to a chosen time (Should): runs the simulation at full speed to that time, then pauses. Jumping backward is done by Reset and running forward again.

**Layout**

- Top bar: scenario name, clock, play controls, speed.
- Left toolbar: Select, Add signal, Add stop, Add yield, Add flashing signal, Add generator, Add destination.
- Right panel: inspector for the selected device or generator, and the statistics tab.
- Bottom bar: region name, zoom, vehicle count, OSM attribution.

**Performance targets** (to be checked on a mid-range laptop, not yet validated)

- 60 frames per second drawing with 2,000 vehicles in a 4 km² region.
- At least 20× real time with 1,000 active vehicles.
- The UI stays responsive while the simulation runs, since the simulation is in a worker.

## 8. Scenario files and live statistics

**Scenario file**

- One JSON file (`.trafficsim.json`) holding: schema version, name, region bounding box, map data, device overrides and additions with their timings, generators (including rate series and routing settings), vehicle mix defaults, random seed, and the simulation start time.
- Map data is embedded by default so the file opens offline and on other machines. A “Save without map data” option stores only the bounding box and refetches on open.
- File > New, Open, Save, Save As, Recent files. Warn about unsaved changes on close.
- On open, validate against the schema and show clear messages with the path to the bad field. Reject files with a newer schema version; migrate older ones.
- Simulation state (vehicle positions) is not saved; opening a scenario starts at the start time.

**Live statistics** (right panel, refreshed about once per real second)

| Scope | Values |
| --- | --- |
| Whole network | Active vehicles; spawned, completed, timed-out vehicles; average speed; average trip time; vehicles waiting to be inserted |
| Each device | Per approach: queue length (vehicles and meters), average delay per vehicle, vehicles passed in the last 15 simulated minutes. Signals also show current phase and time to next change |
| Each generator | Scheduled vs inserted vehicles, inserted vehicles by type, average insertion delay, delayed insertions |

Show a short history chart (last 15 simulated minutes) for active vehicles and average speed. Statistics reset when the simulation resets.

## 9. Milestones and acceptance criteria

Build in this order. A milestone is done only when its acceptance criteria pass and the user has seen a demo.

1. **Scaffold.** Electron app with secure IPC, preload API, lint, test runner, and a packaged build. *Accept:* app launches on all three platforms; a test runs headless against `sim/`.
2. **Region and map.** Region picker, Overpass fetch, cache, network builder, static map view. *Accept:* a 1 km² urban region loads; imported signal, stop and yield counts equal the counts in the raw Overpass response; reopening works offline.
3. **Core simulation.** Single-lane driving with IDM, clock, speed control, generators with seeded random arrivals, boundary despawn. *Accept:* per-interval generated counts equal the configured counts exactly; the same seed gives identical state at t = 600 s; no overlapping vehicles; changing speed does not change results.
4. **Devices and editor.** Signals, stop, yield, flashing, uncontrolled intersections, roundabouts, plus the add/edit/delete UI and live signal states. *Accept:* on canned test networks (4-way signal, T with stop, 4-way stop, roundabout) every rule in section 6 has a passing scenario test, with no collisions.
5. **Multi-lane and vehicle types.** Lane assignment, lane changes, five vehicle types and the user-editable vehicle mix (scenario default and per generator). *Accept:* turning vehicles reach the correct lane before intersections; trucks and buses accelerate more slowly than cars in a test; for each generator the count per vehicle type matches the configured percentages within one vehicle, and a mix that does not total 100% blocks the run.
6. **Routing modes.** Random turns and fixed destinations with shortest path. *Accept:* destination vehicles arrive via a path no longer than the computed shortest one; unreachable destinations are rejected by validation.
7. **Scenario files and statistics.** Save/load with schema validation, live statistics, packaging and an About screen. *Accept:* save, close, reopen gives an identical run for the same seed; the statistics match counts derived independently in a test.

**Testing requirements**

- Unit tests for IDM, MOBIL, gap acceptance, arrival-time generation, the OSM graph builder and the scenario schema.
- Headless scenario tests that run the simulation core in Node and assert invariants: no overlaps, no vehicle through a red light, conservation of vehicles (spawned = active + completed + timed out).
- A fixed set of small OSM fixtures stored in the repo so tests never need the network.

## 10. Open questions and assumptions

These points were not settled in the original brief; items marked Confirmed have since been decided by the user. The spec takes the default shown; change any of them before or during the matching milestone.

1. **Generator meaning.** A generator creates vehicles at its point, so the flow measured at that point equals the configured count. Confirmed: vehicles may appear mid-road at the generator point.
2. **Which state’s law.** “US law” means Georgia. Confirmed: section 6 follows Georgia law, and the rule parameters sit in one file so another state can be added later.
3. **Stop signs without a direction tag.** Treated as all-way stops until edited.
4. **Region picker tiles.** The picker needs internet for OSM tiles; the simulation view does not. Alternative: coordinates and place search only, with no tiles.
5. **Size limits.** Warn above 5 km², refuse above 25 km².
6. **Calibration.** Vehicle mix, accelerations, desired-speed spread and critical gaps are plausible starting values, not calibrated to real data.
7. **Wandering vehicles.** In random-turn mode vehicles are removed after 60 simulated minutes.
8. **Signal control.** Only fixed-time signals in v1. Time-of-day timing plans and actuated signals are left out; say if you need them.
9. **Time travel.** Jumping backward is done by Reset and re-running with the same seed.
10. **Pedestrians.** Not simulated, so crosswalks never stop vehicles.
