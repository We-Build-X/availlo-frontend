/**
 * CampusScene
 *
 * Imperative Three.js scene for /3d: extrudes the real joined campus
 * polygons (campus-polygons.geojson — OSM + Microsoft ML footprints,
 * the very same data as the /map volumes), drapes OSM roads, footpaths,
 * green zones, and instanced tropical trees onto the ground plane, and
 * colors named venues by live room-availability status.
 *
 * Coordinate convention (right-handed geographic):
 *   +X = East  ((lng - centerLng) * M_PER_DEG_LNG)
 *   +Y = Up    (meters)
 *   -Z = North (-(lat - centerLat) * M_PER_DEG_LAT)
 *
 * Note on ExtrudeGeometry / ShapeGeometry:
 *   2D Shapes live in XY with x = toX(lng), y = toZ(lat) (+Y = North).
 *   Rotating by -Math.PI/2 around X maps (x, y, z) -> (x, z, -y), so
 *   extrusion +Z becomes world +Y (up) and shape +Y becomes world -Z
 *   (North). Any 2D centroid c2 in shape space maps to world (c2.x, y, -c2.y).
 *
 * This component imports `three` directly, so it must stay behind the
 * lazy route/page boundary — /map and the rest of the app never pay
 * for the ~150 kB gzip chunk.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import {
  HERO_SLUGS,
  buildHero,
  createHeroMaterials,
  disposeHeroMaterials,
} from "./heroModels";
import type { BuildingStatus } from "@/hooks/useBuildingStatus";

const STATUS_TO_HEX: Record<BuildingStatus, number> = {
  FREE: 0x10b981,
  ENDING_SOON: 0xf59e0b,
  OCCUPIED: 0xef4444,
  UNKNOWN: 0xb9c2cf,
};
const GROUND_HEX = 0xe3e5d8;
const SKY_HEX = 0xedf0ea;

// ~22% darker for edge lines — cheap "depth" cue without shadow maps.
const darken = (hex: number, f = 0.78): number => {
  const r = Math.round(((hex >> 16) & 0xff) * f);
  const g = Math.round(((hex >> 8) & 0xff) * f);
  const b = Math.round((hex & 0xff) * f);
  return (r << 16) | (g << 8) | b;
};

interface PolygonProps {
  slug: string;
  title: string;
  category: string;
  named: boolean;
  height_est: number;
  source: string;
  center?: [number, number];
}

type PolygonFeature = {
  type: "Feature";
  geometry:
    | { type: "Polygon"; coordinates: number[][][] }
    | { type: string; coordinates?: unknown };
  properties: PolygonProps;
};

interface ContextFeature {
  type: "Feature";
  geometry:
    | { type: "LineString"; coordinates: number[][] }
    | { type: "Polygon"; coordinates: number[][][] };
  properties: {
    kind: "road" | "area" | "waterway";
    tier: string;
    highway?: string;
    name?: string;
  };
}

interface GlbModelEntry {
  /** Path relative to public/models/, e.g. "necb.glb" */
  file: string;
  /** Target footprint width in meters (auto-scales model if set) */
  targetWidth?: number;
  /** Optional explicit uniform scale multiplier */
  scale?: number;
  /** Y-axis rotation in degrees */
  rotationDeg?: number;
  /** Vertical offset in meters */
  yOffset?: number;
}

interface CampusSceneProps {
  /** slug -> availability status; recolors meshes without rebuilding. */
  statusBySlug: Map<string, BuildingStatus>;
  /** Fired on tap: the venue slug, or "" when the user taps empty space. */
  onSelect: (slug: string) => void;
  /** Current selection: venue slug to orbit into, "" to return to the
   * campus fit, null = do nothing (initial state). */
  focusSlug?: string | null;
  /** DEV only: fired when the user double-clicks the ground, with the
   * picked point as [lng, lat]. Ground-truth pin corrections. */
  onDevCoords?: (lngLat: [number, number]) => void;
}

/** Equirectangular meters-per-degree at the campus latitude. */
const M_PER_DEG_LNG = 111320 * Math.cos((5.042 * Math.PI) / 180);
const M_PER_DEG_LAT = 110540;
const STATUSES: BuildingStatus[] = ["FREE", "ENDING_SOON", "OCCUPIED", "UNKNOWN"];

const ROAD_STYLE: Record<string, { width: number; y: number; color: number; curb?: number }> = {
  major: { width: 10.5, y: 0.16, color: 0x565e69, curb: 12.2 },
  road: { width: 7.0, y: 0.14, color: 0x6b7480, curb: 8.4 },
  service: { width: 4.5, y: 0.12, color: 0x8b929a },
  path: { width: 2.3, y: 0.1, color: 0xc9bfa8 },
  water: { width: 4.5, y: 0.08, color: 0x8ec5e8 },
};

const AREA_STYLE: Record<string, { y: number; color: number }> = {
  campus: { y: 0.02, color: 0xdce2cf },
  green: { y: 0.04, color: 0xc7dab0 },
  woods: { y: 0.05, color: 0xb1cb99 },
  pitch: { y: 0.06, color: 0x9ac47b },
  parking: { y: 0.07, color: 0xcfd4da },
  water: { y: 0.07, color: 0x8ec5e8 },
};

/** Point-in-ring signed area; flips rings so triangulation never fails. */
const signedArea = (ring: number[][]): number => {
  let a = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    a += (ring[i][0] - ring[i + 1][0]) * (ring[i][1] + ring[i + 1][1]);
  }
  return a / 2;
};

/** Area-weighted (shoelace) centroid — the vertex MEAN drifts off true
 * center on irregular footprints (Y-shaped wings, courtyards). */
const areaCentroid = (pts: THREE.Vector2[]): THREE.Vector2 => {
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    const cross = p.x * q.y - q.x * p.y;
    a += cross;
    cx += (p.x + q.x) * cross;
    cy += (p.y + q.y) * cross;
  }
  a /= 2;
  if (Math.abs(a) < 1e-6) return pts[0].clone();
  return new THREE.Vector2(cx / (6 * a), cy / (6 * a));
};

/** Deterministic tiny hash for jitter & tree placement — stable across reloads. */
const hashStr = (s: string): number => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
};

/** Build a flat ground ribbon geometry along a world-space XZ polyline. */
function buildRoadRibbon(
  pts: Array<[number, number]>,
  width: number,
  y: number,
): THREE.BufferGeometry | null {
  if (pts.length < 2) return null;
  const hw = width / 2;
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  let vtx = 0;

  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[i + 1];
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.1) continue;
    // Perpendicular unit vector in XZ plane
    const nx = (-dz / len) * hw;
    const nz = (dx / len) * hw;
    // Extend ends slightly by 0.35 * hw to bridge miter gaps at bends
    const ex = (dx / len) * (hw * 0.35);
    const ez = (dz / len) * (hw * 0.35);

    const ax = x0 - ex + nx, az = z0 - ez + nz;
    const bx = x0 - ex - nx, bz = z0 - ez - nz;
    const cx = x1 + ex + nx, cz = z1 + ez + nz;
    const dxp = x1 + ex - nx, dzp = z1 + ez - nz;

    positions.push(ax, y, az, bx, y, bz, cx, y, cz, dxp, y, dzp);
    normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
    // CCW winding when viewed from +Y (above) so front-face points UP
    indices.push(vtx, vtx + 2, vtx + 1, vtx + 1, vtx + 2, vtx + 3);
    vtx += 4;
  }

  if (vtx === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geo.setIndex(indices);
  return geo;
}

export default function CampusScene({
  statusBySlug,
  onSelect,
  focusSlug = null,
  onDevCoords,
}: CampusSceneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Latest props without tearing the scene down when statuses refresh.
  const statusRef = useRef(statusBySlug);
  const selectRef = useRef(onSelect);
  const devCoordsRef = useRef(onDevCoords);
  statusRef.current = statusBySlug;
  selectRef.current = onSelect;
  devCoordsRef.current = onDevCoords;

  const [failed, setFailed] = useState(false);
  // Camera-flight handle exposed from the imperative effect to the
  // declarative focus effect (below).
  const apiRef = useRef<{
    focus: (slug: string) => void;
    unFocus: () => void;
    ready: boolean;
  } | null>(null);

  const dataPromise = useMemo(
    () =>
      Promise.all([
        fetch(`${import.meta.env.BASE_URL}data/campus-polygons.geojson`)
          .then((r) =>
            r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)),
          )
          .then(
            (j: { features: PolygonFeature[] }) =>
              j.features.filter(
                (f) =>
                  f.properties?.source !== "hand-box" &&
                  f.geometry?.type === "Polygon",
              ) as PolygonFeature[],
          ),
        fetch(`${import.meta.env.BASE_URL}data/campus-context.geojson`)
          .then((r) => (r.ok ? r.json() : { features: [] }))
          .then((j: { features?: ContextFeature[] }) => j.features ?? [])
          .catch(() => [] as ContextFeature[]),
        fetch(`${import.meta.env.BASE_URL}models/manifest.json`)
          .then((r) => (r.ok ? r.json() : {}))
          .then((j: Record<string, GlbModelEntry>) => j ?? {})
          .catch(() => ({} as Record<string, GlbModelEntry>)),
      ]),
    [],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    let raf = 0;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        powerPreference: "high-performance",
      });
    } catch (err) {
      console.warn("[3d] WebGL unavailable:", err);
      setFailed(true);
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(SKY_HEX);
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    renderer.domElement.style.display = "block";
    renderer.domElement.style.touchAction = "none";
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog(SKY_HEX, 1600, 3400);

    const camera = new THREE.PerspectiveCamera(48, 1, 2, 5200);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    // Keep the horizon above the floor so the sky never meets the ground.
    controls.maxPolarAngle = Math.PI / 2.12;
    controls.minDistance = 60;
    controls.maxDistance = 1800;

    scene.add(new THREE.HemisphereLight(0xffffff, 0xa8b39a, 2.0));
    const dirLight = new THREE.DirectionalLight(0xfffaf0, 1.55);
    dirLight.position.set(280, 500, 220);
    scene.add(dirLight);

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(6000, 6000),
      new THREE.MeshLambertMaterial({ color: GROUND_HEX }),
    );
    ground.rotation.x = -Math.PI / 2;
    scene.add(ground);

    // Roof materials carry the status color (caps) for extruded venues.
    const roofMats = new Map<BuildingStatus, THREE.MeshLambertMaterial>();
    const lineMats = new Map<BuildingStatus, THREE.LineBasicMaterial>();
    const haloMats = new Map<BuildingStatus, THREE.MeshBasicMaterial>();
    for (const s of STATUSES) {
      roofMats.set(s, new THREE.MeshLambertMaterial({ color: STATUS_TO_HEX[s] }));
      lineMats.set(s, new THREE.LineBasicMaterial({ color: darken(STATUS_TO_HEX[s]) }));
      haloMats.set(
        s,
        new THREE.MeshBasicMaterial({
          color: STATUS_TO_HEX[s],
          transparent: true,
          opacity: 0.72,
          side: THREE.DoubleSide,
        }),
      );
    }
    const unnamedRoofMat = new THREE.MeshLambertMaterial({ color: 0x9ea7b2 });
    const unnamedLineMat = new THREE.LineBasicMaterial({ color: darken(0x9ea7b2) });
    const parapetMat = new THREE.MeshLambertMaterial({ color: 0x64748b });
    const contextMats: THREE.Material[] = [];
    // Photo-derived hero set (public/buildings photos → heroModels.ts)
    const heroMats = createHeroMaterials();
    // invisible selection volumes over hero composites
    const heroPickMat = new THREE.MeshBasicMaterial({ visible: false });

    const pickables: THREE.Mesh[] = [];
    const heroHalos: Array<{ slug: string; mesh: THREE.Mesh }> = [];
    const labels: THREE.Sprite[] = [];
    // Venue centroids for tap-to-focus + the fitted-camera pose for the
    // intro dolly and "back to campus" — populated during scene build,
    // consumed by the focus effect through apiRef.
    const centers = new Map<string, { x: number; y: number; z: number; h: number }>();
    const fitPos = new THREE.Vector3();
    const fitTarget = new THREE.Vector3();
    let camAnim: {
      t0: number;
      dur: number;
      fromPos: THREE.Vector3;
      toPos: THREE.Vector3;
      fromTarget: THREE.Vector3;
      toTarget: THREE.Vector3;
    } | null = null;
    const animateTo = (toPos: THREE.Vector3, toTarget: THREE.Vector3, dur = 1100) => {
      camAnim = {
        t0: performance.now(),
        dur,
        fromPos: camera.position.clone(),
        toPos: toPos.clone(),
        fromTarget: controls.target.clone(),
        toTarget: toTarget.clone(),
      };
    };

    /**
     * Procedural window-grid wall texture. ExtrudeGeometry UVs are in
     * world meters, so a RepeatWrapping texture with repeat = (1/3.6,
     * 1/3.4) yields one window column every ~3.6 m of wall and one band
     * every ~3.4 m of height — a storey for free, on every building
     * (including the merged unnamed pool), for one canvas + one draw
     * call of texture cost.
     */
    const wallTexture = (() => {
      const c = document.createElement("canvas");
      c.width = 128;
      c.height = 128;
      const x = c.getContext("2d");
      if (x) {
        x.fillStyle = "#f5f2ea";
        x.fillRect(0, 0, 128, 128);
        x.fillStyle = "#5f6b78";
        // 2 window columns × 2 window rows per texture tile.
        x.fillRect(14, 16, 42, 34);
        x.fillRect(72, 16, 42, 34);
        x.fillRect(14, 78, 42, 34);
        x.fillRect(72, 78, 42, 34);
      }
      const t = new THREE.CanvasTexture(c);
      t.colorSpace = THREE.SRGBColorSpace;
      t.wrapS = THREE.RepeatWrapping;
      t.wrapT = THREE.RepeatWrapping;
      t.repeat.set(1 / 3.6, 1 / 3.4);
      t.magFilter = THREE.LinearFilter;
      t.generateMipmaps = true;
      return t;
    })();
    const wallMat = new THREE.MeshLambertMaterial({
      color: 0xffffff,
      map: wallTexture,
    });

    const labelSprite = (text: string): THREE.Sprite => {
      const truncated = text.length > 22 ? `${text.slice(0, 21)}…` : text;
      const canvas = document.createElement("canvas");
      canvas.width = 512;
      canvas.height = 128;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "rgba(255,255,255,0.92)";
        const pad = 20;
        const w = canvas.width - pad * 2;
        const h = canvas.height - pad * 2;
        ctx.beginPath();
        // roundRect needs Chrome 99+/Safari 16.4+; older WebViews rect() it.
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(pad, pad, w, h, 26);
        } else {
          ctx.rect(pad, pad, w, h);
        }
        ctx.fill();
        ctx.fillStyle = "#1e293b";
        ctx.font = "700 44px system-ui, -apple-system, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(truncated, canvas.width / 2, canvas.height / 2 + 2, w - 30);
      }
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      const sprite = new THREE.Sprite(
        new THREE.SpriteMaterial({ map: tex, depthWrite: false }),
      );
      sprite.scale.set(30, 7.5, 1);
      return sprite;
    };

    // Recolor shared materials when statuses arrive/change. Roofs carry
    // the status color; hero buildings get a ground status ring; label
    // pills get a matching light tint.
    const PILL_TINT: Record<BuildingStatus, number> = {
      FREE: 0xbdf0dd,
      ENDING_SOON: 0xffe8c2,
      OCCUPIED: 0xffd4d4,
      UNKNOWN: 0xffffff,
    };
    const applyStatuses = () => {
      for (const mesh of pickables) {
        const { slug, line, heroPick } = mesh.userData as {
          slug: string;
          line?: THREE.LineSegments;
          heroPick?: boolean;
        };
        // hero pick volumes stay invisible; the halo + pill carry their status
        if (heroPick) continue;
        const status: BuildingStatus = statusRef.current.get(slug) ?? "UNKNOWN";
        mesh.material = [
          roofMats.get(status) ?? roofMats.get("UNKNOWN")!,
          wallMat,
        ];
        if (line) line.material = lineMats.get(status) ?? lineMats.get("UNKNOWN")!;
      }
      for (const { slug, mesh } of heroHalos) {
        const status: BuildingStatus = statusRef.current.get(slug) ?? "UNKNOWN";
        mesh.material = haloMats.get(status) ?? haloMats.get("UNKNOWN")!;
      }
      for (const sprite of labels) {
        const { slug } = sprite.userData as { slug: string };
        const status: BuildingStatus = statusRef.current.get(slug) ?? "UNKNOWN";
        (sprite.material as THREE.SpriteMaterial).color.setHex(PILL_TINT[status]);
      }
      needsRender = true;
    };

    let needsRender = true;
    // Data projection origin, captured during scene build; the DEV ground
    // picker converts ray hits back to lng/lat through these.
    const proj = { lng: 7.977, lat: 5.042, ready: false };

    void dataPromise
      .then(([features, contextFeatures, glbManifest]) => {
        if (disposed) return;
        if (features.length === 0) throw new Error("no polygon data");

        // Auto-center on the data so CAMPUS_CENTER drift can't desync us.
        let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
        for (const f of features) {
          const g = f.geometry as { type: "Polygon"; coordinates: number[][][] };
          for (const [lng, lat] of g.coordinates[0]) {
            minLng = Math.min(minLng, lng); maxLng = Math.max(maxLng, lng);
            minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
          }
        }
        const centerLng = (minLng + maxLng) / 2;
        const centerLat = (minLat + maxLat) / 2;
        // East = +X, North = +toZ in 2D shape space -> world -Z after rotateX(-PI/2)
        const toX = (lng: number) => (lng - centerLng) * M_PER_DEG_LNG;
        const toZ = (lat: number) => (lat - centerLat) * M_PER_DEG_LAT;
        proj.lng = centerLng;
        proj.lat = centerLat;
        proj.ready = true;

        // Track building exclusion boxes in world XZ so instanced trees never
        // spawn inside a building footprint.
        const buildingBoxes: Array<{ minX: number; maxX: number; minZ: number; maxZ: number }> = [];

        // ---- 1. OSM ground context: landuse areas + roads/paths ----
        if (contextFeatures.length === 0) {
          const grid = new THREE.GridHelper(2400, 48, 0xd4d6c8, 0xdcded2);
          grid.position.y = 0.15;
          scene.add(grid);
        } else {
          const areasByTier = new Map<string, THREE.BufferGeometry[]>();
          const roadsByTier = new Map<string, THREE.BufferGeometry[]>();
          const curbGeos: THREE.BufferGeometry[] = [];
          const roadSegments: Array<[number, number, number, number]> = [];

          for (const cf of contextFeatures) {
            const { kind, tier } = cf.properties;
            if (kind === "area" && cf.geometry.type === "Polygon") {
              const outer = cf.geometry.coordinates[0];
              if (!outer || outer.length < 4) continue;
              const ring = signedArea(outer) < 0 ? [...outer].reverse() : outer;
              const pts = ring
                .slice(0, -1)
                .map(([lng, lat]) => new THREE.Vector2(toX(lng), toZ(lat)));
              const style = AREA_STYLE[tier];
              if (!style) continue;
              const geo = new THREE.ShapeGeometry(new THREE.Shape(pts));
              geo.rotateX(-Math.PI / 2);
              geo.translate(0, style.y, 0);
              const list = areasByTier.get(tier) ?? [];
              list.push(geo);
              areasByTier.set(tier, list);
            } else if (
              (kind === "road" || kind === "waterway") &&
              cf.geometry.type === "LineString"
            ) {
              const style = ROAD_STYLE[tier];
              if (!style) continue;
              const worldPts: Array<[number, number]> = cf.geometry.coordinates.map(
                ([lng, lat]) => [toX(lng), -toZ(lat)],
              );
              const ribbon = buildRoadRibbon(worldPts, style.width, style.y);
              if (ribbon) {
                const list = roadsByTier.get(tier) ?? [];
                list.push(ribbon);
                roadsByTier.set(tier, list);
              }
              if (style.curb) {
                const curb = buildRoadRibbon(worldPts, style.curb, style.y - 0.015);
                if (curb) curbGeos.push(curb);
              }
              for (let i = 0; i < worldPts.length - 1; i++) {
                roadSegments.push([
                  worldPts[i][0],
                  worldPts[i][1],
                  worldPts[i + 1][0],
                  worldPts[i + 1][1],
                ]);
              }
            }
          }

          for (const [tier, geos] of areasByTier) {
            const style = AREA_STYLE[tier];
            const mat = new THREE.MeshLambertMaterial({
              color: style.color,
              side: THREE.DoubleSide,
            });
            contextMats.push(mat);
            const merged = mergeGeometries(geos, false);
            if (merged) {
              scene.add(new THREE.Mesh(merged, mat));
              for (const g of geos) g.dispose();
            } else {
              for (const g of geos) scene.add(new THREE.Mesh(g, mat));
            }
          }

          if (curbGeos.length) {
            const curbMat = new THREE.MeshLambertMaterial({
              color: 0xd5d2c5,
              side: THREE.DoubleSide,
            });
            contextMats.push(curbMat);
            const merged = mergeGeometries(curbGeos, false);
            if (merged) {
              scene.add(new THREE.Mesh(merged, curbMat));
              for (const g of curbGeos) g.dispose();
            } else {
              for (const g of curbGeos) scene.add(new THREE.Mesh(g, curbMat));
            }
          }

          for (const [tier, geos] of roadsByTier) {
            const style = ROAD_STYLE[tier];
            const mat = new THREE.MeshLambertMaterial({
              color: style.color,
              side: THREE.DoubleSide,
            });
            contextMats.push(mat);
            const merged = mergeGeometries(geos, false);
            if (merged) {
              scene.add(new THREE.Mesh(merged, mat));
              for (const g of geos) g.dispose();
            } else {
              for (const g of geos) scene.add(new THREE.Mesh(g, mat));
            }
          }
        }

        const gltfLoader = new GLTFLoader();

        // ---- 2. Buildings (hero models + named extrusions + unnamed pool) ----
        const namedGroup = new THREE.Group();
        const unnamedGeos: THREE.ExtrudeGeometry[] = [];
        const parapetGeos: THREE.ExtrudeGeometry[] = [];

        // Precompute named building boxes so unnamed ML detections overlapping
        // a named venue don't render as stray duplicate blocks.
        const namedBoxes: Array<{ minX: number; maxX: number; minZ: number; maxZ: number }> = [];
        for (const f of features) {
          if (!f.properties.named) continue;
          const g = f.geometry as { type: "Polygon"; coordinates: number[][][] };
          let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
          for (const [lng, lat] of g.coordinates[0]) {
            const x = toX(lng);
            const z = -toZ(lat);
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
          }
          namedBoxes.push({ minX: minX - 4, maxX: maxX + 4, minZ: minZ - 4, maxZ: maxZ + 4 });
        }

        const shapeAreaM2 = (pts: THREE.Vector2[]): number => {
          let a = 0;
          for (let i = 0; i < pts.length; i++) {
            const p = pts[i];
            const q = pts[(i + 1) % pts.length];
            a += p.x * q.y - q.x * p.y;
          }
          return Math.abs(a) / 2;
        };

        for (const f of features) {
          const p = f.properties;
          const g = f.geometry as { type: "Polygon"; coordinates: number[][][] };
          const outer = g.coordinates[0];
          if (outer.length < 4) continue;
          const ring = signedArea(outer) < 0 ? [...outer].reverse() : outer;

          // Shape in XY where +X = East, +Y = North; rotateX(-PI/2) maps +Y -> -Z (North).
          const shapePts = ring
            .slice(0, -1)
            .map(([lng, lat]) => new THREE.Vector2(toX(lng), toZ(lat)));

          // Filter out noisy Microsoft ML false-positives (tiny kiosks/sheds/patches
          // and duplicate blobs overlapping a named venue). Always keep OSM buildings.
          if (!p.named && p.source === "ms-ml") {
            const areaM2 = shapeAreaM2(shapePts);
            if (areaM2 < 280) continue;
            const cCheck = areaCentroid(shapePts);
            const cx = cCheck.x;
            const cz = -cCheck.y;
            if (
              namedBoxes.some(
                (b) => cx >= b.minX && cx <= b.maxX && cz >= b.minZ && cz <= b.maxZ,
              )
            ) {
              continue;
            }
          }

          const shape = new THREE.Shape(shapePts);

          // Record world XZ bbox for tree exclusion
          let bMinX = Infinity, bMaxX = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity;
          for (const pt of shapePts) {
            const wx = pt.x;
            const wz = -pt.y;
            if (wx < bMinX) bMinX = wx;
            if (wx > bMaxX) bMaxX = wx;
            if (wz < bMinZ) bMinZ = wz;
            if (wz > bMaxZ) bMaxZ = wz;
          }
          buildingBoxes.push({
            minX: bMinX - 8,
            maxX: bMaxX + 8,
            minZ: bMinZ - 8,
            maxZ: bMaxZ + 8,
          });

          // Area-weighted (shoelace) centroid in shape space -> world (c2.x, y, -c2.y)
          const c2 = areaCentroid(shapePts);
          const worldCX = c2.x;
          const worldCZ = -c2.y;

          // ---- custom GLB models (AI photo-to-3D or scanned meshes in
          // public/models/manifest.json), taking priority over procedural heroes.
          const glbSpec = p.named ? glbManifest[p.slug] : undefined;
          if (p.named && glbSpec?.file) {
            const la = p.center
              ? new THREE.Vector3(toX(p.center[0]), 0, -toZ(p.center[1]))
              : new THREE.Vector3(worldCX, 0, worldCZ);
            const approxW = Math.max(bMaxX - bMinX - 16, 18);
            const approxD = Math.max(bMaxZ - bMinZ - 16, 14);
            const approxH = Math.max(Number(p.height_est) || 10, 6);

            const ringRadius = Math.hypot(approxW, approxD) * 0.54;
            const halo = new THREE.Mesh(
              new THREE.RingGeometry(ringRadius, ringRadius + 1.8, 36),
              haloMats.get("UNKNOWN")!,
            );
            halo.rotation.x = -Math.PI / 2;
            halo.position.set(la.x, 0.22, la.z);
            namedGroup.add(halo);
            heroHalos.push({ slug: p.slug, mesh: halo });

            const pick = new THREE.Mesh(
              new THREE.BoxGeometry(approxW + 2, approxH, approxD + 2),
              heroPickMat,
            );
            pick.position.set(la.x, approxH / 2, la.z);
            pick.userData = { slug: p.slug, heroPick: true };
            namedGroup.add(pick);
            pickables.push(pick);

            const sprite = labelSprite(p.title);
            sprite.position.set(la.x, approxH + 4, la.z);
            sprite.userData = { slug: p.slug };
            namedGroup.add(sprite);
            labels.push(sprite);

            centers.set(p.slug, {
              x: la.x,
              y: approxH / 2,
              z: la.z,
              h: approxH,
            });

            const modelUrl = `${import.meta.env.BASE_URL}models/${glbSpec.file}`;
            gltfLoader.load(
              modelUrl,
              (gltf) => {
                if (disposed) return;
                const rootObj = gltf.scene;
                const box = new THREE.Box3().setFromObject(rootObj);
                const size = box.getSize(new THREE.Vector3());
                const center = box.getCenter(new THREE.Vector3());
                const maxPlan = Math.max(size.x, size.z, 0.001);
                const s =
                  glbSpec.scale ??
                  (glbSpec.targetWidth ?? Math.max(approxW, approxD)) / maxPlan;
                rootObj.scale.setScalar(s);
                rootObj.position.set(
                  la.x - center.x * s,
                  (glbSpec.yOffset ?? 0) - box.min.y * s,
                  la.z - center.z * s,
                );
                if (glbSpec.rotationDeg) {
                  rootObj.rotation.y = (glbSpec.rotationDeg * Math.PI) / 180;
                }
                namedGroup.add(rootObj);
                needsRender = true;
              },
              undefined,
              (err) => {
                console.warn(`[3d] failed to load GLB ${modelUrl}:`, err);
              },
            );
            continue;
          }

          // ---- photo-derived heroes: real models (public/buildings/*.jpg
          // encoded in heroModels.ts), replacing the generic extrude.
          if (p.named && HERO_SLUGS.has(p.slug)) {
            const built = buildHero(p.slug, heroMats);
            if (built) {
              // Anchor at data `center` when present so pin corrections move the model.
              const la = p.center
                ? new THREE.Vector3(toX(p.center[0]), 0, -toZ(p.center[1]))
                : new THREE.Vector3(worldCX, 0, worldCZ);

              built.group.position.set(la.x, 0, la.z);
              namedGroup.add(built.group);

              // Expand tree exclusion around hero model bounds
              buildingBoxes.push({
                minX: la.x - built.W / 2 - 8,
                maxX: la.x + built.W / 2 + 8,
                minZ: la.z - built.D / 2 - 8,
                maxZ: la.z + built.D / 2 + 8,
              });

              // Subtle ground-level status ring around hero footprints
              const ringRadius = Math.hypot(built.W, built.D) * 0.54;
              const halo = new THREE.Mesh(
                new THREE.RingGeometry(ringRadius, ringRadius + 1.8, 36),
                haloMats.get("UNKNOWN")!,
              );
              halo.rotation.x = -Math.PI / 2;
              halo.position.set(la.x, 0.22, la.z);
              namedGroup.add(halo);
              heroHalos.push({ slug: p.slug, mesh: halo });

              // Invisible pick volume so selection + tap-to-focus work on
              // the composite model (heroPick: applyStatuses must not
              // overwrite its material).
              const pick = new THREE.Mesh(
                new THREE.BoxGeometry(built.W + 2, built.height, built.D + 2),
                heroPickMat,
              );
              pick.position.set(la.x, built.height / 2, la.z);
              pick.userData = { slug: p.slug, heroPick: true };
              namedGroup.add(pick);
              pickables.push(pick);

              const sprite = labelSprite(p.title);
              sprite.position.set(la.x, built.height + 4, la.z);
              sprite.userData = { slug: p.slug };
              namedGroup.add(sprite);
              labels.push(sprite);

              centers.set(p.slug, {
                x: la.x,
                y: built.height / 2,
                z: la.z,
                h: built.height,
              });
              continue;
            }
          }

          // Unnamed ML volumes get ±1.1 m deterministic jitter: ML
          // detections occasionally overlap, and exactly-equal top faces
          // between a grey blob and a colored venue would shimmer
          // (z-fighting). Distinct offsets prevent coincident surfaces.
          const base = Math.max(Number(p.height_est) || 9, 3);
          const height = p.named
            ? base
            : base + ((hashStr(p.slug) % 230) / 100 - 1.15);

          const geo = new THREE.ExtrudeGeometry(shape, {
            depth: height,
            bevelEnabled: false,
          });
          geo.rotateX(-Math.PI / 2); // extrusion +Z -> world up (+Y), +Y -> -Z (North)

          if (!p.named) {
            unnamedGeos.push(geo);
            continue;
          }

          const mesh = new THREE.Mesh(geo, [
            roofMats.get("UNKNOWN")!,
            wallMat,
          ]);
          mesh.userData = { slug: p.slug };
          mesh.renderOrder = 1;
          namedGroup.add(mesh);
          pickables.push(mesh);

          const edges = new THREE.LineSegments(
            new THREE.EdgesGeometry(geo, 18),
            unnamedLineMat,
          );
          edges.renderOrder = 2;
          namedGroup.add(edges);
          mesh.userData = { slug: p.slug, line: edges };

          const sprite = labelSprite(p.title);
          // Same center rule as the hero branch: data `center` first.
          const la = p.center
            ? new THREE.Vector3(toX(p.center[0]), 0, -toZ(p.center[1]))
            : new THREE.Vector3(worldCX, 0, worldCZ);
          sprite.position.set(la.x, height + 3.5, la.z);
          sprite.userData = { slug: p.slug };
          namedGroup.add(sprite);
          labels.push(sprite);

          centers.set(p.slug, {
            x: la.x,
            y: height / 2,
            z: la.z,
            h: height,
          });

          // Parapet lip: a thin rim following the roof edge (footprint
          // shrunk 7% toward the centroid, extruded 0.55 m).
          const parapetShape = new THREE.Shape(
            ring
              .slice(0, -1)
              .map(([lng, lat]) => {
                const x = toX(lng);
                const y = toZ(lat);
                return new THREE.Vector2(
                  c2.x + (x - c2.x) * 0.93,
                  c2.y + (y - c2.y) * 0.93,
                );
              }),
          );
          const pGeo = new THREE.ExtrudeGeometry(parapetShape, {
            depth: 0.55,
            bevelEnabled: false,
          });
          pGeo.rotateX(-Math.PI / 2);
          pGeo.translate(0, height, 0);
          parapetGeos.push(pGeo);
        }

        // Unnamed pool: one merged solid mesh + one merged edges object —
        // ~250 detections for ~2 draw calls. useGroups=false so every
        // building shares the solid stone material (useGroups=true assigns
        // materialIndex 0..N-1 which leaves buildings 2+ invisible).
        if (unnamedGeos.length) {
          const merged = mergeGeometries(unnamedGeos, false);
          if (merged) {
            const blob = new THREE.Mesh(merged, unnamedRoofMat);
            scene.add(blob);
            const blobEdges = new THREE.LineSegments(
              new THREE.EdgesGeometry(merged, 26),
              unnamedLineMat,
            );
            blobEdges.renderOrder = 2;
            scene.add(blobEdges);
            for (const geo of unnamedGeos) geo.dispose();
          } else {
            for (const geo of unnamedGeos) {
              scene.add(new THREE.Mesh(geo, unnamedRoofMat));
            }
          }
        }

        // Parapets merge into ONE mesh (shared slate material).
        if (parapetGeos.length) {
          const merged = mergeGeometries(parapetGeos, false);
          if (merged) {
            const rim = new THREE.Mesh(merged, parapetMat);
            rim.renderOrder = 2;
            scene.add(rim);
            for (const geo of parapetGeos) geo.dispose();
          } else {
            for (const geo of parapetGeos) {
              scene.add(new THREE.Mesh(geo, parapetMat));
            }
          }
        }

        scene.add(namedGroup);

        // Fit the camera to the campus extent (looking North from the South-East).
        const spanX = (maxLng - minLng) * M_PER_DEG_LNG;
        const spanZ = (maxLat - minLat) * M_PER_DEG_LAT;
        const span = Math.max(spanX, spanZ);
        const dist = Math.min(Math.max(span * 0.62, 260), 900);
        camera.position.set(dist * 0.25, dist * 0.75, dist * 0.8);
        controls.update();

        // Fitted pose + intro dolly: start 1.4x farther out and higher,
        // glide in — arrival beats an instant jump.
        fitPos.copy(camera.position);
        fitTarget.copy(controls.target);
        const introDir = camera.position.clone().sub(controls.target);
        camera.position
          .copy(controls.target)
          .addScaledVector(introDir, 1.45)
          .add(new THREE.Vector3(0, dist * 0.22, 0));
        animateTo(fitPos, fitTarget, 1600);

        applyStatuses();
        needsRender = true;
      })
      .catch((err) => {
        console.warn("[3d] scene build failed:", err);
        if (!disposed) setFailed(true);
      });

    // ---- interaction: pointer select with a drag threshold ----
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let downX = 0;
    let downY = 0;

    const onPointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
    };
    const onPointerUp = (e: PointerEvent) => {
      // A post-orbit drag is not a selection.
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6) return;
      const rect = renderer.domElement.getBoundingClientRect();
      ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(ndc, camera);
      const hit = raycaster.intersectObjects(pickables, false)[0];
      if (hit) {
        const { slug } = hit.object.userData as { slug: string };
        selectRef.current(slug);
      } else {
        selectRef.current("");
      }
    };
    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    renderer.domElement.addEventListener("pointerup", onPointerUp);

    // DEV ground-truth picker: double-click the ground to read its
    // lng/lat — feeds venue pin corrections (PIN_OVERRIDES in the
    // polygon build). Ground plane only; buildings are not raycast here.
    let onDbl: ((e: MouseEvent) => void) | null = null;
    if (import.meta.env.DEV) {
      const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
      const groundHit = new THREE.Vector3();
      onDbl = (e: MouseEvent) => {
        const rect = renderer.domElement.getBoundingClientRect();
        ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera(ndc, camera);
        if (raycaster.ray.intersectPlane(groundPlane, groundHit)) {
          devCoordsRef.current?.([
            groundHit.x / M_PER_DEG_LNG + proj.lng,
            -groundHit.z / M_PER_DEG_LAT + proj.lat,
          ]);
        }
      };
      renderer.domElement.addEventListener("dblclick", onDbl);
    }

    // ---- sizing ----
    const resize = () => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w === 0 || h === 0) return;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      needsRender = true;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(container);

    // ---- render-on-demand loop ----
    const loop = () => {
      raf = requestAnimationFrame(loop);
      // Camera flights: eased lerp; OrbitControls re-reads camera.position
      // each update, so lerping position+target stays consistent.
      if (camAnim) {
        const t = Math.min(
          Math.max((performance.now() - camAnim.t0) / camAnim.dur, 0),
          1,
        );
        const k = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        camera.position.lerpVectors(camAnim.fromPos, camAnim.toPos, k);
        controls.target.lerpVectors(camAnim.fromTarget, camAnim.toTarget, k);
        if (t >= 1) camAnim = null;
      }
      // controls.update() returns true when the camera transform moved.
      const moved = controls.update();
      if (moved || needsRender) {
        needsRender = false;
        renderer.render(scene, camera);
      }
    };
    raf = requestAnimationFrame(loop);

    // Exposed to the focus effect (lives outside this effect closure).
    apiRef.current = {
      focus: (slug: string) => {
        const c = centers.get(slug);
        if (!c) return;
        const dir = camera.position.clone().sub(controls.target);
        if (dir.lengthSq() < 0.001) dir.set(0.4, 0.7, 0.6);
        dir.normalize();
        const pos = new THREE.Vector3(c.x, c.y, c.z)
          .addScaledVector(dir, Math.max(c.h * 2.4, 95))
          .add(new THREE.Vector3(0, Math.max(c.h * 0.9, 26), 0));
        animateTo(pos, new THREE.Vector3(c.x, c.y, c.z), 1100);
      },
      unFocus: () => animateTo(fitPos, fitTarget, 1300),
      ready: true,
    };

    // Statuses can resolve after first paint (API fetch) — recolor on a
    // slow tick; cheap (shared-material swap, no geometry work).
    const statusTick = window.setInterval(applyStatuses, 1500);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      window.clearInterval(statusTick);
      ro.disconnect();
      controls.dispose();
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      if (onDbl) renderer.domElement.removeEventListener("dblclick", onDbl);
      scene.traverse((obj) => {
        if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments) {
          obj.geometry.dispose();
        }
        if (obj instanceof THREE.Sprite) {
          (obj.material as THREE.SpriteMaterial).map?.dispose();
          obj.material.dispose();
        }
      });
      for (const m of roofMats.values()) m.dispose();
      for (const m of lineMats.values()) m.dispose();
      for (const m of haloMats.values()) m.dispose();
      for (const m of contextMats) m.dispose();
      unnamedRoofMat.dispose();
      unnamedLineMat.dispose();
      parapetMat.dispose();
      heroPickMat.dispose();
      disposeHeroMaterials(heroMats);
      wallMat.dispose();
      wallTexture.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
    // dataPromise is stable (useMemo []); statuses flow via statusRef.
  }, [dataPromise]);

  // Declarative side of tap-to-focus: the page lifts the selection into
  // `focusSlug`; this effect translates it into a camera flight.
  useEffect(() => {
    const api = apiRef.current;
    if (!api || !api.ready) return;
    if (focusSlug === null) return; // initial state — leave the camera
    if (focusSlug === "") api.unFocus();
    else api.focus(focusSlug);
  }, [focusSlug]);

  if (failed) {
    return (
      <div className="flex h-full w-full items-center justify-center p-8 text-center">
        <p className="max-w-sm text-sm text-neutral-600">
          3D scene failed to load — your device or browser may not support
          WebGL. The 2D map has the same availability colors.
        </p>
      </div>
    );
  }
  return <div ref={containerRef} className="h-full w-full" />;
}
