import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

// ============================================================================
// Constants & Configuration
// ============================================================================
const WORLD_SIZE = 280;
const HALF_WORLD = WORLD_SIZE / 2; // 140
const GRID_SEGMENTS = 176;
const GRAVITY = 9.81;

const SEAWALL_Z = 21.5;
const SEAWALL_HALF_WIDTH = 62;
const SEAWALL_CREST_Y = 7.8; // ~7.8 m above mean sea level (wall structure ~5m above 2.8m berm)

const CAMERA_PRESETS = {
  aerial: {
    pos: new THREE.Vector3(88, 64, 108),
    target: new THREE.Vector3(0, 2, 10),
  },
  offshore: {
    pos: new THREE.Vector3(-28, 26, -134),
    target: new THREE.Vector3(0, 3, 12),
  },
  beachfront: {
    pos: new THREE.Vector3(44, 11.5, 29),
    target: new THREE.Vector3(-8, 3.2, -26),
  },
  town: {
    pos: new THREE.Vector3(20, 17, 82),
    target: new THREE.Vector3(0, 3.5, -14),
  },
};

// ============================================================================
// Deterministic Math & Terrain / Bathymetry Model
// ============================================================================
function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function hash2D(x, z) {
  const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function valueNoise2D(x, z) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);

  const a = hash2D(ix, iz);
  const b = hash2D(ix + 1, iz);
  const c = hash2D(ix, iz + 1);
  const d = hash2D(ix + 1, iz + 1);

  return lerp(lerp(a, b, ux), lerp(c, d, ux), uz);
}

function fbm(x, z, octaves = 4) {
  let value = 0;
  let amp = 0.5;
  let freq = 1;
  for (let i = 0; i < octaves; i++) {
    value += amp * (valueNoise2D(x * freq, z * freq) * 2 - 1);
    freq *= 2.05;
    amp *= 0.5;
  }
  return value;
}

function getShorelineZ(x) {
  // Gentle natural bay curve: slightly recessed at center, curving forward near headlands
  return 2.8 * Math.cos(clamp(x / 68, -1, 1) * Math.PI * 0.5) - 1.4;
}

function getTerrainHeight(x, z) {
  const shoreZ = getShorelineZ(x);
  const dz = z - shoreZ;

  let h = 0;

  if (dz < -82) {
    // Abyssal zone (-54 m to -40 m)
    const t = smoothstep(-142, -82, dz);
    h = lerp(-54, -40, t);
  } else if (dz < -44) {
    // Continental slope & shelf break (-40 m to -14 m)
    const t = smoothstep(-82, -44, dz);
    h = lerp(-40, -14, t);
  } else if (dz < 0) {
    // Nearshore shoaling shelf (-14 m to 0 m)
    const t = smoothstep(-44, 0, dz);
    h = lerp(-14, 0, t);
  } else if (dz < 21) {
    // Sandy beach face (0 m to +2.7 m)
    const t = dz / 21;
    h = 2.7 * Math.pow(t, 0.92);
  } else if (dz < 85) {
    // Coastal promenade & town plateau (+2.7 m to +7.6 m)
    const t = (dz - 21) / 64;
    h = lerp(2.7, 7.6, t);
  } else {
    // Rising foothills & inland ridge (+7.6 m to +27 m)
    const t = smoothstep(85, 142, dz);
    h = lerp(7.6, 26.5, t);
    h += fbm(x * 0.035, z * 0.035, 3) * 3.2 * t;
  }

  // Subtle seabed bathymetric ripples offshore
  if (dz < -5) {
    const seaMask = smoothstep(-5, -22, dz);
    h += fbm(x * 0.03, z * 0.03, 2) * 1.4 * seaMask;
  }

  // Flanking rocky coastal headlands / cliffs (|x| > 64)
  const absX = Math.abs(x);
  if (absX > 60 && z > -42) {
    const lateralT = smoothstep(60, 96, absX);
    const crossT = smoothstep(-42, 12, z);
    const cliffNoise = (fbm(x * 0.06, z * 0.06, 4) * 0.5 + 0.5) * 9.5;
    const cliffRise = lateralT * crossT * (19 + cliffNoise);
    h = Math.max(h, h * (1 - lateralT * 0.45) + cliffRise);
  }

  return h;
}

// ============================================================================
// Simulation State
// ============================================================================
const simState = {
  active: false,
  paused: false,
  elapsed: 0, // simulation seconds since trigger
  magnitude: 8.5,
  speed: 1.0,
  seawallEnabled: true,
  bathymetryEnabled: true,
  crestZ: -124, // primary crest position in world Z
  maxInundationDist: 0,
  phaseLabel: "Calm Sea / Ready",
  phaseSeverity: "ready", // ready | alert | danger
  selectedTargetId: "global",
  cameraTransition: null,
};

// Wave physics helpers

function getMagnitudeParams(mw) {
  // Normalized 0..1 from 6.5..9.5
  const norm = clamp((mw - 6.5) / 3.0, 0, 1);
  // Offshore amplitude scales strongly with moment magnitude
  const offshoreAmp = 0.65 * Math.pow(2.42, mw - 6.5); // ~0.65m at 6.5, ~4.0m at 8.5, ~9.4m at 9.5
  const halfWidth = lerp(11.5, 22.0, norm); // longer wavelength for larger quakes
  const speedBoost = lerp(0.88, 1.24, norm);
  const label =
    mw >= 9.0
      ? "Mega-Tsunami"
      : mw >= 8.0
      ? "Great"
      : mw >= 7.3
      ? "Major"
      : "Moderate";
  return { norm, offshoreAmp, halfWidth, speedBoost, label };
}

function getEffectiveDepth(z) {
  // Average center-bay depth for cross-shore wave propagation
  const bed = getTerrainHeight(0, z);
  return Math.max(0.6, -bed);
}

function getVisualCelerity(z) {
  // Shallow-water phase speed scaled cleanly to viewport meters/sec
  const depth = getEffectiveDepth(z);
  const physSpeedMs = Math.sqrt(GRAVITY * depth); // true m/s (e.g. ~22 m/s at 50m)
  // Scale to visual units/sec so offshore->shore takes ~18-24s at 1x speed
  const { speedBoost } = getMagnitudeParams(simState.magnitude);
  const visualSpeed = (4.2 + 0.36 * physSpeedMs) * speedBoost;
  return { visualSpeed, physSpeedMs };
}

function evaluateCrossShoreWave(x, z, time) {
  const ambient =
    Math.sin(x * 0.09 + z * 0.14 - time * 1.45) * 0.14 +
    Math.cos(x * 0.15 - z * 0.11 - time * 1.1) * 0.09 +
    Math.sin(z * 0.24 - time * 2.1 + Math.sin(x * 0.05) * 1.5) * 0.06;

  if (!simState.active) {
    return {
      waveElev: ambient,
      steepness: 0,
      breaking: 0,
      boreFront: 0,
    };
  }

  const { offshoreAmp, halfWidth, norm } = getMagnitudeParams(simState.magnitude);
  const cZ = simState.crestZ;

  // Bay focusing / headland diffraction: waves refract slightly around cliffs
  const absX = Math.abs(x);
  const lateralAtten = absX > 66 ? lerp(1.0, 0.72, smoothstep(66, 120, absX)) : 1.0;
  const bayFocus = 1.0 + 0.1 * Math.cos(clamp(x / 60, -1, 1) * Math.PI * 0.5);

  const bedY = getTerrainHeight(x, z);
  const localDepth = Math.max(0.75, -bedY);
  const deepDepth = 48.0;

  // Green's Law shoaling factor: H ~ h^(-1/4), capped smoothly before breaking
  const rawShoal = Math.pow(deepDepth / localDepth, 0.27);
  const shoalFactor = clamp(rawShoal, 1.0, 2.75 + norm * 0.45);

  // Wavelength compression in shallow water
  const widthCompress = clamp(Math.pow(localDepth / deepDepth, 0.28), 0.36, 1.0);
  const localW = halfWidth * widthCompress;

  // Asymmetric skewed N-wave: leading drawdown trough + steep shoaling crest
  const d = z - cZ;
  const skewD = d > 0 ? d * (1.0 + (1.0 - widthCompress) * 1.5) : d * 0.85;
  const primaryCrest = Math.exp(-(skewD * skewD) / (2 * localW * localW));

  // Leading drawdown trough ahead of the crest (classic tsunami sea-level recession)
  const troughOffset = localW * 1.55;
  const dt = z - (cZ + troughOffset);
  const troughFade = 1.0 - smoothstep(-5, 22, z); // trough fades once bore climbs onto beach
  const leadingTrough =
    -0.42 * troughFade * Math.exp(-(dt * dt) / (2 * (localW * 0.85) ** 2));

  // Secondary trailing tsunami wave train
  const d2 = z - (cZ - halfWidth * 3.1);
  const secondaryCrest =
    0.48 * Math.exp(-(d2 * d2) / (2 * (localW * 1.1) ** 2));

  // Tertiary wave pulse
  const d3 = z - (cZ - halfWidth * 5.8);
  const tertiaryCrest =
    0.25 * Math.exp(-(d3 * d3) / (2 * (localW * 1.2) ** 2));

  let tsunamiY =
    offshoreAmp *
    shoalFactor *
    lateralAtten *
    bayFocus *
    (primaryCrest + leadingTrough + secondaryCrest + tertiaryCrest);

  // Seawall interaction: reflection + blocking/overtopping across the bayfront
  const wallProtectsX = absX < SEAWALL_HALF_WIDTH;
  let wallImpact = 0;

  if (simState.seawallEnabled && wallProtectsX) {
    // Peak surge pressure at seawall position (z = SEAWALL_Z)
    const dWall = SEAWALL_Z - cZ;
    const skewWall = dWall > 0 ? dWall * 1.45 : dWall * 0.85;
    const crestAtWall =
      Math.exp(-(skewWall * skewWall) / (2 * (halfWidth * 0.42) ** 2)) +
      0.45 *
        Math.exp(
          -((SEAWALL_Z - (cZ - halfWidth * 3.1)) ** 2) /
            (2 * (halfWidth * 0.5) ** 2)
        );
    const incidentHeightAtWall =
      offshoreAmp * (2.6 + norm * 0.35) * bayFocus * crestAtWall;

    const wallEffectiveHeight = SEAWALL_CREST_Y; // 7.8 m above MSL
    const overtopExcess = Math.max(0, incidentHeightAtWall - wallEffectiveHeight);

    // Impact splash zone right in front of seawall
    if (z >= 10 && z <= SEAWALL_Z + 2 && incidentHeightAtWall > 2.2) {
      wallImpact = smoothstep(10, SEAWALL_Z, z) * clamp(incidentHeightAtWall / 10, 0, 1);
    }

    if (z > SEAWALL_Z) {
      // Behind seawall: blocked unless wave overtops wall crest
      const overtopFraction =
        incidentHeightAtWall > 0.01 ? overtopExcess / incidentHeightAtWall : 0;
      tsunamiY *= overtopFraction * 0.85;
    } else if (cZ > SEAWALL_Z - 6 && z < SEAWALL_Z) {
      // Seaward reflection surge piling up against the wall face
      const distFromWall = SEAWALL_Z - z;
      const pileUp =
        Math.exp(-(distFromWall * distFromWall) / 140) *
        Math.min(incidentHeightAtWall * 0.32, 3.8);
      tsunamiY += pileUp;
    }
  }

  // Coastal inundation bore run-up smoothing on land (z > 0)
  let boreFront = 0;
  if (z > 0 && tsunamiY > 0.15) {
    // Land slope resistance gradually attenuates bore inland
    const inlandDist = Math.max(0, z - getShorelineZ(x));
    const friction = Math.exp(-inlandDist / lerp(52, 115, norm));
    tsunamiY *= friction;
    // Detect advancing bore front edge
    if (cZ > -10 && Math.abs(z - cZ) < 9) {
      boreFront = clamp(tsunamiY / 4.0, 0, 1);
    }
  }

  // Wave steepness & breaking indicator (shoaling crest in depth < 16 m)
  const nearShoreBreak =
    smoothstep(18, 2.5, localDepth) * primaryCrest * clamp(offshoreAmp * shoalFactor / 4.5, 0.25, 1.3);
  const steepness = clamp(nearShoreBreak + wallImpact * 0.9, 0, 1.5);

  // Damp ambient swell inside dry/shallow inland areas
  const waterMask = smoothstep(2.5, -2.0, bedY);
  const waveElev = tsunamiY + ambient * waterMask;

  return {
    waveElev,
    steepness,
    breaking: nearShoreBreak,
    boreFront,
  };
}

// ============================================================================
// Three.js Scene, Renderer, Camera & Lighting Setup
// ============================================================================
const container = document.getElementById("canvas-container");

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  powerPreference: "high-performance",
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
container.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b1f36);
scene.fog = new THREE.FogExp2(0x132b45, 0.0026);

const camera = new THREE.PerspectiveCamera(
  48,
  window.innerWidth / window.innerHeight,
  0.5,
  900
);
camera.position.copy(CAMERA_PRESETS.aerial.pos);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.target.copy(CAMERA_PRESETS.aerial.target);
controls.minDistance = 16;
controls.maxDistance = 260;
controls.maxPolarAngle = Math.PI * 0.485;
controls.minPolarAngle = 0.12;

// Cancel automated camera glide when user grabs the viewport
controls.addEventListener("start", () => {
  simState.cameraTransition = null;
});

// Lighting
const hemiLight = new THREE.HemisphereLight(0x9bd8ff, 0x3b3328, 0.92);
scene.add(hemiLight);

const sunLight = new THREE.DirectionalLight(0xfff4df, 2.35);
sunLight.position.set(110, 125, -55);
sunLight.castShadow = true;
sunLight.shadow.mapSize.width = 2048;
sunLight.shadow.mapSize.height = 2048;
sunLight.shadow.camera.near = 20;
sunLight.shadow.camera.far = 380;
const dShadow = 148;
sunLight.shadow.camera.left = -dShadow;
sunLight.shadow.camera.right = dShadow;
sunLight.shadow.camera.top = dShadow;
sunLight.shadow.camera.bottom = -dShadow;
sunLight.shadow.bias = -0.0005;
scene.add(sunLight);

const fillLight = new THREE.DirectionalLight(0x4ea8de, 0.45);
fillLight.position.set(-90, 40, 90);
scene.add(fillLight);

// Subtle sky dome gradient
function createSkyDome() {
  const skyGeo = new THREE.SphereGeometry(480, 32, 20);
  const pos = skyGeo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const topCol = new THREE.Color(0x0b2545);
  const midCol = new THREE.Color(0x2b628c);
  const horCol = new THREE.Color(0x6da6c4);
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const yNorm = clamp(pos.getY(i) / 480, 0, 1);
    if (yNorm < 0.28) {
      tmp.lerpColors(horCol, midCol, yNorm / 0.28);
    } else {
      tmp.lerpColors(midCol, topCol, (yNorm - 0.28) / 0.72);
    }
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  skyGeo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  const skyMat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
  return new THREE.Mesh(skyGeo, skyMat);
}
scene.add(createSkyDome());

// ============================================================================
// Procedural Textures (Zero external image URLs)
// ============================================================================
function createFoamTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
  grad.addColorStop(0, "rgba(255, 255, 255, 1.0)");
  grad.addColorStop(0.42, "rgba(235, 250, 255, 0.8)");
  grad.addColorStop(0.75, "rgba(180, 235, 250, 0.28)");
  grad.addColorStop(1, "rgba(180, 235, 250, 0.0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function createBuildingFacadeTexture(baseHex, litHex) {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, 128, 128);

  const cols = 4;
  const rows = 6;
  const padX = 8;
  const padY = 6;
  const winW = (128 - padX * (cols + 1)) / cols;
  const winH = (128 - padY * (rows + 1)) / rows;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const lit = hash2D(r * 13.7 + c, baseHex.length * 7.1) > 0.42;
      ctx.fillStyle = lit ? litHex : "#1c2d42";
      ctx.fillRect(
        padX + c * (winW + padX),
        padY + r * (winH + padY),
        winW,
        winH
      );
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

// ============================================================================
// 1. Sloping Bathymetry & Coastal Terrain Mesh
// ============================================================================
function createTerrainMesh() {
  const geo = new THREE.PlaneGeometry(
    WORLD_SIZE,
    WORLD_SIZE,
    GRID_SEGMENTS,
    GRID_SEGMENTS
  );
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);

  const cAbyss = new THREE.Color(0x0c1b2a);
  const cShelf = new THREE.Color(0x1f4959);
  const cWetSand = new THREE.Color(0xa68b5b);
  const cDrySand = new THREE.Color(0xe1c78f);
  const cTownGrass = new THREE.Color(0x4b7744);
  const cTownPad = new THREE.Color(0x5d6770);
  const cHill = new THREE.Color(0x3a6136);
  const cRock = new THREE.Color(0x5c6066);
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const y = getTerrainHeight(x, z);
    pos.setY(i, y);

    const absX = Math.abs(x);
    const shoreZ = getShorelineZ(x);
    const dz = z - shoreZ;

    if (y < -25) {
      tmp.lerpColors(cAbyss, cShelf, smoothstep(-54, -25, y));
    } else if (y < -1.5) {
      tmp.lerpColors(cShelf, cWetSand, smoothstep(-25, -1.5, y));
    } else if (y < 0.7) {
      tmp.lerpColors(cWetSand, cDrySand, smoothstep(-1.5, 0.7, y));
    } else if (dz < 21.5 && absX < 68) {
      // Sandy beach
      tmp.copy(cDrySand);
    } else if (absX >= 68 && y > 6) {
      // Rocky headlands
      tmp.lerpColors(cHill, cRock, smoothstep(6, 18, y));
    } else if (dz >= 21.5 && dz < 86 && absX < 62) {
      // Town zone: subtle asphalt/urban ground tint
      const urbanNoise = valueNoise2D(x * 0.12, z * 0.12);
      tmp.lerpColors(cTownGrass, cTownPad, 0.45 + 0.35 * urbanNoise);
    } else {
      tmp.lerpColors(cTownGrass, cHill, smoothstep(6, 22, y));
    }

    // Subtle micro-variation
    const grain = (hash2D(x * 0.7, z * 0.7) - 0.5) * 0.04;
    colors[i * 3] = clamp(tmp.r + grain, 0, 1);
    colors[i * 3 + 1] = clamp(tmp.g + grain, 0, 1);
    colors[i * 3 + 2] = clamp(tmp.b + grain, 0, 1);
  }

  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.9,
    metalness: 0.04,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.castShadow = true;
  return mesh;
}
const terrainMesh = createTerrainMesh();
scene.add(terrainMesh);

// ============================================================================
// 2. Coastal Town, Roads, Pier, Trees, Cliffs & Toggleable Seawall
// ============================================================================
const townGroup = new THREE.Group();
scene.add(townGroup);

function buildRoadsAndPier() {
  const roadMat = new THREE.MeshStandardMaterial({
    color: 0x262c34,
    roughness: 0.88,
  });
  const stripeMat = new THREE.MeshStandardMaterial({
    color: 0xe6c86e,
    roughness: 0.6,
  });

  function placeRoadSegment(x1, z1, x2, z2, width) {
    const len = Math.hypot(x2 - x1, z2 - z1);
    const steps = Math.max(2, Math.ceil(len / 3));
    for (let s = 0; s < steps; s++) {
      const t0 = s / steps;
      const t1 = (s + 1) / steps;
      const mx = lerp(x1, x2, (t0 + t1) * 0.5);
      const mz = lerp(z1, z2, (t0 + t1) * 0.5);
      const segLen = len / steps + 0.15;
      const my = getTerrainHeight(mx, mz) + 0.08;

      const geo = new THREE.BoxGeometry(width, 0.16, segLen);
      const mesh = new THREE.Mesh(geo, roadMat);
      mesh.position.set(mx, my, mz);
      mesh.rotation.y = Math.atan2(x2 - x1, z2 - z1);
      mesh.receiveShadow = true;
      townGroup.add(mesh);

      if (s % 2 === 0) {
        const stripeGeo = new THREE.BoxGeometry(0.28, 0.03, segLen * 0.52);
        const stripe = new THREE.Mesh(stripeGeo, stripeMat);
        stripe.position.set(mx, my + 0.09, mz);
        stripe.rotation.y = mesh.rotation.y;
        townGroup.add(stripe);
      }
    }
  }

  // Coastal Boulevard & inland avenues
  placeRoadSegment(-58, 28, 58, 28, 4.6);
  placeRoadSegment(-56, 52, 56, 52, 4.0);
  placeRoadSegment(-52, 74, 52, 74, 3.8);

  for (const ax of [-40, -14, 14, 40]) {
    placeRoadSegment(ax, 27, ax, 82, 3.6);
  }

  // Harbor Pier extending into water on west side
  const pierGroup = new THREE.Group();
  const deckMat = new THREE.MeshStandardMaterial({ color: 0x7c5c3e, roughness: 0.85 });
  const pilingMat = new THREE.MeshStandardMaterial({ color: 0x3b2d22, roughness: 0.9 });

  const pierX = -48;
  const pierDeck = new THREE.Mesh(new THREE.BoxGeometry(5.2, 0.5, 40), deckMat);
  pierDeck.position.set(pierX, 2.2, 2);
  pierDeck.castShadow = true;
  pierDeck.receiveShadow = true;
  pierGroup.add(pierDeck);

  for (let pz = -16; pz <= 20; pz += 6) {
    for (const pxOff of [-2.1, 2.1]) {
      const bedY = getTerrainHeight(pierX + pxOff, pz);
      const h = Math.max(2, 2.4 - bedY);
      const piling = new THREE.Mesh(
        new THREE.CylinderGeometry(0.24, 0.28, h, 8),
        pilingMat
      );
      piling.position.set(pierX + pxOff, bedY + h * 0.5, pz);
      piling.castShadow = true;
      pierGroup.add(piling);
    }
  }
  townGroup.add(pierGroup);
}

function buildBuildingsAndTrees() {
  const facadeTexA = createBuildingFacadeTexture("#475b70", "#ffd98e");
  const facadeTexB = createBuildingFacadeTexture("#5f6b78", "#bce8ff");
  const facadeTexC = createBuildingFacadeTexture("#7a685b", "#ffe3a8");
  const facades = [facadeTexA, facadeTexB, facadeTexC];

  const roofMat = new THREE.MeshStandardMaterial({ color: 0x333c48, roughness: 0.8 });
  const civicRoofMat = new THREE.MeshStandardMaterial({ color: 0x1d4e6b, roughness: 0.65 });

  // City blocks between avenues
  const blocks = [
    { xMin: -54, xMax: -44, zMin: 33, zMax: 47 },
    { xMin: -35, xMax: -18, zMin: 33, zMax: 47 },
    { xMin: -9, xMax: 9, zMin: 33, zMax: 47 },
    { xMin: 18, xMax: 35, zMin: 33, zMax: 47 },
    { xMin: 44, xMax: 54, zMin: 33, zMax: 47 },
    { xMin: -52, xMax: -44, zMin: 56, zMax: 70 },
    { xMin: -35, xMax: -18, zMin: 56, zMax: 70 },
    { xMin: -9, xMax: 9, zMin: 56, zMax: 70 },
    { xMin: 18, xMax: 35, zMin: 56, zMax: 70 },
    { xMin: 44, xMax: 52, zMin: 56, zMax: 70 },
  ];

  blocks.forEach((b, bIdx) => {
    const count = 4;
    for (let i = 0; i < count; i++) {
      const rx = hash2D(bIdx * 11 + i, 3.1);
      const rz = hash2D(bIdx * 7 + i, 9.4);
      const rh = hash2D(bIdx * 5 + i, 17.7);

      const bx = lerp(b.xMin + 2.5, b.xMax - 2.5, (i % 2) * 0.62 + rx * 0.35);
      const bz = lerp(b.zMin + 2.5, b.zMax - 2.5, Math.floor(i / 2) * 0.58 + rz * 0.32);

      // Keep center Civic Plaza open around (0, 54)
      if (Math.abs(bx) < 7 && Math.abs(bz - 54) < 7) continue;

      const bw = 3.6 + rx * 3.4;
      const bd = 3.6 + rz * 3.2;
      const isTall = bz > 46 && Math.abs(bx) < 28 && rh > 0.45;
      const bh = isTall ? 10 + rh * 12 : 4.2 + rh * 6.5;

      const tex = facades[(bIdx + i) % facades.length].clone();
      tex.needsUpdate = true;
      tex.repeat.set(1, Math.max(1, Math.round(bh / 5)));

      const wallMat = new THREE.MeshStandardMaterial({
        map: tex,
        roughness: 0.72,
        metalness: 0.08,
      });

      const baseY = getTerrainHeight(bx, bz);
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(bw, bh, bd), wallMat);
      mesh.position.set(bx, baseY + bh * 0.5 - 0.15, bz);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      townGroup.add(mesh);

      const cap = new THREE.Mesh(
        new THREE.BoxGeometry(bw + 0.3, 0.45, bd + 0.3),
        isTall ? civicRoofMat : roofMat
      );
      cap.position.set(bx, baseY + bh + 0.05, bz);
      cap.castShadow = true;
      townGroup.add(cap);
    }
  });

  // Civic Hall Landmark Tower near Town Center Plaza (x=0, z=61)
  const civicY = getTerrainHeight(0, 62);
  const civicTower = new THREE.Mesh(
    new THREE.BoxGeometry(8.5, 16, 7.2),
    new THREE.MeshStandardMaterial({ map: facades[1], roughness: 0.55, metalness: 0.15 })
  );
  civicTower.position.set(0, civicY + 7.8, 62);
  civicTower.castShadow = true;
  civicTower.receiveShadow = true;
  townGroup.add(civicTower);

  const spire = new THREE.Mesh(
    new THREE.CylinderGeometry(0.15, 0.4, 5, 8),
    new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0c4a6e })
  );
  spire.position.set(0, civicY + 18.2, 62);
  townGroup.add(spire);

  // Coastal Trees
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x5c4028, roughness: 0.9 });
  const foliageMatA = new THREE.MeshStandardMaterial({ color: 0x2d6a4f, roughness: 0.85 });
  const foliageMatB = new THREE.MeshStandardMaterial({ color: 0x40916c, roughness: 0.85 });

  for (let i = 0; i < 72; i++) {
    const tx = (hash2D(i, 41.3) - 0.5) * 140;
    const tz = lerp(24, 118, hash2D(i, 83.7));
    // Avoid placing directly on roads or buildings
    if (Math.abs(tx) < 58 && tz < 78 && Math.abs(tx % 27) < 5) continue;
    if (Math.abs(tx) < 58 && (Math.abs(tz - 28) < 4 || Math.abs(tz - 52) < 4 || Math.abs(tz - 74) < 4)) continue;

    const ty = getTerrainHeight(tx, tz);
    if (ty < 2.2) continue;

    const scale = 0.75 + hash2D(i, 19.1) * 0.65;
    const trunk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.18 * scale, 0.3 * scale, 2.2 * scale, 6),
      trunkMat
    );
    trunk.position.set(tx, ty + 1.0 * scale, tz);
    trunk.castShadow = true;
    townGroup.add(trunk);

    const crown = new THREE.Mesh(
      new THREE.ConeGeometry(1.45 * scale, 3.4 * scale, 7),
      i % 2 === 0 ? foliageMatA : foliageMatB
    );
    crown.position.set(tx, ty + 3.2 * scale, tz);
    crown.castShadow = true;
    townGroup.add(crown);
  }
}

function buildRockyOutcrops() {
  const rockMat = new THREE.MeshStandardMaterial({
    color: 0x545960,
    roughness: 0.92,
    flatShading: true,
  });

  for (let i = 0; i < 28; i++) {
    const side = i % 2 === 0 ? 1 : -1;
    const rx = side * lerp(66, 116, hash2D(i, 12.4));
    const rz = lerp(-24, 65, hash2D(i, 54.9));
    const ry = getTerrainHeight(rx, rz);
    const s = 3.2 + hash2D(i, 91.2) * 5.2;

    const rock = new THREE.Mesh(new THREE.DodecahedronGeometry(s, 0), rockMat);
    rock.position.set(rx, ry + s * 0.32, rz);
    rock.scale.set(1.2, 0.85, 1.1);
    rock.rotation.set(hash2D(i, 1) * 2, hash2D(i, 2) * 3, hash2D(i, 3) * 2);
    rock.castShadow = true;
    rock.receiveShadow = true;
    townGroup.add(rock);
  }
}

buildRoadsAndPier();
buildBuildingsAndTrees();
buildRockyOutcrops();

// Toggleable Seawall Defense Barrier
const seawallGroup = new THREE.Group();
function buildSeawall() {
  const concreteMat = new THREE.MeshStandardMaterial({
    color: 0x9aa4ae,
    roughness: 0.8,
    metalness: 0.08,
  });
  const capMat = new THREE.MeshStandardMaterial({
    color: 0xcbd5e1,
    roughness: 0.65,
  });
  const beaconMat = new THREE.MeshStandardMaterial({
    color: 0xf59e0b,
    emissive: 0xd97706,
    emissiveIntensity: 0.7,
  });

  const baseTerrainY = 2.65;
  const wallHeight = SEAWALL_CREST_Y - baseTerrainY + 0.6; // reaches y = 7.8m
  const wallWidth = SEAWALL_HALF_WIDTH * 2;

  const mainWall = new THREE.Mesh(
    new THREE.BoxGeometry(wallWidth, wallHeight, 2.6),
    concreteMat
  );
  mainWall.position.set(0, baseTerrainY + wallHeight * 0.5 - 0.5, SEAWALL_Z);
  mainWall.castShadow = true;
  mainWall.receiveShadow = true;
  seawallGroup.add(mainWall);

  const parapet = new THREE.Mesh(
    new THREE.BoxGeometry(wallWidth + 0.6, 0.65, 3.2),
    capMat
  );
  parapet.position.set(0, SEAWALL_CREST_Y - 0.25, SEAWALL_Z);
  parapet.castShadow = true;
  seawallGroup.add(parapet);

  // Buttresses & Warning Beacons along seawall
  for (let bx = -SEAWALL_HALF_WIDTH + 6; bx <= SEAWALL_HALF_WIDTH - 6; bx += 14) {
    const buttress = new THREE.Mesh(
      new THREE.BoxGeometry(1.1, wallHeight * 0.9, 4.2),
      concreteMat
    );
    buttress.position.set(bx, baseTerrainY + wallHeight * 0.42 - 0.5, SEAWALL_Z - 0.4);
    buttress.castShadow = true;
    seawallGroup.add(buttress);

    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.32, 10, 8), beaconMat);
    beacon.position.set(bx, SEAWALL_CREST_Y + 0.3, SEAWALL_Z);
    seawallGroup.add(beacon);
  }
}
buildSeawall();
scene.add(seawallGroup);

// ============================================================================
// 3. Dynamic Animated Ocean Mesh (Depth-Based Color + Shoaling + Surge)
// ============================================================================
function createOceanMesh() {
  const geo = new THREE.PlaneGeometry(
    WORLD_SIZE,
    WORLD_SIZE,
    GRID_SEGMENTS,
    GRID_SEGMENTS
  );
  geo.rotateX(-Math.PI / 2);

  const count = geo.attributes.position.count;
  const colors = new Float32Array(count * 3);
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));

  // Save base x/z coordinates for fast per-frame updates
  const baseXZ = new Float32Array(count * 2);
  const pos = geo.attributes.position;
  for (let i = 0; i < count; i++) {
    baseXZ[i * 2] = pos.getX(i);
    baseXZ[i * 2 + 1] = pos.getZ(i);
  }
  geo.userData.baseXZ = baseXZ;

  // Precompute static terrain height at each ocean vertex for ultra-fast depth lookup
  const terrainAtOcean = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    terrainAtOcean[i] = getTerrainHeight(baseXZ[i * 2], baseXZ[i * 2 + 1]);
  }
  geo.userData.terrainY = terrainAtOcean;

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.16,
    metalness: 0.12,
    transparent: true,
    opacity: 0.89,
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  return mesh;
}

const oceanMesh = createOceanMesh();
scene.add(oceanMesh);

const cDeepNavy = new THREE.Color(0x051a36);
const cMidOcean = new THREE.Color(0x0a4a6e);
const cTurquoise = new THREE.Color(0x1ec8be);
const cShallowSurge = new THREE.Color(0x52dfd5);
const cFoamWhite = new THREE.Color(0xf1fbff);
const tmpWaterColor = new THREE.Color();

// Cached per-frame wave quantities for particle spawning & telemetry
const crestPoints = [];
const borePoints = [];
const wallImpactPoints = [];

function updateOcean(time) {
  const geo = oceanMesh.geometry;
  const pos = geo.attributes.position;
  const col = geo.attributes.color;
  const baseXZ = geo.userData.baseXZ;
  const terrainYArr = geo.userData.terrainY;
  const count = pos.count;

  crestPoints.length = 0;
  borePoints.length = 0;
  wallImpactPoints.length = 0;

  for (let i = 0; i < count; i++) {
    const bx = baseXZ[i * 2];
    const bz = baseXZ[i * 2 + 1];
    const bedY = terrainYArr[i];

    const { waveElev, steepness, breaking, boreFront } = evaluateCrossShoreWave(
      bx,
      bz,
      time
    );

    const waterDepth = waveElev - bedY;

    // Tuck water slightly below dry terrain so there is zero Z-fighting
    let finalY = waveElev;
    if (waterDepth <= 0.03) {
      finalY = bedY - 0.32;
    }

    pos.setY(i, finalY);

    // Depth-based ocean color gradient: deep navy -> teal -> translucent turquoise -> foam
    if (waterDepth <= 0.05) {
      tmpWaterColor.copy(cShallowSurge);
    } else if (waterDepth < 4.5) {
      tmpWaterColor.lerpColors(cShallowSurge, cTurquoise, waterDepth / 4.5);
    } else if (waterDepth < 20) {
      tmpWaterColor.lerpColors(cTurquoise, cMidOcean, (waterDepth - 4.5) / 15.5);
    } else {
      tmpWaterColor.lerpColors(
        cMidOcean,
        cDeepNavy,
        smoothstep(20, 52, waterDepth)
      );
    }

    // Foam whitecaps on breaking crests, shallow swash edge, and seawall splash
    let foamAmount = clamp(steepness * 0.72, 0, 0.92);
    if (waterDepth > 0.05 && waterDepth < 0.85) {
      // Swash / bore leading edge foam
      foamAmount = Math.max(foamAmount, (1.0 - waterDepth / 0.85) * 0.78);
    }
    if (foamAmount > 0.02) {
      tmpWaterColor.lerp(cFoamWhite, foamAmount);
    }

    col.setXYZ(i, tmpWaterColor.r, tmpWaterColor.g, tmpWaterColor.b);

    // Collect sparse spawn candidates for foam/spray particles
    if (simState.active && i % 5 === 0) {
      if (breaking > 0.36 && waterDepth > 0.2) {
        crestPoints.push(bx, finalY, bz, breaking);
      } else if (boreFront > 0.25 && waterDepth > 0.08) {
        borePoints.push(bx, finalY, bz, boreFront);
      }
      if (
        simState.seawallEnabled &&
        Math.abs(bx) < SEAWALL_HALF_WIDTH &&
        Math.abs(bz - (SEAWALL_Z - 1.2)) < 2.2 &&
        waveElev > 3.2
      ) {
        wallImpactPoints.push(bx, Math.min(finalY + 0.5, SEAWALL_CREST_Y + 1.2), SEAWALL_Z - 1.0);
      }
    }
  }

  pos.needsUpdate = true;
  col.needsUpdate = true;
  geo.computeVertexNormals();
}

// ============================================================================
// 4. Procedural Foam & Spray Particle System (THREE.Points)
// ============================================================================
const MAX_PARTICLES = 2400;
const particleSystemData = {
  positions: new Float32Array(MAX_PARTICLES * 3),
  colors: new Float32Array(MAX_PARTICLES * 3),
  velocities: new Float32Array(MAX_PARTICLES * 3),
  life: new Float32Array(MAX_PARTICLES),
  maxLife: new Float32Array(MAX_PARTICLES),
  cursor: 0,
};

function createFoamParticles() {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute(
    "position",
    new THREE.BufferAttribute(particleSystemData.positions, 3)
  );
  geo.setAttribute(
    "color",
    new THREE.BufferAttribute(particleSystemData.colors, 3)
  );

  // Initialize hidden below terrain
  for (let i = 0; i < MAX_PARTICLES; i++) {
    particleSystemData.positions[i * 3 + 1] = -999;
    particleSystemData.life[i] = 0;
  }

  const mat = new THREE.PointsMaterial({
    size: 2.35,
    map: createFoamTexture(),
    vertexColors: true,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    sizeAttenuation: true,
  });

  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  return points;
}

const foamPoints = createFoamParticles();
scene.add(foamPoints);

function spawnFoamParticle(x, y, z, vx, vy, vz, lifetime) {
  const idx = particleSystemData.cursor;
  particleSystemData.cursor = (idx + 1) % MAX_PARTICLES;

  const i3 = idx * 3;
  particleSystemData.positions[i3] = x + (Math.random() - 0.5) * 1.4;
  particleSystemData.positions[i3 + 1] = y + Math.random() * 0.6;
  particleSystemData.positions[i3 + 2] = z + (Math.random() - 0.5) * 1.4;

  particleSystemData.velocities[i3] = vx;
  particleSystemData.velocities[i3 + 1] = vy;
  particleSystemData.velocities[i3 + 2] = vz;

  particleSystemData.life[idx] = lifetime;
  particleSystemData.maxLife[idx] = lifetime;

  particleSystemData.colors[i3] = 0.92;
  particleSystemData.colors[i3 + 1] = 0.98;
  particleSystemData.colors[i3 + 2] = 1.0;
}

function updateFoamParticles(dt) {
  // Spawn particles along breaking crests, bore front, and seawall splash
  if (simState.active && dt > 0) {
    const crestCount = crestPoints.length / 4;
    if (crestCount > 0) {
      const spawns = Math.min(36, Math.ceil(crestCount * 0.6));
      for (let s = 0; s < spawns; s++) {
        const pick = Math.floor(Math.random() * crestCount) * 4;
        const px = crestPoints[pick];
        const py = crestPoints[pick + 1];
        const pz = crestPoints[pick + 2];
        const strength = crestPoints[pick + 3];
        spawnFoamParticle(
          px,
          py,
          pz,
          (Math.random() - 0.5) * 3.0,
          2.2 + Math.random() * 4.5 * strength,
          3.2 + Math.random() * 4.8,
          0.75 + Math.random() * 0.85
        );
      }
    }

    const boreCount = borePoints.length / 4;
    if (boreCount > 0) {
      const spawns = Math.min(24, Math.ceil(boreCount * 0.45));
      for (let s = 0; s < spawns; s++) {
        const pick = Math.floor(Math.random() * boreCount) * 4;
        spawnFoamParticle(
          borePoints[pick],
          borePoints[pick + 1],
          borePoints[pick + 2],
          (Math.random() - 0.5) * 2.5,
          1.1 + Math.random() * 2.4,
          2.0 + Math.random() * 3.5,
          0.6 + Math.random() * 0.65
        );
      }
    }

    const wallCount = wallImpactPoints.length / 3;
    if (wallCount > 0) {
      const spawns = Math.min(26, wallCount * 2);
      for (let s = 0; s < spawns; s++) {
        const pick = Math.floor(Math.random() * wallCount) * 3;
        spawnFoamParticle(
          wallImpactPoints[pick],
          wallImpactPoints[pick + 1],
          wallImpactPoints[pick + 2],
          (Math.random() - 0.5) * 4.5,
          4.5 + Math.random() * 7.5,
          -2.0 + Math.random() * 3.2,
          0.85 + Math.random() * 0.75
        );
      }
    }
  }

  // Integrate active particles
  const { positions, colors, velocities, life, maxLife } = particleSystemData;
  for (let i = 0; i < MAX_PARTICLES; i++) {
    if (life[i] <= 0) continue;

    life[i] -= dt;
    const i3 = i * 3;

    if (life[i] <= 0) {
      positions[i3 + 1] = -999;
      continue;
    }

    velocities[i3 + 1] -= 9.8 * dt; // gravity
    positions[i3] += velocities[i3] * dt;
    positions[i3 + 1] += velocities[i3 + 1] * dt;
    positions[i3 + 2] += velocities[i3 + 2] * dt;

    const alphaRatio = clamp(life[i] / maxLife[i], 0, 1);
    colors[i3] = 0.25 + 0.7 * alphaRatio;
    colors[i3 + 1] = 0.55 + 0.44 * alphaRatio;
    colors[i3 + 2] = 0.7 + 0.3 * alphaRatio;
  }

  foamPoints.geometry.attributes.position.needsUpdate = true;
  foamPoints.geometry.attributes.color.needsUpdate = true;
}

// ============================================================================
// 5. Bathymetric Contours, Flood-Zone Markers & Seismic Pulse Ring
// ============================================================================
const overlaysGroup = new THREE.Group();
scene.add(overlaysGroup);

function buildContourLines(levels, colorHex, opacity, yOffset, minZ, maxZ) {
  const step = 3.5;
  const vertices = [];

  for (const level of levels) {
    for (let x = -HALF_WORLD; x < HALF_WORLD - step; x += step) {
      for (let z = minZ; z < maxZ - step; z += step) {
        const h00 = getTerrainHeight(x, z) - level;
        const h10 = getTerrainHeight(x + step, z) - level;
        const h11 = getTerrainHeight(x + step, z + step) - level;
        const h01 = getTerrainHeight(x, z + step) - level;

        const pts = [];
        if ((h00 > 0) !== (h10 > 0)) {
          const t = h00 / (h00 - h10);
          pts.push(x + t * step, level + yOffset, z);
        }
        if ((h10 > 0) !== (h11 > 0)) {
          const t = h10 / (h10 - h11);
          pts.push(x + step, level + yOffset, z + t * step);
        }
        if ((h11 > 0) !== (h01 > 0)) {
          const t = h11 / (h11 - h01);
          pts.push(x + (1 - t) * step, level + yOffset, z + step);
        }
        if ((h01 > 0) !== (h00 > 0)) {
          const t = h01 / (h01 - h00);
          pts.push(x, level + yOffset, z + (1 - t) * step);
        }

        if (pts.length >= 6) {
          vertices.push(pts[0], pts[1], pts[2], pts[3], pts[4], pts[5]);
        }
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
  const mat = new THREE.LineBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity,
  });
  return new THREE.LineSegments(geo, mat);
}

const bathyContours = buildContourLines(
  [-5, -10, -20, -35, -50],
  0x38e2f5,
  0.42,
  0.22,
  -138,
  5
);
overlaysGroup.add(bathyContours);

const floodContours = buildContourLines(
  [2, 5, 10, 15],
  0xf59e0b,
  0.58,
  0.25,
  -5,
  138
);
overlaysGroup.add(floodContours);

// Seismic Origin Pulse Ring (at z = -124)
const faultRingGeo = new THREE.RingGeometry(3, 5, 48);
faultRingGeo.rotateX(-Math.PI / 2);
const faultRingMat = new THREE.MeshBasicMaterial({
  color: 0xff5a5f,
  transparent: true,
  opacity: 0,
  side: THREE.DoubleSide,
});
const faultRing = new THREE.Mesh(faultRingGeo, faultRingMat);
faultRing.position.set(0, -51.5, -124);
scene.add(faultRing);

// ============================================================================
// 6. Clickable Sensor Buoys, Coastal Landmarks & 3D Labels
// ============================================================================
const labelsLayer = document.getElementById("labels-layer");
const interactiveMeshes = [];
const labelEntries = [];

const TARGETS = {
  global: {
    id: "global",
    category: "SIMULATION OVERVIEW",
    title: "Wave Front Telemetry",
    tag: "GLOBAL",
    description:
      "Monitoring offshore fault propagation, continental shelf shoaling, and nearshore inundation dynamics across the bay.",
    impact:
      "As deep-water waves enter shallower coastal bathymetry, c = sqrt(g·h) decreases, compressing wavelength and amplifying crest height via Green's Law.",
    type: "global",
  },
  buoy_offshore: {
    id: "buoy_offshore",
    category: "DART SENSOR BUOY",
    title: "Offshore Abyssal Buoy",
    tag: "BUOY-01",
    x: 14,
    z: -102,
    description:
      "Deep-ocean tsunami detection buoy moored above the abyssal slope, measuring hydrostatic pressure changes before shoaling begins.",
    impact:
      "In deep water (~48 m in model / 4,000 m ocean scale), tsunami wave heights are modest yet travel at maximum speed with long wavelengths.",
    type: "buoy",
    camOffset: new THREE.Vector3(24, 16, -24),
  },
  buoy_shelf: {
    id: "buoy_shelf",
    category: "SHELF BREAK BUOY",
    title: "Continental Shelf Sensor",
    tag: "BUOY-02",
    x: -18,
    z: -50,
    description:
      "Positioned at the continental shelf break where seabed depth shoals rapidly from -40 m to -14 m.",
    impact:
      "Rapid depth reduction slows the wave front and begins visibly compressing wavelength while transferring kinetic energy into wave amplitude.",
    type: "buoy",
    camOffset: new THREE.Vector3(22, 14, -22),
  },
  buoy_nearshore: {
    id: "buoy_nearshore",
    category: "SURF ZONE BUOY",
    title: "Nearshore Shoaling Buoy",
    tag: "BUOY-03",
    x: 10,
    z: -16,
    description:
      "Nearshore acoustic gauge tracking steep asymmetric wave pitch-up right before breaking onto the beach.",
    impact:
      "Wave height amplifies dramatically (>2.5x offshore amplitude) as orbital velocities outpace the slowing wave crest, generating heavy surf spray.",
    type: "buoy",
    camOffset: new THREE.Vector3(22, 12, -18),
  },
  landmark_beach: {
    id: "landmark_beach",
    category: "COASTAL ZONE",
    title: "Sandy Beach & Surf Zone",
    tag: "SHORELINE",
    x: 0,
    z: 9,
    description:
      "Gently sloping sandy foreshore (0 m to +2.7 m elevation) experiencing initial tsunami drawdown followed by high-velocity bore run-up.",
    impact:
      "Leading trough drawdown briefly exposes wet seabed before the primary bore surges ashore carrying entrained sediment and foam.",
    type: "landmark",
    camOffset: new THREE.Vector3(26, 13, 20),
  },
  landmark_seawall: {
    id: "landmark_seawall",
    category: "COASTAL DEFENSE",
    title: "Concrete Seawall Barrier",
    tag: "+7.8 m CREST",
    x: 0,
    z: SEAWALL_Z,
    description:
      "Reinforced 7.8 m coastal parapet protecting the beachfront boulevard. Reflects moderate surges and attenuates extreme overtopping flows.",
    impact:
      "Effective against M6.5–M8.2 surges; above ~8.5 Mw, overtopping cascades over the crest with reduced inland reach compared to an undefended coast.",
    type: "landmark",
    camOffset: new THREE.Vector3(28, 12, 18),
  },
  landmark_pier: {
    id: "landmark_pier",
    category: "MARITIME INFRASTRUCTURE",
    title: "West Harbor Pier",
    tag: "HARBOR",
    x: -48,
    z: 2,
    description:
      "Timber-and-concrete jetty extending across the shallow surf zone, exposed to both strong drawdown currents and lateral surge uplift.",
    impact:
      "Piling structures experience intense drag and buoyancy uplift forces when high-velocity nearshore bores pass underneath the deck.",
    type: "landmark",
    camOffset: new THREE.Vector3(24, 14, 24),
  },
  landmark_town: {
    id: "landmark_town",
    category: "URBAN INUNDATION ZONE",
    title: "Town Center Plaza",
    tag: "+5.2 m ELEV",
    x: 0,
    z: 54,
    description:
      "Coastal town core situated between +3.0 m and +7.6 m elevation, protected by the seawall and buffered by waterfront streets.",
    impact:
      "Inundation depth here depends critically on earthquake magnitude and seawall integrity; narrow avenues channel bore flow inland.",
    type: "landmark",
    camOffset: new THREE.Vector3(26, 18, 28),
  },
  landmark_cliffs: {
    id: "landmark_cliffs",
    category: "GEOMORPHOLOGY",
    title: "East Rocky Headland",
    tag: "CLIFFS +24 m",
    x: 80,
    z: 16,
    description:
      "Steep rocky coastal cliffs rising over +20 m above sea level, providing natural high-ground refuge and deflecting wave energy into the bay.",
    impact:
      "Headlands induce wave refraction and reflection, concentrating surge energy toward the central sandy bay while remaining safe from inundation.",
    type: "landmark",
    camOffset: new THREE.Vector3(-26, 18, 28),
  },
};

const buoyObjects = [];

function createSceneMarkers() {
  const buoyHullMat = new THREE.MeshStandardMaterial({
    color: 0xf59e0b,
    roughness: 0.4,
    metalness: 0.2,
  });
  const buoyMastMat = new THREE.MeshStandardMaterial({
    color: 0xe2e8f0,
    roughness: 0.5,
  });
  const buoyBeaconMat = new THREE.MeshStandardMaterial({
    color: 0x22d3ee,
    emissive: 0x06b6d4,
    emissiveIntensity: 1.1,
  });

  const landmarkPinMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x0284c7,
    emissiveIntensity: 0.65,
    roughness: 0.3,
  });

  for (const key of Object.keys(TARGETS)) {
    const t = TARGETS[key];
    if (t.type === "global") continue;

    if (t.type === "buoy") {
      const group = new THREE.Group();
      const hull = new THREE.Mesh(
        new THREE.CylinderGeometry(1.1, 0.75, 1.0, 12),
        buoyHullMat
      );
      hull.castShadow = true;
      group.add(hull);

      const mast = new THREE.Mesh(
        new THREE.CylinderGeometry(0.14, 0.2, 2.2, 8),
        buoyMastMat
      );
      mast.position.y = 1.4;
      group.add(mast);

      const beacon = new THREE.Mesh(
        new THREE.SphereGeometry(0.36, 10, 8),
        buoyBeaconMat
      );
      beacon.position.y = 2.6;
      group.add(beacon);

      // Invisible generous hit sphere for easy clicking
      const hitMesh = new THREE.Mesh(
        new THREE.SphereGeometry(3.2, 10, 8),
        new THREE.MeshBasicMaterial({ visible: false })
      );
      hitMesh.userData.targetId = t.id;
      group.add(hitMesh);
      interactiveMeshes.push(hitMesh);

      group.position.set(t.x, 0, t.z);
      scene.add(group);
      buoyObjects.push({ target: t, group });

      addHtmlLabel(t, group, new THREE.Vector3(0, 3.6, 0), "scene-label");
    } else if (t.type === "landmark") {
      const baseY = getTerrainHeight(t.x, t.z);
      const markerGroup = new THREE.Group();
      markerGroup.position.set(t.x, baseY, t.z);

      const ring = new THREE.Mesh(
        new THREE.RingGeometry(1.3, 1.85, 24),
        new THREE.MeshBasicMaterial({
          color: 0x38bdf8,
          transparent: true,
          opacity: 0.75,
          side: THREE.DoubleSide,
        })
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.25;
      markerGroup.add(ring);

      const pin = new THREE.Mesh(
        new THREE.OctahedronGeometry(0.85, 0),
        landmarkPinMat
      );
      pin.position.y = 3.2;
      pin.castShadow = true;
      markerGroup.add(pin);

      const hitMesh = new THREE.Mesh(
        new THREE.SphereGeometry(3.5, 10, 8),
        new THREE.MeshBasicMaterial({ visible: false })
      );
      hitMesh.position.y = 2.4;
      hitMesh.userData.targetId = t.id;
      markerGroup.add(hitMesh);
      interactiveMeshes.push(hitMesh);

      scene.add(markerGroup);
      t.markerGroup = markerGroup;
      t.pinMesh = pin;

      addHtmlLabel(t, markerGroup, new THREE.Vector3(0, 4.8, 0), "scene-label");
    }
  }

  // Static bathymetric & flood elevation reference labels
  const refMarkers = [
    { text: "-40m Abyss", pos: new THREE.Vector3(-42, -39, -86), cls: "scene-label contour-label" },
    { text: "-20m Slope", pos: new THREE.Vector3(-42, -19, -54), cls: "scene-label contour-label" },
    { text: "-10m Shelf", pos: new THREE.Vector3(-42, -9, -30), cls: "scene-label contour-label" },
    { text: "+2m Surge Zone", pos: new THREE.Vector3(48, 2.8, 16), cls: "scene-label flood-label" },
    { text: "+5m Flood Line", pos: new THREE.Vector3(48, 5.8, 49), cls: "scene-label flood-label" },
    { text: "+10m High Ground", pos: new THREE.Vector3(48, 10.8, 92), cls: "scene-label flood-label" },
  ];

  refMarkers.forEach((rm) => {
    const anchor = new THREE.Object3D();
    anchor.position.copy(rm.pos);
    scene.add(anchor);
    const el = document.createElement("div");
    el.className = rm.cls;
    el.textContent = rm.text;
    labelsLayer.appendChild(el);
    labelEntries.push({ el, anchor, offset: new THREE.Vector3(), targetId: null });
  });
}

function addHtmlLabel(target, anchor, offset, className) {
  const el = document.createElement("button");
  el.type = "button";
  el.className = className;
  el.textContent = target.title;
  el.dataset.targetId = target.id;
  el.addEventListener("click", (e) => {
    e.stopPropagation();
    selectTarget(target.id, true);
  });
  labelsLayer.appendChild(el);
  labelEntries.push({ el, anchor, offset, targetId: target.id });
}

createSceneMarkers();

// ============================================================================
// 7. Camera Focus, Presets & Raycasting
// ============================================================================
function startCameraGlide(toPos, toTarget) {
  simState.cameraTransition = {
    fromPos: camera.position.clone(),
    toPos: toPos.clone(),
    fromTarget: controls.target.clone(),
    toTarget: toTarget.clone(),
    progress: 0,
  };
}

function applyCameraPreset(presetKey) {
  const p = CAMERA_PRESETS[presetKey];
  if (!p) return;
  startCameraGlide(p.pos, p.target);
}

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let pointerDownPos = { x: 0, y: 0 };

renderer.domElement.addEventListener("pointerdown", (e) => {
  pointerDownPos = { x: e.clientX, y: e.clientY };
});

renderer.domElement.addEventListener("pointermove", (e) => {
  const rect = renderer.domElement.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(interactiveMeshes, false);
  container.classList.toggle("pointer-hover", hits.length > 0);
});

renderer.domElement.addEventListener("pointerup", (e) => {
  const moveDist = Math.hypot(
    e.clientX - pointerDownPos.x,
    e.clientY - pointerDownPos.y
  );
  if (moveDist > 5) return; // drag/orbit, not click

  const rect = renderer.domElement.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(interactiveMeshes, false);
  if (hits.length > 0) {
    const tid = hits[0].object.userData.targetId;
    if (tid) {
      selectTarget(tid, true);
    }
  }
});

// ============================================================================
// 8. HUD Wiring & Live Telemetry Updates
// ============================================================================
const ui = {
  statusDot: document.getElementById("status-dot"),
  phaseText: document.getElementById("sim-phase-text"),
  timeText: document.getElementById("sim-time-text"),
  magChip: document.getElementById("mag-class-chip"),
  btnTrigger: document.getElementById("btn-trigger"),
  btnReset: document.getElementById("btn-reset"),
  btnPause: document.getElementById("btn-pause"),
  btnResetCamera: document.getElementById("btn-reset-camera"),
  sliderMagnitude: document.getElementById("slider-magnitude"),
  valMagnitude: document.getElementById("val-magnitude"),
  sliderSpeed: document.getElementById("slider-speed"),
  valSpeed: document.getElementById("val-speed"),
  selectCamera: document.getElementById("select-camera"),
  toggleSeawall: document.getElementById("toggle-seawall"),
  toggleBathymetry: document.getElementById("toggle-bathymetry"),
  infoCategory: document.getElementById("info-category"),
  infoTitle: document.getElementById("info-title"),
  infoTag: document.getElementById("info-tag"),
  infoDescription: document.getElementById("info-description"),
  infoImpact: document.getElementById("info-impact"),
  metricHeight: document.getElementById("metric-height"),
  metricSpeed: document.getElementById("metric-speed"),
  metricDepth: document.getElementById("metric-depth"),
  metricInundation: document.getElementById("metric-inundation"),
  quickChips: document.getElementById("quick-target-chips"),
  depthLegend: document.getElementById("depth-legend"),
};

// Build quick-target chips
function buildQuickChips() {
  const chipOrder = [
    "global",
    "buoy_offshore",
    "buoy_shelf",
    "buoy_nearshore",
    "landmark_beach",
    "landmark_seawall",
    "landmark_town",
    "landmark_cliffs",
  ];
  chipOrder.forEach((id) => {
    const t = TARGETS[id];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chip-btn" + (id === "global" ? " active" : "");
    btn.textContent = id === "global" ? "Wave Front" : t.title.split(" ")[0] + (t.type === "buoy" ? " Buoy" : "");
    btn.dataset.targetId = id;
    btn.addEventListener("click", () => selectTarget(id, true));
    ui.quickChips.appendChild(btn);
  });
}
buildQuickChips();

function selectTarget(id, focusCamera = false) {
  const t = TARGETS[id] || TARGETS.global;
  simState.selectedTargetId = t.id;

  ui.infoCategory.textContent = t.category;
  ui.infoTitle.textContent = t.title;
  ui.infoTag.textContent = t.tag;
  ui.infoDescription.textContent = t.description;
  ui.infoImpact.textContent = t.impact;

  document.querySelectorAll(".chip-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.targetId === t.id);
  });
  document.querySelectorAll(".scene-label[data-target-id]").forEach((l) => {
    l.classList.toggle("active", l.dataset.targetId === t.id);
  });

  if (focusCamera) {
    if (t.type === "global") {
      applyCameraPreset("aerial");
      ui.selectCamera.value = "aerial";
    } else {
      const baseY = Math.max(0, getTerrainHeight(t.x, t.z));
      const targetVec = new THREE.Vector3(t.x, baseY + 1.5, t.z);
      const posVec = targetVec.clone().add(t.camOffset);
      startCameraGlide(posVec, targetVec);
    }
  }
}

function updateMagnitudeUI() {
  const mw = parseFloat(ui.sliderMagnitude.value);
  simState.magnitude = mw;
  const { label } = getMagnitudeParams(mw);
  ui.valMagnitude.textContent = `${mw.toFixed(1)} Mw`;
  ui.magChip.textContent = `M ${mw.toFixed(1)} · ${label}`;
}

function triggerTsunami() {
  simState.active = true;
  simState.paused = false;
  simState.elapsed = 0;
  simState.crestZ = -124;
  simState.maxInundationDist = 0;
  ui.btnPause.textContent = "Pause";
  ui.btnPause.classList.remove("active-state");
  ui.btnTrigger.innerHTML = `<span class="btn-icon">&#8635;</span> Re-Trigger`;
}

function resetSimulation() {
  simState.active = false;
  simState.paused = false;
  simState.elapsed = 0;
  simState.crestZ = -124;
  simState.maxInundationDist = 0;
  faultRingMat.opacity = 0;
  ui.btnPause.textContent = "Pause";
  ui.btnPause.classList.remove("active-state");
  ui.btnTrigger.innerHTML = `<span class="btn-icon">&#9654;</span> Trigger Tsunami`;

  // Clear particles
  for (let i = 0; i < MAX_PARTICLES; i++) {
    particleSystemData.life[i] = 0;
    particleSystemData.positions[i * 3 + 1] = -999;
  }
  foamPoints.geometry.attributes.position.needsUpdate = true;
}

ui.btnTrigger.addEventListener("click", triggerTsunami);
ui.btnReset.addEventListener("click", resetSimulation);

ui.btnPause.addEventListener("click", () => {
  simState.paused = !simState.paused;
  ui.btnPause.textContent = simState.paused ? "Resume" : "Pause";
  ui.btnPause.classList.toggle("active-state", simState.paused);
});

ui.btnResetCamera.addEventListener("click", () => {
  ui.selectCamera.value = "aerial";
  applyCameraPreset("aerial");
});

ui.selectCamera.addEventListener("change", (e) => {
  applyCameraPreset(e.target.value);
});

ui.sliderMagnitude.addEventListener("input", updateMagnitudeUI);

ui.sliderSpeed.addEventListener("input", () => {
  const spd = parseFloat(ui.sliderSpeed.value);
  simState.speed = spd;
  ui.valSpeed.textContent = `${spd.toFixed(1)}x`;
});

ui.toggleSeawall.addEventListener("change", () => {
  simState.seawallEnabled = ui.toggleSeawall.checked;
  seawallGroup.visible = simState.seawallEnabled;
});

ui.toggleBathymetry.addEventListener("change", () => {
  simState.bathymetryEnabled = ui.toggleBathymetry.checked;
  overlaysGroup.visible = simState.bathymetryEnabled;
  labelsLayer.style.display = simState.bathymetryEnabled ? "block" : "none";
  ui.depthLegend.classList.toggle("hidden", !simState.bathymetryEnabled);
});

updateMagnitudeUI();

// ============================================================================
// 9. Telemetry Computation & Label Projection
// ============================================================================
function computeInundationReach(time) {
  if (!simState.active) return 0;
  const shoreZ = getShorelineZ(0);
  let furthestZ = shoreZ;
  for (let z = 0; z <= 125; z += 1.5) {
    const bed = getTerrainHeight(0, z);
    const { waveElev } = evaluateCrossShoreWave(0, z, time);
    if (waveElev - bed > 0.14) {
      furthestZ = z;
    }
  }
  const reach = Math.max(0, furthestZ - shoreZ);
  simState.maxInundationDist = Math.max(simState.maxInundationDist, reach);
  return reach;
}

function updateTelemetryAndStatus(time) {
  // Format elapsed clock
  const mins = Math.floor(simState.elapsed / 60);
  const secs = simState.elapsed % 60;
  ui.timeText.textContent = `${String(mins).padStart(2, "0")}:${secs
    .toFixed(1)
    .padStart(4, "0")}`;

  // Phase status
  if (!simState.active) {
    simState.phaseLabel = "Calm Sea / Ready";
    simState.phaseSeverity = "ready";
  } else if (simState.crestZ < -45) {
    simState.phaseLabel = "Offshore Propagation";
    simState.phaseSeverity = "alert";
  } else if (simState.crestZ < 2) {
    simState.phaseLabel = "Nearshore Shoaling";
    simState.phaseSeverity = "danger";
  } else if (simState.crestZ < 75) {
    simState.phaseLabel = "Coastal Surge / Inundation";
    simState.phaseSeverity = "danger";
  } else {
    simState.phaseLabel = "Receding & Secondary Waves";
    simState.phaseSeverity = "alert";
  }

  ui.phaseText.textContent = simState.phaseLabel;
  ui.statusDot.className =
    "brand-dot" +
    (simState.phaseSeverity === "ready"
      ? ""
      : simState.phaseSeverity === "alert"
      ? " alert"
      : " danger");

  // Compute live metrics for selected target
  const t = TARGETS[simState.selectedTargetId] || TARGETS.global;
  const currentInundation = computeInundationReach(time);

  let sampleX = 0;
  let sampleZ = clamp(simState.crestZ, -130, 120);
  if (t.type !== "global") {
    sampleX = t.x;
    sampleZ = t.z;
  }

  const bedY = getTerrainHeight(sampleX, sampleZ);
  const { waveElev } = evaluateCrossShoreWave(sampleX, sampleZ, time);
  const waterColumn = Math.max(0, waveElev - bedY);

  // Wave height above mean sea level (or above ground if on land)
  const waveHeightM =
    bedY < 0 ? Math.max(0, waveElev) : Math.max(0, waveElev - bedY);

  // True physical shallow-water propagation speed (scaled to deep-ocean physical intuition)
  const depthForSpeed = Math.max(1.2, waterColumn);
  const physSpeedMs = Math.sqrt(GRAVITY * depthForSpeed);
  // Display real-scale equivalent km/h (model depth 50m corresponds to ~4000m ocean scale for km/h intuition, or direct shallow speed)
  const scaleFactor = sampleZ < -20 ? 8.5 : 3.2;
  const speedKmh = simState.active ? physSpeedMs * scaleFactor : 0;

  ui.metricHeight.textContent = `${waveHeightM.toFixed(2)} m`;
  ui.metricSpeed.textContent = `${speedKmh.toFixed(1)} km/h`;
  ui.metricDepth.textContent =
    bedY < 0 ? `${waterColumn.toFixed(1)} m` : `${waterColumn.toFixed(1)} m surge`;
  ui.metricInundation.textContent =
    simState.active
      ? `${currentInundation.toFixed(1)} m (Max ${simState.maxInundationDist.toFixed(0)} m)`
      : "0.0 m";
}

const projVec = new THREE.Vector3();

function updateProjectedLabels() {
  if (!simState.bathymetryEnabled) return;
  const w = window.innerWidth;
  const h = window.innerHeight;

  for (const entry of labelEntries) {
    entry.anchor.getWorldPosition(projVec);
    projVec.add(entry.offset);
    projVec.project(camera);

    const visible = projVec.z > -1 && projVec.z < 1;
    if (!visible) {
      entry.el.style.display = "none";
      continue;
    }

    const sx = (projVec.x * 0.5 + 0.5) * w;
    const sy = (-projVec.y * 0.5 + 0.5) * h;

    if (sx < -60 || sx > w + 60 || sy < -30 || sy > h + 30) {
      entry.el.style.display = "none";
      continue;
    }

    entry.el.style.display = "block";
    entry.el.style.left = `${sx.toFixed(1)}px`;
    entry.el.style.top = `${sy.toFixed(1)}px`;
  }
}

// ============================================================================
// 10. Main Animation Loop
// ============================================================================
let lastTimeMs = performance.now();
let ambientClock = 0;

function animate(nowMs) {
  requestAnimationFrame(animate);

  const rawDt = Math.min((nowMs - lastTimeMs) / 1000, 0.05);
  lastTimeMs = nowMs;

  const simDt = simState.paused ? 0 : rawDt * simState.speed;
  ambientClock += simDt;

  if (simState.active && !simState.paused) {
    simState.elapsed += simDt;
    const { visualSpeed } = getVisualCelerity(simState.crestZ);
    simState.crestZ += visualSpeed * simDt;

    // Allow primary, secondary, and tertiary wave trains to pass and recede naturally
    if (simState.crestZ > 280) {
      simState.crestZ = 280;
    }

    // Seismic pulse ring animation at offshore origin during first 5s
    if (simState.elapsed < 5.5) {
      const p = simState.elapsed / 5.5;
      const s = 1 + p * 14;
      faultRing.scale.set(s, s, s);
      faultRingMat.opacity = (1 - p) * 0.85;
      faultRing.position.y = evaluateCrossShoreWave(0, -124, ambientClock).waveElev + 0.25;
    } else {
      faultRingMat.opacity = 0;
    }
  }

  // Update ocean vertices & colors
  updateOcean(ambientClock);

  // Update floating sensor buoys
  for (const b of buoyObjects) {
    const { x, z } = b.target;
    const { waveElev } = evaluateCrossShoreWave(x, z, ambientClock);
    const { waveElev: aheadElev } = evaluateCrossShoreWave(x, z + 1.5, ambientClock);
    b.group.position.y = waveElev;
    b.group.rotation.x = clamp((waveElev - aheadElev) * 0.22, -0.45, 0.45);
  }

  // Gentle bobbing on landmark pins
  for (const key of Object.keys(TARGETS)) {
    const t = TARGETS[key];
    if (t.pinMesh) {
      t.pinMesh.rotation.y += rawDt * 1.4;
      t.pinMesh.position.y = 3.2 + Math.sin(nowMs * 0.003 + t.x) * 0.28;
    }
  }

  // Update foam & spray particles
  updateFoamParticles(simDt);

  // Smooth camera glide
  if (simState.cameraTransition) {
    const tr = simState.cameraTransition;
    tr.progress = Math.min(1, tr.progress + rawDt * 1.65);
    const ease = 1 - Math.pow(1 - tr.progress, 3);
    camera.position.lerpVectors(tr.fromPos, tr.toPos, ease);
    controls.target.lerpVectors(tr.fromTarget, tr.toTarget, ease);
    if (tr.progress >= 1) {
      simState.cameraTransition = null;
    }
  }

  controls.update();
  updateTelemetryAndStatus(ambientClock);
  updateProjectedLabels();

  renderer.render(scene, camera);
}

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// Start render loop
requestAnimationFrame(animate);
