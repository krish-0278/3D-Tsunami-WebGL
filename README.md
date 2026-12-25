# 3D Tsunami & Coastal Wave Surge Simulator

An interactive 3D WebGL simulation built with **Three.js** (ES modules via CDN, zero build tools) that models deep-water tsunami propagation, bathymetric wave shoaling, seawall defense interaction, and coastal town inundation.

---

## Features

### 1. Ocean Wave Physics & Coastal Terrain
- **Dynamic Procedural Ocean Mesh:** High-resolution `176 × 176` grid updated in real time with ambient multi-directional ocean swell and triggered tsunami wave trains.
- **Bathymetric Shoaling & Drawdown:** Simulates deep-water propagation ($c = \sqrt{g \cdot h}$), leading N-wave drawdown trough, wavelength compression, asymmetric wave steepening, and crest amplification via Green's Law as seabed depth decreases.
- **Coastal Surge & Inundation:** Models bore run-up across the sandy beach and coastal town plateau, attenuated by slope and land friction.
- **3D Coastal Environment:** Sloping bathymetry from abyssal depths (`-54 m`) across the continental shelf up to a sandy bay, flanked by rocky headlands, a coastal town (procedural buildings with facade textures, road network, harbor pier, and trees), and a toggleable **`7.8 m` concrete seawall** with buttresses and warning beacons.
- **Foam & Spray Particle System (`THREE.Points`):** Procedural `2,400`-particle spray system erupting along breaking shoaling crests, seawall impact zones, and advancing surge fronts.

### 2. Atmospheric & Bathymetric Environment
- **Coastal Lighting & Haze:** Shadow-casting `DirectionalLight` sun (`PCFSoftShadowMap`), `HemisphereLight`, fill lighting, gradient sky dome, `FogExp2` atmospheric haze, and `ACESFilmicToneMapping`.
- **Depth-Based Ocean Gradient:** Smooth vertex-color transition from deep offshore navy (`#051a36`) through mid-ocean teal to translucent nearshore turquoise (`#1ec8be`) and whitecap foam.
- **Toggleable Bathymetry & Flood Markers:** Marching-squares contour lines at `-50 m` to `-5 m` (bathymetric depth) and `+2 m` to `+15 m` (flood-zone elevations), paired with projected 3D labels.

### 3. Camera, Raycasting & Live HUD
- **OrbitControls & Camera Presets:** Smooth damped orbit/zoom, preset viewpoints (**Aerial Overview**, **Offshore Origin**, **Beachfront**, **Town Center**), and a **Reset Camera** button.
- **Interactive Raycasting (`THREE.Raycaster`):** Click any floating **Sensor Buoy** (`Offshore Abyssal`, `Continental Shelf`, `Nearshore Shoaling`) or **Coastal Landmark** (`Sandy Beach`, `Concrete Seawall`, `West Harbor Pier`, `Town Center Plaza`, `East Rocky Headland`)—or use the quick-focus chips—to glide the camera and inspect live telemetry.
- **Translucent Dark HUD:** Trigger/re-trigger or reset the tsunami, pause/resume, adjust earthquake magnitude (`6.5`–`9.5 Mw`) and simulation speed (`0x`–`5x`), toggle the seawall and bathymetry overlays, and monitor live **Wave Height**, **Propagation Speed**, **Water Depth**, **Inundation Reach**, and **Impact Insights**.

---

## Project Structure

```text
3D-Tsunami-WebGL/
├── index.html   # Viewport mount, Three.js CDN importmap, HUD & telemetry markup
├── style.css    # Translucent glassmorphic HUD styling, controls, and 3D labels
├── main.js      # Three.js scene, terrain, physics, particles, raycaster & UI logic
└── README.md    # Project documentation
```

---

## Getting Started

No bundler, Node.js installation, or build step is required. Because `index.html` uses ES modules (`<script type="module">`) and an `importmap`, serve the files over a local HTTP server rather than opening via `file://`.

### Run Locally with Python

```bash
# 1. Clone the repository
git clone https://github.com/krish-0278/3D-Tsunami-WebGL.git
cd 3D-Tsunami-WebGL

# 2. Start a local static server
python -m http.server 8765
```

Then open **`http://localhost:8765`** in a modern WebGL-capable browser (Chrome, Edge, or Firefox).

> **Note:** An active internet connection is required on load to fetch Three.js (`v0.170.0`) from `cdn.jsdelivr.net`.

---

## Simulation Controls

| Control | Function |
| --- | --- |
| **Trigger Tsunami / Reset** | Launches a seismic fault pulse at `z = -124` or resets the sea state |
| **Earthquake Magnitude (`6.5`–`9.5 Mw`)** | Scales offshore amplitude, wavelength, and surge/overtopping intensity |
| **Simulation Speed (`0x`–`5x`)** | Controls playback rate alongside **Pause / Resume** |
| **Camera Viewpoint / Reset Camera** | Glides smoothly between preset angles or returns to Aerial Overview |
| **Coastal Defense (Seawall)** | Toggles the `7.8 m` beachfront barrier to compare defended vs. undefended surge |
| **Bathymetry & Labels** | Toggles depth/flood contour lines, depth legend, and 3D sensor/zone labels |

---

## Tech Stack

- **Three.js (`v0.170.0`)** — WebGL rendering, `OrbitControls`, `Raycaster`, procedural `BufferGeometry`, `THREE.Points`
- **HTML5 / CSS3** — Responsive glassmorphic HUD overlay and projected 3D labels
- **Vanilla JavaScript (ES Modules)** — Bathymetry model, shoaling/inundation solver, and UI state management
