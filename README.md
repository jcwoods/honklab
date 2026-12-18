# HonkLab

Desktop traffic simulator for OpenStreetMap road networks under Georgia traffic law.

**Download:** Windows builds are on the [Releases page](https://github.com/jcwoods/honklab/releases).

See `Traffic flow simulator specification.md` for the full specification.
See [docs/user-guide.md](docs/user-guide.md) for the user guide: every feature,
the model, the scenario file format and a reference for every configuration key.

## Commands

| Command | What it does |
| --- | --- |
| `npm install` | Install dependencies (downloads Electron). |
| `npm start` | Launch the app. |
| `npm test` | Run the headless test suite (Vitest). |
| `npm run lint` | Lint all sources (ESLint). |
| `npm run dist:dir` | Build an unpacked app for this OS into `dist/`. |
| `npm run dist` | Build installers for this OS (AppImage/deb, dmg, or NSIS). |
| `npm run dist:win-portable` | Build a portable Windows exe. |

## Layout

- `src/main/` – Electron main process: windows, menus, IPC, the `app://` file server.
- `src/preload/` – the narrow `window.trafficApi` bridge.
- `src/renderer/` – UI, canvas drawing, and the simulation Web Worker adapter.
- `src/sim/` – the pure simulation core. No Electron, DOM or Node built-ins (enforced by lint and tests).
- `src/shared/` – units and clock helpers shared by the UI and the core.
- `config/defaults.json` – every tunable number. `config/rules-ga.json` – Georgia rule parameters.

## Status

| Milestone | State |
| --- | --- |
| 1. Scaffold | Done |
| 2. Region and map | Done |
| 3. Core simulation | Done |
| 4. Devices and editor | Done |
| 5. Lanes and vehicle types | Done |
| 6. Routing modes | Done |
| 7. Scenario files and statistics | Done |

Junctions follow the Georgia rules of spec section 6: signals (with yellow,
turn on red and protected or permissive lefts), stop and all-way stop, yield,
flashing signals, uncontrolled intersections, roundabouts and merges.

Roads have lanes (`src/sim/network/lanes.js`): `turn:lanes` where tagged,
otherwise the right lane turns right and the left lane turns left. Vehicles
move to the lane for their next turn from 150 m before it, overtake by MOBIL,
keep right when overtaken in the left lane (Georgia passing-lane law), and
merge with an acceptable gap where a lane ends. A random-turn driver who cannot
reach its lane takes a turn its lane serves instead.

Routing is chosen per generator (`src/sim/routing.js`): random turns with the
probabilities for the road class (`routing.turnProbabilities` in the config) or
the generator's own, or fixed destinations. Destination markers are shared by
the scenario; each generator weights them. A vehicle picks one by weight and
follows the fastest free-flow path, computed at insertion, with no rerouting.

## Quick demo

1. `npm start`, search for a place (or type a bounding box) and click **Load region**.
2. Pick the ⊕ **Generator** tool and click a road on the side of the direction of travel.
3. Press **Play**; change the speed, **Step**, **Reset**, or **Go to** a time of day.
4. The **Statistics** tab shows vehicle counts and per-generator insertion results.
5. Click a signal or sign to edit it in the Inspector, or use the 🚦 ⯃ ▽ ✺ tools and
   click an intersection to add one. Signal heads show live colors while running.
6. Each generator has a vehicle mix editor (sliders and fields, Normalize, Reset to
   scenario default); the scenario's default mix is under **Scenario**. A mix that
   does not total 100% blocks the run.
7. Use the ⚑ **Destination** tool on a road (or near a region edge for an exit), then
   set a generator's routing to **Fixed destinations** and adjust its weights.
8. **File ▸ Save** writes a `.honklab.json` scenario with the map data embedded, so it
   opens offline; **Save without map data** keeps only the region box and refetches on
   open. Opening checks the file and lists any problem with the path to the field.
9. The **Statistics** tab has network totals, a 15-minute history chart, generators,
   destinations and devices; select a device for its per-approach queues and delays.

Screenshot test aid: `HONKLAB_SCREENSHOT=out.png npm start -- --ozone-platform=x11`
(on Wayland, Electron's page capture can return a stale frame).

## Releases

Windows builds are made by GitHub Actions (`.github/workflows/release-windows.yml`).
To release, set `version` in `package.json`, commit, and push a matching tag:

```sh
git tag v0.90.0
git push origin v0.90.0
```

The workflow lints, tests, builds `HonkLab-<version>-setup.exe` and
`HonkLab-<version>-portable.exe`, and publishes both as a GitHub release.
Versions below 1.0.0 are marked as pre-releases. Running the workflow by hand
from the Actions tab builds the exes as a workflow artifact without a release.

## License

Apache License 2.0; see `LICENSE` and `NOTICE`. Map data is © OpenStreetMap
contributors under the ODbL. The app downloads it at run time; the test fixture
`test/fixtures/atlanta-midtown.osm.json` is an OSM extract under the ODbL.
