# HonkLab — User Guide

HonkLab is a desktop app. It simulates road traffic on a
road network taken from OpenStreetMap (OSM), following Georgia traffic law.

You can:

- choose a region;
- place traffic signals, signs, traffic sources ("generators") and destinations;
- run the simulation at any speed;
- read live statistics;
- save the setup as a scenario file.

> **Results are estimates.** The model's parameters are reasonable starting
> values from the specification and published traffic engineering. They are not
> calibrated against counts for any real place. Use the results to compare
> options, not as forecasts.

## Contents

1. [Install and run](#1-install-and-run)
2. [Choosing a region](#2-choosing-a-region)
3. [The main window](#3-the-main-window)
4. [Running the simulation](#4-running-the-simulation)
5. [The scenario panel](#5-the-scenario-panel)
6. [Traffic control devices](#6-traffic-control-devices)
7. [Generators](#7-generators)
8. [Destinations](#8-destinations)
9. [How traffic behaves](#9-how-traffic-behaves)
10. [Statistics](#10-statistics)
11. [Scenario files](#11-scenario-files)
12. [Configuration reference](#12-configuration-reference)
13. [Files the app keeps](#13-files-the-app-keeps)
14. [Known limitations](#14-known-limitations)

---

## 1. Install and run

### Download

Windows builds are published on the project's GitHub
[Releases page](https://github.com/jcwoods/honklab/releases):

- `HonkLab-<version>-setup.exe` installs the app for the current user.
- `HonkLab-<version>-portable.exe` runs without installing.

### Building packages yourself

Run one of the build commands below. The output goes to `dist/`:

| Platform | Command | Output |
| --- | --- | --- |
| Linux | `npm run dist` | `.AppImage` (run directly) and `.deb` (install with `sudo apt install ./file.deb`) |
| macOS | `npm run dist` | `.dmg` |
| Windows | `npm run dist` | NSIS installer `.exe` |
| Windows, no install | `npm run dist:win-portable` | `HonkLab-<version>-portable.exe`, which runs from any folder |
| Any (testing) | `npm run dist:dir` | An unpacked app folder |

The builds are not code-signed:

- Windows SmartScreen will warn when you first run the app. Choose
  **More info ▸ Run anyway**.
- macOS Gatekeeper will also warn. Right-click the app and choose **Open**.

The configuration files are packed inside the build. To change a setting in a
packaged app, edit the file in `config/` and rebuild. See
[section 12](#12-configuration-reference).

### From source

You need Node.js 20 or newer.

```sh
npm install      # also downloads Electron
npm start        # launch the app
npm test         # run the test suite
npm run lint     # check the code
```

When run from source, the app reads `config/defaults.json` and
`config/rules-ga.json` at startup. Restart the app after editing either file.

### Internet access

The app needs a connection for three things:

- place search (Nominatim);
- downloading road data (Overpass API);
- background map tiles.

Once a region has been downloaded, it opens offline from the cache. A scenario
saved with its map data also opens offline. Without a connection the map
background stays blank, but the roads and the simulation still work.

---

## 2. Choosing a region

The app opens on the region screen. You can also get there from **Region…** in
the top bar. A region is a rectangle (a bounding box) to load from
OpenStreetMap.

There are four ways to set the rectangle:

- **Search**: type a place or address and press **Search**. Pick a result to
  move the map there. The search service is limited to one request per second.
- **Type coordinates**: enter **South**, **North**, **West** and **East** in
  decimal degrees, then press **Apply**.
- **Draw rectangle**: press it, then drag a rectangle on the map.
- **Use view**: use the part of the map you can see.

The screen shows the area of the rectangle:

- Above **5 km²**, a warning says that loading and simulation will be slower.
- Above **25 km²**, loading is refused. Choose a smaller area.

Then load it:

- **Load region** loads the road data. A cached copy is used if there is one;
  otherwise the data is downloaded. Downloading can take up to 90 seconds. If
  the first server fails, a second one is tried.
- **Refresh** downloads fresh data even when a cached copy exists.
- **Saved regions** lists the regions already downloaded. Click one to open it,
  even without a connection.
- **Back** returns to the current scenario without loading anything.

### What is imported from OpenStreetMap

**Roads.** All drivable roads, from motorways down to service roads.

- One-way streets keep their direction.
- The number of lanes comes from `lanes`, `lanes:forward` and
  `lanes:backward`. Where those are missing, the road class default is used.
- Lane turn arrows come from `turn:lanes` where tagged.
- The speed limit comes from `maxspeed`. Where that is missing, the road class
  default in mph is used.

**Signals and signs.**

- Traffic signals, stop signs, yield signs and roundabouts are imported.
- A signal or sign within **30 m** of an intersection is moved to that
  intersection.
- Several signal nodes within **40 m** of each other become one signal
  controller. A divided-road intersection mapped as several nodes is therefore
  one signal.

**Turn restrictions** (OSM `restriction` relations such as no-left-turn) are
applied.

After loading, the **Import summary** in the Inspector lists:

- roads (ways and km), intersections, and boundary entry and exit points;
- signals, stop-controlled, yield-controlled and roundabout intersections;
- turn restrictions applied;
- for each kind of OSM device node: how many were found, used and skipped;
- any warnings, and whether the data was downloaded, cached or from a file.

---

## 3. The main window

### Top bar

| Control | What it does |
| --- | --- |
| **▶ Play** / **⏸ Pause** | Start or pause the simulation. |
| **⏭ Step** | Advance one simulated second, then pause. |
| **⟲ Reset** | Return to the scenario start time. All vehicles are removed and statistics are cleared. |
| **Speed** | How fast simulated time runs: 0.1× to 60× real time, or **max** (as fast as the computer allows). The **custom ×** field takes any multiplier. |
| Achieved speed | The speed actually achieved. If it shows **can't keep up**, the computer cannot run that fast and the backlog is dropped, so the simulation runs slower than asked. |
| Clock | The simulated date and time. |
| **Go to** | Enter a time of day. The simulation runs at full speed to the next time it reaches that time, then pauses. |
| **Region…** | Choose another region. |

### Toolbar

| Tool | Click on… | Result |
| --- | --- | --- |
| ⬚ **Select** | anything | Select a device, generator or destination and show it in the Inspector. |
| 🚦 **Signal** | an intersection | Add a traffic signal with a default plan. |
| ⯃ **Stop** | an intersection | Add stop signs. |
| ▽ **Yield** | an intersection | Add yield signs. |
| ✺ **Flashing** | an intersection | Add a flashing signal. |
| ⊕ **Generator** | a road | Add a traffic source. Click on the side of the road for the direction of travel you want. |
| ⚑ **Destination** | a road, or near the region edge | Add a destination point, or a boundary exit. |

### Map

- Drag to pan. Use the scroll wheel to zoom.
- **Fit region** zooms to the whole region.
- **Lane lines** shows or hides lane markings.
- **Color by speed** colors vehicles by speed instead of by type. The scale
  runs from red (stopped) through yellow to green (34 mph / 15 m/s and above).

Vehicle colors by type:

| Color | Type |
| --- | --- |
| Blue | Car |
| Purple | Pickup/SUV |
| Orange | Single-unit truck |
| Red | Tractor-trailer |
| Teal | Bus |

Signal heads show their live colors while the simulation runs. When the
gridlock rule fires (see [9.6](#96-gridlock)), a warning marker appears on the
map for two simulated minutes.

### Side panel

The side panel has two tabs:

- **Inspector**: the scenario settings, lists of generators, destinations and
  devices, and the editor for the selected item.
- **Statistics**: see [section 10](#10-statistics).

If something blocks the run, such as an invalid generator, the problems are
listed at the top of the panel. **Play** stays disabled until they are fixed.

### Bottom bar

The bottom bar shows the region name, the map scale, the number of vehicles,
and the OpenStreetMap attribution.

---

## 4. Running the simulation

- The simulation advances in fixed steps of **0.1 simulated seconds**,
  whatever the playback speed. The playback speed changes only how often steps
  run.
- The simulation is **deterministic**. The same scenario with the same
  **Random seed** gives exactly the same vehicles, at the same times, doing the
  same things. To try a different random draw, change the seed or press
  **Re-roll**.
- Each generator has its own random stream. Editing one generator does not
  change the arrivals of the others.

Some edits apply while the simulation runs. Others pause it:

- **Applied at once, or at the next cycle:** signal timings (green, yellow,
  all-red) take effect at the start of the next cycle. Sign times apply from the
  next vehicle that arrives.
- **Pause the simulation:** adding or deleting a device, changing which
  approaches have signs, and changing signal phases or left-turn modes.
  Vehicles stay where they are; press **Play** to continue.
- **Generator and destination edits:** these apply to vehicles that have not
  been inserted yet.

---

## 5. The scenario panel

These settings are at the top of the Inspector:

| Field | Meaning |
| --- | --- |
| **Name** | The scenario name. It is shown in the window title and used as the default file name. |
| **Start** | The simulated date and time at which the scenario begins. Generator times are local times on this calendar. |
| **Random seed** | A whole number from 0 to 4,294,967,295. **Re-roll** picks a new one. |
| **Default vehicle mix** | The percentage of each vehicle type. New generators copy this mix. |

### The vehicle mix editor

The scenario has a vehicle mix editor, and so does each generator. For each
vehicle type there is a slider and a number field, in steps of 0.1%.

- The running total is shown below the editor. It must be **exactly 100%**,
  otherwise the run is blocked.
- **Normalize** scales the values so they total 100%.
- **Reset to scenario default** (generators only) copies the scenario's
  default mix.

The default mix is 78% car, 14% pickup/SUV, 4% single-unit truck,
3% tractor-trailer and 1% bus.

---

## 6. Traffic control devices

Select a device on the map, or in the **Devices** list, to edit it. Devices
imported from OSM can be edited and deleted like ones you add. Roundabouts are
the exception.

Intersections with no device follow the uncontrolled-intersection rules
([9.4](#94-right-of-way-at-intersections)).

### 6.1 Traffic signals

A signal runs a fixed-time plan: a sequence of **phases** that repeats every
**cycle**. A ring diagram shows the cycle. During a run, a line shows the
current phase and the time until the next change.

**Phase table.** There is one column per phase (P1, P2, …) and one row per
movement. A movement is one approach and one turn, such as "from North St,
left". Check a box to give that movement green in that phase. Below the
movements, set these times for each phase:

| Row | Meaning | Default |
| --- | --- | --- |
| **Green (s)** | Green time for the phase. | 30 s |
| **Yellow (s)** | Yellow change interval. | 4 s on approaches up to 35 mph, 5 s above |
| **All-red (s)** | Red for all approaches before the next phase. | 2 s |

**✕** removes a phase. **Add phase** adds one. The cycle length is the sum of
all green, yellow and all-red times.

**Approaches table.**

- **Left turn** sets the left-turn mode for the approach:
  - **permissive**: the left turn goes on a green ball and yields to oncoming
    traffic.
  - **protected**: the left turn goes only on its own green arrow.
- **Turn on red** allows right turn on red on that approach. It also allows
  left on red from a one-way onto a one-way, if that option is on.

**Other settings.**

| Setting | Meaning |
| --- | --- |
| **Offset from the scenario start (s)** | Shifts the plan in time. Use it to coordinate neighboring signals. |
| **Left on red from a one-way onto a one-way (Georgia)** | Allows that turn at this signal, after a full stop, when both streets are one-way. |
| **Reset to default phasing** | Rebuilds the default plan from the approach geometry. |

**Default plan.** A new or imported signal gets up to two phases. Approaches
are grouped by compass direction: north–south in one phase and east–west in
the other. Each phase gives green to every movement of its approaches, and
left turns are permissive. A phase gets a 5 s yellow if any of its approaches
is faster than 35 mph.

**Errors.** Problems with the plan are listed in red:

- a movement that is in no phase;
- two conflicting *protected* movements in the same phase;
- a green, yellow or all-red time of 0 s or less;
- an offset that is not a number;
- a signal with no phases.

If the plan has no usable cycle, the signal is shown as **Dark**. A dark signal
is treated as an all-way stop.

### 6.2 Stop and yield signs

A sign device has one row per approach:

| Column | Meaning | Default |
| --- | --- | --- |
| **Sign** | **Stop**, **Yield** or **None** for this approach. | Stop or Yield, depending on the tool used |
| **Min stop** | How long a vehicle stays stopped at a stop sign before it may go. | 1.0 s |
| **Start-up gap** | Time between successive vehicles leaving the same stop sign. | 2.0 s |
| **Gap** | The critical gap a vehicle needs in conflicting traffic. Leave it blank for the automatic value (see [9.4](#94-right-of-way-at-intersections)). | automatic |

When every approach has **Stop**, the device is an **all-way stop**, and a note
says so.

### 6.3 Flashing signals

Each approach is set to one of two modes:

- **Flashing red (stop)**: behaves exactly like a stop sign.
- **Flashing yellow (caution)**: traffic proceeds without stopping. Left turns
  still yield to oncoming traffic.

### 6.4 Roundabouts

Roundabouts are imported from OSM: `junction=roundabout` and mini roundabouts.
They are shown for information only.

- Traffic circulates counter-clockwise.
- Entering vehicles yield to circulating vehicles. Each needs a 4.5 s gap.

The ring comes from the map geometry, so it cannot be deleted or replaced.

---

## 7. Generators

A generator inserts vehicles at a point on a road, traveling in one direction.
Add one with the ⊕ tool. Click on the side of the road for the direction of
travel: traffic drives on the right.

### Settings

| Field | Meaning |
| --- | --- |
| **Name** | Shown in lists and statistics. |
| **Enabled** | A disabled generator inserts nothing and is not validated. |
| **Vehicles … per second / minute / hour** | Constant flow: this many vehicles in every full second, minute or hour, counted from the generator's start time. |
| **Start**, **Stop** | The time window (local date and time, to the minute). Stop must be after Start. |
| **Use a rate series** | Replaces the constant flow with a count for each interval (see below). |
| **Routing** | How the vehicles choose their way ([7.2](#72-routing)). |
| **Vehicle mix** | The percentage of each type ([section 5](#the-vehicle-mix-editor)). |
| **Delete generator** | Removes the generator. |

### 7.1 Exact counts and the rate series

**Exact counts.** Each full interval gets **exactly** its count of vehicles, at
random times inside the interval. A partial interval at the end of the window
gets its share of the count, rounded up or down at random.

For example, 100 per hour for 90 minutes gives exactly 100 vehicles in the
first hour. The last 30 minutes gives 50.

**Mix.** Vehicle types follow the mix exactly over the whole window, using
largest-remainder rounding. They are then shuffled in random order.

**Rate series.** A rate series lists `start,count` rows:

```csv
start,count
07:00,420
07:15,610
07:30,580
2026-12-18T07:45,300
```

- `start` is either a time `HH:MM` on the scenario start date, or a full
  date-time `YYYY-MM-DDTHH:MM`.
- `count` is the number of vehicles in that interval. It must be a whole
  number of 0 or more.
- The interval length is the **Interval (minutes)** field, the same for every
  row.
- A header row is skipped. So are blank lines and lines starting with `#`.
  Separators can be commas, semicolons or tabs.
- **Import CSV…** reads a `.csv` or `.txt` file. Bad lines are reported with
  their line numbers.

Only the parts of intervals that fall inside the generator's Start–Stop window
are used.

**When a vehicle cannot be inserted.** If there is no room at the insertion
point, the vehicle waits and tries again. It enters as soon as there is room.

- The waiting vehicles are counted, and so is the delay (**Wait**, **Late** and
  **Delay** in the statistics).
- Vehicles are never dropped.
- On a multi-lane road, each vehicle takes a lane chosen in proportion to the
  free space in each lane.

### 7.2 Routing

**Random turns** (the default). At each intersection, the vehicle chooses
**left**, **through** or **right** at random.

- The default probabilities are 20% left, 60% through and 20% right.
- These come from the configuration and can differ by road class.
- **Own turn probabilities** sets values for this generator. They are weights,
  so they need not add up to 1, but they must not all be 0.
- A turn that does not exist at an intersection is dropped, and the remaining
  weights are rescaled.
- Turns that lead to a part of the network with no way out of the region are
  avoided when there is another choice.
- A U-turn is taken only when there is nothing else, as at a dead end.
- A random-turn vehicle drives until it leaves the region.

**Fixed destinations.** Each vehicle draws a destination using the weights in
the generator's destination table.

- It follows the fastest path at free-flow speed, computed once at insertion.
  It does not reroute around congestion.
- On reaching the destination it is removed and counted as **arrived**.
- The table lists every destination in the scenario, with this generator's
  weight for each. A weight of 0 means this generator never sends vehicles
  there.
- **Reset weights to destination defaults** copies each destination's default
  weight.

The run is blocked in these cases:

- the generator uses fixed destinations but none are placed;
- all its weights are 0;
- a destination with a weight above 0 cannot be reached from the generator.

---

## 8. Destinations

Add destinations with the ⚑ tool. All generators share them.

- **Point destination**: click a road. A vehicle arrives when it reaches that
  point on that road. Either direction counts if the road is two-way.
- **Boundary exit**: click near the edge of the region, where a road leaves it.
  A vehicle arrives when it leaves the region by that road.

| Field | Meaning |
| --- | --- |
| **Name** | Shown in lists and statistics. |
| **Default weight** | The weight given to this destination in generators that have not set their own. It is also used by **Reset weights to destination defaults**. |
| **Arrived so far** | Vehicles that arrived in the current run. |
| **Delete destination** | Removes it, and its weights in all generators. |

---

## 9. How traffic behaves

This section describes the model, so you can judge what the results mean.

### 9.1 Vehicles

There are five vehicle types:

| Type | Length | Max acceleration | Comfortable braking | Time headway | Heavy |
| --- | --- | --- | --- | --- | --- |
| Car | 4.6 m | 2.6 m/s² | 2.5 m/s² | 1.5 s | no |
| Pickup/SUV | 5.5 m | 2.2 m/s² | 2.5 m/s² | 1.5 s | no |
| Single-unit truck | 9.0 m | 1.5 m/s² | 2.0 m/s² | 1.8 s | yes |
| Tractor-trailer | 21.0 m | 1.0 m/s² | 1.8 m/s² | 1.8 s | yes |
| Bus | 12.0 m | 1.3 m/s² | 2.0 m/s² | 1.8 s | yes |

**Desired speed.** Each driver gets a desired speed: the speed limit times a
random factor. The factor has a mean of 1.0 and a standard deviation of 0.08,
and is limited to 0.8–1.2. Heavy vehicles are capped at 1.0, so they never
exceed the limit.

**Turns.** Vehicles slow down for turns: 15 mph for a left, 12 mph for a right
and 8 mph for a U-turn.

### 9.2 Car following

Vehicles follow the one ahead using the **Intelligent Driver Model (IDM)**.

- A driver keeps at least a 2 m gap when stopped, plus its time headway when
  moving.
- It accelerates up to its desired speed and brakes smoothly.
- In an emergency it can brake at up to 7 m/s².

A vehicle looks ahead along its route up to **300 m**. It sees vehicles on the
next roads, and it stops for red lights, stop signs and queues before it
reaches them.

### 9.3 Lanes and lane changes

**Which lanes serve which turns.**

- Where OSM has `turn:lanes`, it is used.
- Otherwise the right lane serves right turns, the left lane serves left turns
  and U-turns, and every lane serves through traffic.
- A one-lane road serves every turn.

**Mandatory lane changes.** From **150 m** before its turn, a vehicle moves to a
lane that serves the turn.

- It needs a safe gap.
- If it has waited **5 s** without finding a gap, it accepts tighter gaps.
- Drivers in the target lane let a merging vehicle in. They do this when they
  are slower than 5 m/s and within 15 m.

**Discretionary lane changes.** A vehicle checks every 0.5 s whether another
lane would let it go faster. It uses the **MOBIL** rule:

- The gain must exceed 0.2 m/s², counting 30% of the effect on other drivers.
- The new follower must not have to brake harder than 4 m/s².

A lane change takes 2 s. After one, the vehicle waits 3 s before changing
again.

**Georgia passing-lane law.** A vehicle in the left lane moves right when a
faster vehicle comes up behind it within 60 m, if it can do so safely.

**Lane drops.** Where a lane ends, its vehicles merge into the next lane when
there is a gap.

**When the turn lane cannot be reached.** If a **random-turn** driver cannot
reach the lane for its turn, it takes a turn its current lane serves instead.
This is counted as "Turns changed". A **fixed-destination** driver keeps trying.
As a last resort, two side-by-side vehicles that each need the other's lane
swap places.

### 9.4 Right of way at intersections

These are the Georgia rules (O.C.G.A. Title 40, Chapter 6, and the MUTCD) as the
model applies them.

**Signals.**

- **Green ball.** Through and right turns go. A left turn goes when its mode is
  permissive and there is a gap in oncoming traffic.
- **Green arrow.** A protected movement goes without yielding.
- **Yellow.** A vehicle stops if it can do so at comfortable braking;
  otherwise it continues. It decides once per yellow.
- **Red.** Vehicles stop.
  - **Right turn on red**: allowed after a full stop, then the vehicle yields
    to cross traffic.
  - **Left turn on red**: allowed only from a one-way street onto a one-way
    street, after a full stop.

**Stop signs.**

- A vehicle stops fully at the line for at least **Min stop**. It then goes
  when the conflicting traffic leaves a gap.
- **All-way stop.** The first vehicle to stop goes first. Within 0.5 s of each
  other, the vehicle on the right goes first. Through traffic goes before an
  opposing left turn.

**Yield signs.** A vehicle slows and goes without stopping if there is a gap in
the conflicting traffic.

**Uncontrolled intersections.**

- A vehicle yields to any vehicle already in the intersection.
- Of two vehicles arriving within 1 s of each other, the one on the left yields
  to the one on the right.
- Left turns yield to oncoming traffic.

**Merges.** Where a road joins another without an intersection, as on a ramp,
the joining vehicle needs a 3 s gap.

**Critical gaps.** A vehicle that must yield needs a gap of at least the
critical gap in the conflicting traffic:

| Movement | Gap |
| --- | --- |
| Left from the major road | 4.1 s |
| Right from the minor road | 6.2 s |
| Through from the minor road | 6.5 s |
| Left from the minor road | 7.1 s |
| Entering a roundabout | 4.5 s |
| Merging | 3.0 s |

**Don't block the box.** A vehicle does not enter an intersection unless there
is room for its whole length on the road beyond it.

### 9.5 Leaving the network

A vehicle is removed in these cases:

- it drives off the region boundary ("Completed (left the region)");
- it reaches its destination ("Arrived at a destination");
- it reaches a dead end with no way out;
- it has been in the network for **1 hour** ("Timed out"). This applies to
  every vehicle, random-turn or not. It guards against vehicles circling
  forever.

### 9.6 Gridlock

Vehicles can wait on each other in a circle, so that none can move. If such a
wait lasts **120 s**, the vehicle that has waited longest enters the
intersection anyway. This is counted under "Gridlocks resolved" and marked on
the map.

---

## 10. Statistics

The **Statistics** tab updates once per real second while the simulation runs.
All statistics are cleared by **Reset**.

### Network

| Row | Meaning |
| --- | --- |
| **Active vehicles** | Vehicles in the network now. |
| **Spawned** | Vehicles inserted since the start. |
| **Completed (left the region)** | Vehicles that drove off the region edge. |
| **Timed out** | Vehicles removed after 1 hour in the network. |
| **Waiting to be inserted** | Vehicles due to enter but held back because there is no room. |
| **Average speed** | The mean speed of the active vehicles now, stopped ones included. |
| **Average trip time** | The mean time from insertion to leaving the region, for completed vehicles (min:sec). |
| **Arrived at a destination** | Fixed-destination vehicles that reached their destination. |
| **Gridlocks resolved** | Times the gridlock rule fired. |
| **Lane changes** | Lane changes completed. |
| **Turns changed (lane not reached)** | Random-turn drivers who took a different turn because they could not reach their lane. |

### Charts: last 15 minutes

There are two charts: **Active vehicles** and **Average speed**. Each shows the
last 15 simulated minutes, sampled every 5 simulated seconds.

### Generators

| Column | Meaning |
| --- | --- |
| **Sched** | Vehicles scheduled so far. |
| **Ins** | Vehicles inserted. |
| **Wait** | Vehicles waiting for room. |
| **Late** | Vehicles inserted later than scheduled. |
| **Delay** | The mean insertion delay over the vehicles inserted. |

A second line gives the count of each vehicle type inserted.

### Destinations

This table shows the vehicles that arrived at each destination.

### Devices and approaches

The device table has one row per device, with totals over its approaches.
Select a device to see one row per approach under **Live, last 15 simulated
minutes**. For a signal, the current phase is shown too.

| Column | Definition |
| --- | --- |
| **Queue** | The vehicles standing in line at the stop line now, and the queue length in meters. |
| **Delay** | The mean delay per vehicle that crossed the stop line in the last 15 simulated minutes. |
| **Passed** | Vehicles that crossed the stop line in the last 15 simulated minutes. |

**How a queue is counted.** Each lane is counted from the stop line backwards.
A vehicle is in the queue while it moves slower than **2 m/s** and is within
**10 m** of the vehicle ahead (or of the stop line). Vehicles are added up
over the lanes. The length is that of the longest lane's queue.

**How delay is counted.** A vehicle's delay is the time it lost on the approach
road compared with driving at the speed limit. Each step adds
`time step × (1 − speed ÷ speed limit)`. The count starts when the vehicle
enters the approach road.

---

## 11. Scenario files

### Menus

| Menu item | What it does |
| --- | --- |
| **File ▸ New** | Starts an empty scenario. You are asked to save unsaved changes first. |
| **File ▸ Open…** | Opens a `.honklab.json` file. |
| **File ▸ Open recent** | Lists the last 10 files. |
| **File ▸ Save** / **Save as…** | Saves the scenario, with the region's map data embedded so the file opens offline. |
| **File ▸ Save without map data…** | Saves only the region's rectangle. Opening the file loads the region from the cache, or downloads it again. The file is much smaller. |
| **Help ▸ About** | Version, data sources and limitations. |

- The window title shows the scenario name, with a `•` before it when there
  are unsaved changes.
- If you close the window with unsaved changes, you are asked to **Save**,
  **Don't save** or **Cancel**.
- Files are written safely: to a temporary file first, then renamed. A crash
  cannot leave a half-written scenario.

### What a scenario contains

- the scenario name, start time and random seed;
- the region (name, rectangle, download time) and, optionally, the map data;
- a fingerprint of the road network (node count, link count, hash);
- the default vehicle mix;
- all devices as edited, including imported ones;
- all generators and destinations.

The simulation state (vehicle positions and the clock) is **not** saved. An
opened scenario starts at its start time.

### Opening and checking

When a file is opened, it is checked field by field. Each problem is reported
with the path to the field, for example:

```
$.generators[2].mix.car: must be ≤ 100
$.devices[0].plan.phases[1].green: must be a number, not a string
$.startTime: must be a local date-time like 2026-12-17T07:00:00
```

The app also checks these:

- a file from a **newer** version of the app is refused, with a message
  saying so;
- references must be valid, for example a generator on a road or a device at
  an intersection that exists;
- the road network must still match the fingerprint. If OpenStreetMap has
  changed since the file was saved without map data, you are warned that
  devices, generators and destinations may be in the wrong places. Any that
  refer to roads or intersections no longer in the network are listed.

### Format

The file is plain JSON:

```json
{
  "format": "honklab-scenario",
  "schemaVersion": 1,
  "name": "Ponce at Highland",
  "savedAt": "2026-12-17T14:03:11.000Z",
  "startTime": "2026-12-17T07:00:00",
  "seed": 12345,
  "region": { "name": "…", "bbox": { "south": 33.77, "west": -84.36, "north": 33.78, "east": -84.35 }, "fetchedAt": "…" },
  "mapData": { "elements": [ … ] },
  "network": { "nodes": 412, "links": 958, "hash": "3fa2c91b" },
  "defaultMix": { "car": 78, "pickup": 14, "singleUnitTruck": 4, "tractorTrailer": 3, "bus": 1 },
  "devices": [ … ],
  "generators": [ … ],
  "destinations": [ … ]
}
```

**Top-level fields.**

- `mapData` is the raw Overpass response, or `null` when saved without map
  data.
- `mapData` and `savedAt` are optional.
- Unknown keys are ignored.

**Generators.** Each has these fields:

- `id`, `name`, `link` (road segment id), `s` (meters along it), `enabled`;
- `count` and `unit` (`second`, `minute` or `hour`);
- `start` and `stop` (`YYYY-MM-DDTHH:MM`);
- `series`: `null`, or `{ intervalMinutes, rows: [{ start, count }] }`;
- `mix`;
- `routing` (`random` or `destinations`);
- `turnProbs`: `null` or `{ left, through, right }`;
- `destWeights`: destination id → weight.

**Destinations.** Each is one of two kinds:

- `{ id, name, kind: "point", link, s, weight }`;
- `{ id, name, kind: "boundary", node, weight }`.

**Devices.** Each has `type`: `signal`, `stop`, `yield`, `flashing` or
`roundabout`. Every device has `id` and `nodes`. A signal has a `plan` with:

- `offset`;
- `leftOnRed`;
- `phases`: each `{ green, yellow, allRed, movements }`;
- `approaches`: per approach, `turnOnRed` and `leftMode`.

The schema version will rise when the format changes. Older files will be
converted automatically when opened.

Files saved before the app was renamed HonkLab (`.trafficsim.json`, format
`trafficsim-scenario`) still open. They are saved in the new format.

---

## 12. Configuration reference

All tunable numbers are in two files:

- `config/defaults.json`: model and app settings;
- `config/rules-ga.json`: Georgia rule switches.

Units are SI (meters, seconds, m/s) unless the key says otherwise, as in `Mph`
or `Km2`.

How to change them:

- Restart the app after editing (from source).
- Rebuild after editing (packaged builds).

**Source column.**

- **spec**: the value comes from the specification.
- **assumed**: a modeling choice made during development, not fixed by the
  specification.

**Read column.**

- **No** means the app currently ignores the key. Changing it has no effect.
  Those keys are listed so the file is not misleading.

### `simulation`

| Key | Default | Unit | Read | Source | Meaning |
| --- | --- | --- | --- | --- | --- |
| `timestepSeconds` | 0.1 | s | yes | spec | Simulated time per step. Smaller is more accurate and slower. |
| `stepButtonSeconds` | 1 | s | yes | spec | How far **Step** advances. |
| `speedPresets` | 0.1 … 60, `"max"` | × real time | yes | spec | Entries in the **Speed** list. |
| `defaultSpeed` | 1 | × | yes | spec | Speed selected at startup. |
| `statsRefreshRealSeconds` | 1 | s (real) | **No** | spec | Intended statistics refresh interval. The refresh is fixed at 1 s. |
| `statsHistorySimSeconds` | 900 | s | yes | spec | The window for the charts and for the device **Passed** and **Delay** figures (15 min). |
| `statsHistoryIntervalSeconds` | 5 | s | yes | assumed | Chart sample interval. |
| `queueSpeedMps` | 2.0 | m/s | yes | assumed | A vehicle slower than this can count as queued. |
| `queueGapM` | 10 | m | yes | assumed | Maximum gap to the vehicle ahead for a vehicle to still count in the queue. |
| `gridlockTimeoutSeconds` | 120 | s | yes | spec | How long a circular wait lasts before the longest waiter enters anyway. |
| `dontBlockTheBox` | true | — | yes | spec | Do not enter an intersection without room beyond it. |
| `randomTurnTimeoutSeconds` | 3600 | s | yes | spec | Maximum time any vehicle stays in the network. Despite the name, it applies to all routing modes. |
| `turnSpeedMph.left` / `right` / `uturn` | 15 / 12 / 8 | mph | yes | spec | Speed through turns. |
| `routeLookaheadM` | 300 | m | yes | assumed | How far along its route a vehicle looks for leaders, signals and stops. |
| `insertionMinGapM` | 2.0 | m | **No** | spec | Intended minimum gap at insertion. Insertion uses `idm.minGapM` instead (the same value). |

### `region`

| Key | Default | Unit | Read | Source | Meaning |
| --- | --- | --- | --- | --- | --- |
| `warnAreaKm2` | 5 | km² | yes | spec | Show a warning above this area. |
| `maxAreaKm2` | 25 | km² | yes | spec | Refuse regions larger than this. |
| `nominatimMinIntervalMs` | 1000 | ms | yes | spec | Minimum time between place searches, as the Nominatim usage policy requires. |
| `overpassEndpoints` | two public servers | URL list | yes | spec | Road data servers, tried in order. |
| `overpassTimeoutSeconds` | 90 | s | yes | spec | Time limit for one download. |

### `network`

| Key | Default | Unit | Read | Source | Meaning |
| --- | --- | --- | --- | --- | --- |
| `deviceSnapDistanceM` | 30 | m | yes | assumed | An OSM signal or sign within this distance of an intersection is moved to it. |
| `signalMergeDistanceM` | 40 | m | yes | assumed | Signal nodes this close together form one controller. |
| `throughAngleDeg` | 35 | degrees | yes | assumed | A movement turning less than this is "through". More is a left or a right. |
| `stopLineMarginM` | 1.0 | m | yes | assumed | How far the stop line sits back from the intersection edge. |

### `roadClasses`

One entry per OSM `highway` value: `motorway`, `trunk`, `primary`,
`secondary`, `tertiary`, `unclassified`, `residential`, `living_street`,
`service`, and the `_link` ramps of the first five.

| Key | Unit | Read | Source | Meaning |
| --- | --- | --- | --- | --- |
| `speedMph` | mph | yes | spec | Speed limit when the road has no `maxspeed` tag. |
| `lanesPerDirection` | lanes | yes | spec | Lanes per direction when the road has no `lanes` tags. |

The set of imported classes is fixed in the code (`src/sim/network/osm-tags.js`).
Adding a class to this table does not import it. Roads tagged `access=no` or
`motor_vehicle=no` are skipped.

### `laneWidthMeters`

| Default | Read | Meaning |
| --- | --- | --- |
| 3.5 m | yes | Lane width, used for drawing and for intersection geometry. |

### `vehicleTypes`

There is one entry per type: `car`, `pickup`, `singleUnitTruck`,
`tractorTrailer` and `bus`. The values are listed in [9.1](#91-vehicles).

| Key | Unit | Meaning |
| --- | --- | --- |
| `label` | — | Name shown in the app. |
| `lengthM` | m | Vehicle length. Affects queues, gaps and room checks. |
| `widthM` | m | Vehicle width. Used only for drawing. |
| `maxAccel` | m/s² | IDM maximum acceleration. |
| `comfortDecel` | m/s² | IDM comfortable braking. It is also the yellow-light test: stop if possible at this rate. |
| `timeHeadway` | s | IDM desired time gap to the vehicle ahead. |
| `heavy` | true/false | Heavy vehicles never exceed the speed limit (see `desiredSpeedFactor.heavyMax`). |

All are read. All values are from the spec.

### `defaultVehicleMixPercent`

The percentage of each type in a new scenario's default mix. The values must
total 100. Read; values from the spec.

### `idm`

| Key | Default | Unit | Read | Source | Meaning |
| --- | --- | --- | --- | --- | --- |
| `minGapM` | 2.0 | m | yes | spec | Gap kept to the vehicle ahead when stopped. Also the minimum gap at insertion. |
| `maxBrakingMps2` | 7.0 | m/s² | yes | spec | Hardest braking allowed, for emergencies. |
| `accelExponent` | 4 | — | yes | spec | IDM acceleration exponent. Higher values keep acceleration strong closer to the desired speed. |

### `desiredSpeedFactor`

Each driver's desired speed is the speed limit times a factor drawn from a
normal distribution.

| Key | Default | Read | Source | Meaning |
| --- | --- | --- | --- | --- |
| `mean` | 1.0 | yes | spec | Mean factor. |
| `stdDev` | 0.08 | yes | spec | Standard deviation. |
| `min` / `max` | 0.8 / 1.2 | yes | spec | The factor is clipped to this range. |
| `heavyMax` | 1.0 | yes | spec | Upper limit for heavy vehicles. |

### `laneChange`

| Key | Default | Unit | Read | Source | Meaning |
| --- | --- | --- | --- | --- | --- |
| `mandatoryLookaheadM` | 150 | m | yes | spec | Distance before a turn from which a vehicle moves to a lane serving it. |
| `mobilPoliteness` | 0.3 | — | yes | spec | MOBIL politeness: the weight given to the effect on other drivers (0 = selfish, 1 = altruistic). |
| `mobilThresholdMps2` | 0.2 | m/s² | yes | spec | Minimum gain for a discretionary change. |
| `mobilSafeDecelMps2` | 4.0 | m/s² | yes | spec | Hardest braking a change may force on the new follower. |
| `discretionaryIntervalSeconds` | 0.5 | s | yes | assumed | How often each vehicle considers a discretionary change. |
| `cooldownSeconds` | 3.0 | s | yes | assumed | Minimum time between two changes by one vehicle. |
| `durationSeconds` | 2.0 | s | yes | assumed | Time a change takes. During it, the vehicle occupies both lanes. |
| `minGapM` | 1.0 | m | yes | assumed | Minimum bumper-to-bumper gap for any change. |
| `passingLookbackM` | 60 | m | yes | assumed | Range behind in which a faster vehicle makes a left-lane driver move right (passing-lane law). |
| `courtesySpeedMps` | 5.0 | m/s | yes | assumed | Drivers slower than this let a merging vehicle in. |
| `courtesyGapM` | 15 | m | yes | assumed | …when the merging vehicle is within this distance ahead. |
| `giveUpSeconds` | 5.0 | s | yes | assumed | After waiting this long for a mandatory change, a vehicle accepts tighter gaps (braking up to `idm.maxBrakingMps2`). A random-turn driver may take another turn instead. |

### `signals`

These are the defaults for new and imported signals. Each signal's own plan can
override them in the editor.

| Key | Default | Unit | Read | Source | Meaning |
| --- | --- | --- | --- | --- | --- |
| `greenSeconds` | 30 | s | yes | spec | Green per phase. |
| `yellowSecondsUpTo35Mph` | 4 | s | yes | spec | Yellow on approaches with a limit of 35 mph or less. |
| `yellowSecondsAbove35Mph` | 5 | s | yes | spec | Yellow on faster approaches. |
| `allRedSeconds` | 2 | s | yes | spec | All-red per phase. |
| `offsetSeconds` | 0 | s | yes | spec | Plan offset. |
| `rightOnRedAllowed` | true | — | yes | spec | The default for each approach's **Turn on red** box. |
| `leftOnRedOneWayAllowed` | true | — | yes | spec | The default for the signal's **Left on red from a one-way onto a one-way** box. |

### `stopSign`

| Key | Default | Unit | Read | Source | Meaning |
| --- | --- | --- | --- | --- | --- |
| `minStopSeconds` | 1.0 | s | yes | spec | The default **Min stop**. |
| `startupGapSeconds` | 2.0 | s | yes | spec | The default **Start-up gap**. |

### `gapAcceptance`

| Key | Default | Unit | Read | Source | Meaning |
| --- | --- | --- | --- | --- | --- |
| `criticalGapSeconds.leftFromMajor` | 4.1 | s | yes | spec | Permissive left from the major road across oncoming traffic. |
| `criticalGapSeconds.rightFromMinor` | 6.2 | s | yes | spec | Right turn from a stop or yield approach. |
| `criticalGapSeconds.throughFromMinor` | 6.5 | s | yes | spec | Through from a stop or yield approach. |
| `criticalGapSeconds.leftFromMinor` | 7.1 | s | yes | spec | Left from a stop or yield approach. |
| `followUpHeadwaySeconds.min` / `max` | 2.2 / 4.0 | s | **No** | spec | Intended follow-up headway range. The model uses the **Start-up gap** and car following instead. |

### `intersection`

| Key | Default | Unit | Read | Source | Meaning |
| --- | --- | --- | --- | --- | --- |
| `roundaboutEntryCriticalGapSeconds` | 4.5 | s | yes | assumed | Gap needed to enter a roundabout. |
| `mergeCriticalGapSeconds` | 3.0 | s | yes | assumed | Gap needed to merge where roads join. |
| `arrivalTieSeconds` | 1.0 | s | yes | assumed | At uncontrolled intersections, arrivals this close count as simultaneous, and the vehicle on the right goes first. |
| `stopTieSeconds` | 0.5 | s | yes | assumed | The same tie rule for stops at an all-way stop. |
| `standoffSeconds` | 3.0 | s | yes | assumed | A stopped vehicle that has been blocked this long no longer holds up the others, so a standoff can resolve. |
| `atStopLineM` | 2.5 | m | yes | assumed | How close to the line counts as "at the stop line". |
| `stopRestM` | 0.5 | m | yes | assumed | How far before the line a stopping vehicle comes to rest. |
| `approachScanM` | 150 | m | yes | assumed | How far up each conflicting approach a yielding vehicle looks for traffic. |

### `routing`

| Key | Default | Read | Source | Meaning |
| --- | --- | --- | --- | --- |
| `turnProbabilities.default` | left 0.2, through 0.6, right 0.2 | yes | spec | Turn weights for random-turn vehicles. |
| `turnProbabilities.byClass` | `{}` | yes | spec | Optional weights per class of the road the vehicle is on. |

An example of a `byClass` entry:

```json
"byClass": { "primary": { "left": 0.15, "through": 0.7, "right": 0.15 } }
```

Classes not listed use the default. A generator's own turn probabilities
override both. The value is empty because guessing per-class values made
congested networks worse.

### `generator`

| Key | Default | Read | Meaning |
| --- | --- | --- | --- |
| `defaultFlowUnit` | `"hour"` | yes | The flow unit selected for new generators. |
| `laneChoice` | `"proportionalFreeSpace"` | **No** | The only lane choice method implemented. Other values are ignored. |

### `config/rules-ga.json`

| Key | Value | Read | Meaning |
| --- | --- | --- | --- |
| `state` | `"GA"` | no | Label. |
| `rightTurnOnRed.allowed` | true | **yes** | When false, right turn on red is never allowed, whatever the signal settings. |
| `leftTurnOnRed.allowed` | true | **yes** | When false, left on red is never allowed. |
| `rightTurnOnRed.requiresFullStop`, `leftTurnOnRed.requiresFullStop`, `leftTurnOnRed.onlyOneWayToOneWay` | true | no | Built into the model; always applied. |
| `drivingSide` | `"right"` | no | Built in. Only right-hand traffic is modeled. |
| `passingLaneLaw` | true | no | Built in (see [9.3](#93-lanes-and-lane-changes)). |
| `yellow`, `allWayStop`, `uncontrolled`, `roundabout` | — | no | These describe the rules in [9.4](#94-right-of-way-at-intersections), which are built into the model. |
| `statutorySpeedLimitsMph` | 30 / 55 / 70 | no | For reference. Untagged roads use `roadClasses.*.speedMph`. |

The file is laid out so another state could be added as a sibling file. Today
only the two `allowed` switches are read.

---

## 13. Files the app keeps

The app stores its files in the operating system's user-data folder:

| OS | Folder |
| --- | --- |
| Linux | `~/.config/HonkLab/` |
| macOS | `~/Library/Application Support/HonkLab/` |
| Windows | `%APPDATA%\HonkLab\` |

| Path | Contents |
| --- | --- |
| `cache/regions/` | Downloaded road data. There is one `.osm.json` and one `.meta.json` per region, and only the newest download of each region is kept. These are the **Saved regions**. Delete files here to free space. |
| `cache/tiles/` | Cached background map tiles. |
| `recent.json` | The **Open recent** list. |

Setting the `HONKLAB_USER_DATA` environment variable before starting the
app makes it use another folder.

Scenarios are saved wherever you choose. The default folder is your Documents
folder.

---

## 14. Known limitations

- **Uncalibrated.** The parameters are defaults, not fitted to observed
  traffic.
- **Fixed-time signals only.** There is no actuation, detection, or
  coordination beyond offsets.
- **No pedestrians, cyclists, parking or transit stops.** Buses drive like
  heavy vehicles and do not stop.
- **No rerouting.** Fixed-destination vehicles keep the route chosen at
  insertion, even in heavy congestion.
- **Map quality.** Results depend on OSM data. Missing `lanes`, `turn:lanes`
  or `maxspeed` tags fall back to class defaults. Badly mapped intersections
  can give odd movements. Check the **Import summary**.
- **Severe overload.** Very heavy demand can lock up a cluster of short links.
  The gridlock rule usually clears it. In rare cases vehicles stay until the
  1-hour timeout removes them.
- **No vehicle inspector.** You cannot click a single vehicle to see its
  details.
- **Packaged builds.** Builds are unsigned and use the default Electron icon.
  Changing the configuration requires a rebuild.

Report problems and suggestions at
<https://github.com/jcwoods/honklab/issues>.
