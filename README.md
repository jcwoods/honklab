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

Milestone 1 (scaffold) is done. Later milestones add region import, vehicles, devices, routing, scenario files and statistics.
