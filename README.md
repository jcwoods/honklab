# Traffic Flow Simulator

Desktop traffic simulator for OpenStreetMap road networks under Georgia traffic law.
See `Traffic flow simulator specification.md` for the full specification.

## Commands

| Command | What it does |
| --- | --- |
| `npm install` | Install dependencies (downloads Electron). |
| `npm start` | Launch the app. |
| `npm test` | Run the headless test suite (Vitest). |
| `npm run lint` | Lint all sources (ESLint). |
| `npm run dist:dir` | Build an unpacked app for this OS into `dist/`. |
| `npm run dist` | Build installers for this OS (AppImage/deb, dmg, or NSIS). |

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
| 4. Devices and editor | Next |
| 5–7 | Not started |

Until milestone 4, signals and signs are drawn but not obeyed: each intersection
is crossed by one vehicle (or one reserved chain of short links) at a time, and
vehicles only enter when there is room beyond it.

## Quick demo

1. `npm start`, search for a place (or type a bounding box) and click **Load region**.
2. Pick the ⊕ **Generator** tool and click a road on the side of the direction of travel.
3. Press **Play**; change the speed, **Step**, **Reset**, or **Go to** a time of day.
4. The **Statistics** tab shows vehicle counts and per-generator insertion results.
