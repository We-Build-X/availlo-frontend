/**
 * Photo-derived hero models.
 *
 * Eleven real photos of campus buildings live in public/buildings/. I
 * looked at each one and encoded what it shows — roof form, storey count,
 * facade rhythm, entrance treatment and the paint palette — as a
 * parametric spec, built from merged primitives. One rule: photo-derived
 * DIMENSIONS everywhere — three venues (NEB, 5 ARMS, Faculty of Eng.) had
 * matched badly-sized footprint blobs (7×13 m / 19×21 m), and even good
 * footprints (Computing: 50×44 m) disagree with the photo's aspect ratio.
 * Positions still come from the data, so pin corrections move the model.
 *
 * Photo → spec:
 *   necb                     "New Engineering Classroom Block" 4 fl yellow
 *   science-lecture-theatre  1000 Cap: cream curved corner, red colonnade
 *   faculty-of-computing     TETFund block: cream + red banding, low gable
 *   5-arms                   long hall, big green gable over red pilasters
 *   engineering-lecture-theater   ELT photo: octagon pavilion, green cone
 *   new-engineering-block-neb     NEB photo: curved corner, green flat roof
 *   faculty-of-engineering   FL/GD photo: walkway balconies on stone base
 *   agric-lecture-theater    salmon bands, screen-block ends, green flat
 */
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

export interface HeroMats {
  [key: string]: THREE.MeshLambertMaterial;
}

export function createHeroMaterials(): HeroMats {
  const lambert = (color: number) =>
    new THREE.MeshLambertMaterial({ color });
  return {
    // walls — Exact Colors from the photos
    necbWall: lambert(0xe7c46b),
    scienceWall: lambert(0xf3e5c0),
    facultyWall: lambert(0xf2e3b2),
    agricWall: lambert(0xefcb8b),
    fiveWall: lambert(0xe9c46a),
    nebWall: lambert(0xf0e3c0),
    computingWall: lambert(0xf2eadb),
    // accents
    red: lambert(0xa93226), // 1000 cap columns, 5 ARMS pilasters, ELT band
    salmon: lambert(0xc0603a), // agric bands, NEB parapet trim
    white: lambert(0xf5f2ea), // fascia bands + balcony railings
    plinthDark: lambert(0x3a3f45), // EngFL stone dado
    door: lambert(0x4a3428),
    // glass — louvre-window tint seen on NECB tower
    glass: lambert(0x394a57),
    // roofs — green metal sheet, two richness levels + dark cone
    roofGreen: lambert(0x2f6b45),
    roofGreenLight: lambert(0x4f7f63), // computing standing seam
    roofGreenDark: lambert(0x23523a), // agric slab
    roofSlate: lambert(0x59646b), // eng faculty hall wing (grey-green photo)
  };
}

export function disposeHeroMaterials(mats: HeroMats) {
  for (const m of Object.values(mats)) m.dispose();
}

interface HeroSpec {
  /** wall / accent / roof / glass material keys */
  wall: string;
  glass: string;
  roof: string;
  accent?: string;
  /** photo-derived plan dimensions (meters) */
  W: number;
  D: number;
  storeys: number;
  floorH: number;
  roofKind: "flat" | "gable" | "cone";
  /** roof rise above the wall top */
  roofH: number;
  plinth?: { h: number; mat: string };
  /** per-storey recessed walkway balcony on the two long facades */
  balconies?: boolean;
  /** column row along the front (south) facade */
  colonnade?: { n: number; h: number; mat: string };
  /** perimeter glass grid: bays along X and Z per floor */
  baysX?: number;
  baysZ?: number;
  /** quarter-cylinder rounded corner radius (front-left) */
  curvedCorner?: number;
  /** NECB stair tower at the east end + hipped canopy over its entrance */
  tower?: { w: number; d: number; extraH: number };
  /** white fascia band just below the roofline */
  fascia?: boolean;
  /** grouped windows under a gable (5 ARMS / Computing) */
  pilasters?: { n: number; mat: string; w?: number };
  hallWing?: { w: number; d: number; h: number; roof: string };
  octagon?: { radius: number; annexW: number; annexD: number };
}

const SPECS: Record<string, HeroSpec> = {
  // "New Engineering Classroom Block" — 4 storeys, continuous open
  // walkways each level, louvre-window stair tower, green hipped entry
  // canopy, mustard paint, grey dado.
  necb: {
    wall: "necbWall",
    glass: "glass",
    roof: "roofGreen",
    accent: "white",
    W: 66,
    D: 27,
    storeys: 4,
    floorH: 3.45,
    roofKind: "flat",
    roofH: 0.9,
    balconies: true,
    baysZ: 3,
    plinth: { h: 0.9, mat: "white" },
    tower: { w: 10, d: 15, extraH: 2 },
  },

  // "Science Lecture Theatre (1k Cap)" — cream curved entrance corner,
  // maroon colonnade + plinth, white fascia under green low roof.
  "science-lecture-theatre": {
    wall: "scienceWall",
    glass: "glass",
    roof: "roofGreenLight",
    accent: "red",
    W: 46,
    D: 34,
    storeys: 2,
    floorH: 4.1,
    roofKind: "flat",
    roofH: 0.9,
    curvedCorner: 5.5,
    colonnade: { n: 6, h: 3.9, mat: "red" },
    baysZ: 2,
    plinth: { h: 1.0, mat: "red" },
    fascia: true,
  },

  // "Faculty of Computing Science" — cream + red horizontal band and
  // pilasters, white window band, low green standing-seam gable.
  "faculty-of-computing": {
    wall: "computingWall",
    glass: "glass",
    roof: "roofGreenLight",
    accent: "red",
    W: 50,
    D: 16,
    storeys: 2,
    floorH: 3.7,
    roofKind: "gable",
    roofH: 2.4,
    baysX: 8,
    pilasters: { n: 9, mat: "red", w: 0.45 },
  },

  // "5 ARMS" — single tall hall, long green gable, brick-red pilasters
  // rhythm on yellow, red plinth.
  "5-arms": {
    wall: "fiveWall",
    glass: "glass",
    roof: "roofGreen",
    accent: "red",
    W: 78,
    D: 24,
    storeys: 1,
    floorH: 7.0,
    roofKind: "gable",
    roofH: 4.2,
    baysX: 12,
    baysZ: 2,
    pilasters: { n: 13, mat: "red", w: 0.6 },
    plinth: { h: 1.0, mat: "red" },
  },

  // "Engineering Lecture Theater" (ELT photo) — octagonal pavilion with
  // a huge green cone roof and orange fascia band; small orange annex.
  "engineering-lecture-theater": {
    wall: "scienceWall",
    glass: "glass",
    roof: "roofGreen",
    accent: "red",
    W: 33,
    D: 30,
    storeys: 1,
    floorH: 5.2,
    roofKind: "cone",
    roofH: 6.2,
    octagon: { radius: 16.4, annexW: 9, annexD: 7 },
  },

  // "New Engineering Block (NEB)" — curved corner tower, red ground
  // colonnade, green flat roof with red parapet trim, dark louvres.
  neb: {
    wall: "nebWall",
    glass: "glass",
    roof: "roofGreen",
    accent: "red",
    W: 58,
    D: 28,
    storeys: 3,
    floorH: 3.6,
    roofKind: "flat",
    roofH: 0.9,
    curvedCorner: 5,
    colonnade: { n: 4, h: 4.0, mat: "red" },
    baysX: 5,
    baysZ: 2,
  },

  // "Faculty of Engineering" (FL/GD photo) — long 3-storey block with
  // open walkways standing on a dark stone base, big grey-green gable
  // hall mid-block.
  "faculty-of-engineering": {
    wall: "facultyWall",
    glass: "glass",
    roof: "roofSlate",
    accent: "white",
    W: 62,
    D: 16,
    storeys: 3,
    floorH: 3.4,
    roofKind: "flat",
    roofH: 0.8,
    balconies: true,
    baysZ: 2,
    plinth: { h: 1.0, mat: "plinthDark" },
    hallWing: { w: 17, d: 17.5, h: 8.2, roof: "roofGreenLight" },
  },

  // "Agric Lecture Theater" — salmon columns/bands, screen-block end
  // walls, upper walkway, dark-green flat roof.
  "agric-lecture-theater": {
    wall: "agricWall",
    glass: "glass",
    roof: "roofGreenDark",
    accent: "salmon",
    W: 42,
    D: 26,
    storeys: 2,
    floorH: 3.9,
    roofKind: "flat",
    roofH: 0.8,
    colonnade: { n: 5, h: 3.9, mat: "salmon" },
    baysX: 4,
    baysZ: 2,
    plinth: { h: 0.9, mat: "salmon" },
  },
};

export const HERO_SLUGS = new Set(Object.keys(SPECS));

export interface HeroBuild {
  group: THREE.Group;
  /** total height incl. roof — for labels, focus distance, pick volume */
  height: number;
  W: number;
  D: number;
}

/** Build a photo-derived hero. `slug` must be in HERO_SLUGS. */
export function buildHero(slug: string, mats: HeroMats): HeroBuild | null {
  const spec = SPECS[slug];
  if (!spec) return null;
  const { W, D } = spec;
  const H = spec.storeys * spec.floorH;

  // primitive lists per material → merged into one mesh per material
  const parts = new Map<THREE.MeshLambertMaterial, THREE.BufferGeometry[]>();
  const put = (key: string, geo: THREE.BufferGeometry) => {
    const list = parts.get(mats[key]);
    if (list) list.push(geo);
    else parts.set(mats[key], [geo]);
  };
  const box = (
    mat: string,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
  ) => {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(x, y, z);
    put(mat, g);
  };
  const cyl = (
    mat: string,
    rTop: number,
    rBottom: number,
    h: number,
    seg: number,
    x: number,
    y: number,
    z: number,
  ) => {
    const g = new THREE.CylinderGeometry(rTop, rBottom, h, seg);
    g.translate(x, y, z);
    put(mat, g);
  };

  // ---- main volume + plinth ------------------------------------------
  if (spec.octagon) {
    cyl(spec.wall, spec.octagon.radius, spec.octagon.radius, H, 8, 0, H / 2, 0);
  } else {
    box(spec.wall, W, H, D, 0, H / 2, 0);
    if (spec.plinth) {
      box(
        spec.plinth.mat,
        W + 0.3,
        spec.plinth.h,
        D + 0.3,
        0,
        spec.plinth.h / 2,
        0,
      );
    }
    if (spec.curvedCorner) {
      // full cylinder centred on the front-left corner — reads as a
      // rounded corner volume like the photos
      cyl(
        spec.wall,
        spec.curvedCorner,
        spec.curvedCorner,
        H,
        20,
        -W / 2,
        H / 2 + (spec.plinth?.h ?? 0),
        D / 2,
      );
    }
  }

  // ---- windows --------------------------------------------------------
  const glassHalf = 1.35;
  const addWindow = (x: number, y: number, z: number, w: number, d: number) => {
    box(spec.glass, w, glassHalf * 2 * 0.62, d, x, y, z);
  };
  if (!spec.balconies && !spec.octagon) {
    const baysX = spec.baysX ?? Math.max(2, Math.round(W / 5.2));
    const baysZ = spec.baysZ ?? 2;
    for (let s = 0; s < spec.storeys; s++) {
      const y = s * spec.floorH + spec.floorH * 0.52;
      for (let i = 0; i < baysX; i++) {
        const x = -W / 2 + (W * (i + 0.5)) / baysX;
        // ground floor centre bay is the entrance
        if (s === 0 && Math.abs(x) < 1.8) continue;
        addWindow(x, y, D / 2 + 0.02, (W / baysX) * 0.58, 0.14);
        addWindow(x, y, -D / 2 - 0.02, (W / baysX) * 0.58, 0.14);
      }
      for (let i = 0; i < baysZ; i++) {
        const z = -D / 2 + (D * (i + 0.5)) / baysZ;
        addWindow(W / 2 + 0.02, y, z, 0.14, (D / baysZ) * 0.5);
        addWindow(-W / 2 - 0.02, y, z, 0.14, (D / baysZ) * 0.5);
      }
    }
    // entrance door at the front centre
    box("door", 1.8, 2.4, 0.2, 0, 1.2, D / 2 + 0.1);
  }

  // ---- walkway balconies (necb / fac eng / agric levels) --------------
  if (spec.balconies) {
    for (let s = 0; s < spec.storeys; s++) {
      const y0 = s * spec.floorH;
      for (const zs of [1, -1]) {
        // recessed glazing strip behind the walkway
        box(
          spec.glass,
          W * 0.94,
          spec.floorH - 1.15,
          0.16,
          0,
          y0 + (spec.floorH - 1.15) / 2 + 0.55,
          zs * (D / 2 - 0.75),
        );
        // projecting slab lip
        box(
          "white",
          W * 0.99,
          0.22,
          1.7,
          0,
          y0 + 0.85,
          zs * (D / 2 + 0.1),
        );
        // balustrade rail
        box(
          "white",
          W * 0.94,
          0.55,
          0.08,
          0,
          y0 + 1.35,
          zs * (D / 2 + 0.55),
        );
      }
    }
  } else if (spec.colonnade) {
    const { n, h, mat } = spec.colonnade;
    for (let i = 0; i < n; i++) {
      const x = -W / 2 + 2 + ((W - 4) * i) / (n - 1);
      cyl(mat, 0.27, 0.27, h, 10, x, (spec.plinth?.h ?? 0) + h / 2, D / 2 + 0.5);
    }
    // lintel band tying the columns together
    // (photo: solid band above colonnade)
    if (spec.accent) {
      box(
        spec.accent,
        W * 0.86,
        0.42,
        0.5,
        0,
        (spec.plinth?.h ?? 0) + h + 0.2,
        D / 2 + 0.25,
      );
    }
  }

  // ---- pilasters rhythm (5 ARMS / Computing) --------------------------
  if (spec.pilasters) {
    const { n, mat, w = 0.5 } = spec.pilasters;
    for (let i = 0; i < n; i++) {
      const x = -W / 2 + (W * (i + 0.5)) / n;
      box(mat, w, H, 0.3, x, H / 2, D / 2 + 0.14);
      box(mat, w, H, 0.3, x, H / 2, -D / 2 - 0.14);
    }
  }

  // ---- fascia band (science) ------------------------------------------
  if (spec.fascia && spec.accent === "red") {
    box("white", W + 0.4, 0.85, D + 0.4, 0, H - 0.5, 0);
  }

  // ---- stair tower (necb) ---------------------------------------------
  if (spec.tower) {
    const tw = spec.tower;
    const tH = H + tw.extraH;
    box(spec.wall, tw.w, tH, tw.d, W / 2 - tw.w / 2, tH / 2, 0);
    // louvre grid on the tower's long faces
    for (let s = 0; s < spec.storeys; s++) {
      for (let i = 0; i < 3; i++) {
        const x = W / 2 - tw.w / 2 - 3 + i * 3;
        addWindow(x, s * spec.floorH + 2, D / 2 + 0.02, 2.2, 0.14);
        addWindow(x, s * spec.floorH + 2, -D / 2 - 0.02, 2.2, 0.14);
      }
    }
    // hipped green entry canopy over the tower front
    const cp = new THREE.ConeGeometry(5, 2.6, 4);
    cp.rotateY(Math.PI / 4);
    cp.translate(W / 2 - tw.w / 2, 4.1, D / 2 + 2.2);
    put(spec.roof, cp);
    cyl("white", 0.2, 0.2, 3.2, 8, W / 2 - tw.w / 2 - 1.6, 1.6, D / 2 + 2.2);
    cyl("white", 0.2, 0.2, 3.2, 8, W / 2 - tw.w / 2 + 1.6, 1.6, D / 2 + 2.2);
  }

  // ---- hall wing (fac eng big gable) ----------------------------------
  if (spec.hallWing) {
    const hw = spec.hallWing;
    box(spec.wall, hw.w, hw.h, hw.d, W / 2 - hw.w / 2 - 1, hw.h / 2, 0);
    gable(put, hw.roof, hw.w + 1.6, hw.d + 1.6, hw.h, hw.h * 0.42);
  }

  // ---- roofs ------------------------------------------------------------
  let totalH = H;
  if (spec.roofKind === "flat") {
    box(spec.roof, W + 0.75, 0.45, D + 0.75, 0, H + 0.22, 0);
    // parapet rim
    box(
      spec.accent ?? spec.roof,
      W + 0.75,
      0.8,
      0.26,
      0,
      H + 0.5,
      D / 2 + 0.5,
    );
    box(
      spec.accent ?? spec.roof,
      W + 0.75,
      0.8,
      0.26,
      0,
      H + 0.5,
      -D / 2 - 0.5,
    );
    box(
      spec.accent ?? spec.roof,
      0.26,
      0.8,
      D + 0.7,
      W / 2 + 0.5,
      H + 0.5,
      0,
    );
    box(
      spec.accent ?? spec.roof,
      0.26,
      0.8,
      D + 0.7,
      -W / 2 - 0.5,
      H + 0.5,
      0,
    );
    totalH = H + 0.9;
  } else if (spec.roofKind === "gable") {
    totalH = gable(put, spec.roof, W, D, H, spec.roofH);
  } else if (spec.roofKind === "cone" && spec.octagon) {
    const r = spec.octagon.radius;
    cyl(spec.roof, 0.05, r + 1.7, spec.roofH, 8, 0, H + spec.roofH / 2, 0);
    // orange fascia ring between wall and roof
    cyl(spec.accent ?? "white", r + 0.2, r + 0.2, 0.45, 8, 0, H - 0.2, 0);
    // annex office box to the east (photo)
    box(spec.accent ?? "white", spec.octagon.annexW, 3.6, spec.octagon.annexD, r + spec.octagon.annexW / 2 - 1, 1.8, 2);
    totalH = H + spec.roofH;
  }

  // ---- merge per material into one mesh each ---------------------------
  const group = new THREE.Group();
  for (const [mat, geos] of parts) {
    const merged = mergeGeometries(geos, false);
    if (merged) {
      group.add(new THREE.Mesh(merged, mat));
      for (const g of geos) g.dispose();
    } else {
      for (const g of geos) group.add(new THREE.Mesh(g, mat));
    }
  }
  return { group, height: totalH, W, D };
}

/** Gable roof: triangular prism with the ridge along X, eave overhang. */
function gable(
  putKey: (key: string, geo: THREE.BufferGeometry) => void,
  matKey: string,
  w: number,
  d: number,
  wallH: number,
  rise: number,
): number {
  const overhang = 1.3;
  const o = d / 2 + overhang;
  const shape = new THREE.Shape([
    new THREE.Vector2(-o, 0),
    new THREE.Vector2(0, rise),
    new THREE.Vector2(o, 0),
  ]);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: w + 2 * overhang,
    bevelEnabled: false,
  });
  // extrusion +Z → ridge along X; centre the prism on the plan
  geo.rotateY(Math.PI / 2);
  geo.translate(-(w + 2 * overhang) / 2, wallH, 0);
  putKey(matKey, geo);
  return wallH + rise;
}
