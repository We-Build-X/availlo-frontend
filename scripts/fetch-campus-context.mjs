/**
 * fetch-campus-context.mjs
 *
 * Fetches OpenStreetMap roads, footpaths, green areas, sports pitches,
 * parking, and water inside the UNIUYO main campus bbox using the
 * official OSM v0.6 `/api/0.6/map.json` endpoint (fast, no Overpass
 * queue) and writes a compact GeoJSON FeatureCollection to
 * `public/data/campus-context.geojson`.
 *
 * Usage:
 *   node scripts/fetch-campus-context.mjs
 *   node scripts/fetch-campus-context.mjs --from /tmp/osm-map.json
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(root, "public/data/campus-context.geojson");

// [minLng, minLat, maxLng, maxLat] — matches campus-polygons bbox + slight fringe
const OSM_BBOX = "7.966,5.032,7.990,5.052";
const OSM_URL = `https://api.openstreetmap.org/api/0.6/map.json?bbox=${OSM_BBOX}`;

async function fetchOsmMap() {
  console.log(`Fetching ${OSM_URL} ...`);
  const res = await fetch(OSM_URL, {
    headers: {
      "User-Agent": "availlo-campus-3d/1.0 (https://github.com/availlo)",
      Accept: "application/json",
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

function classifyRoad(hw) {
  if (["primary", "secondary", "trunk", "trunk_link", "primary_link"].includes(hw)) {
    return "major";
  }
  if (["tertiary", "unclassified", "residential", "living_street"].includes(hw)) {
    return "road";
  }
  if (["service", "track"].includes(hw)) return "service";
  if (["footway", "path", "pedestrian", "steps", "cycleway"].includes(hw)) {
    return "path";
  }
  return "service";
}

function classifyArea(tags) {
  if (tags.amenity === "parking") return "parking";
  if (tags.natural === "water" || tags.waterway) return "water";
  if (
    tags.leisure === "pitch" ||
    tags.leisure === "stadium" ||
    tags.leisure === "sports_centre"
  ) {
    return "pitch";
  }
  if (
    tags.natural === "wood" ||
    tags.landuse === "forest" ||
    tags.landuse === "orchard"
  ) {
    return "woods";
  }
  if (
    tags.leisure === "park" ||
    tags.leisure === "garden" ||
    tags.landuse === "grass" ||
    tags.landuse === "meadow" ||
    tags.landuse === "recreation_ground" ||
    tags.landuse === "farmland" ||
    tags.natural === "scrub" ||
    tags.natural === "grassland"
  ) {
    return "green";
  }
  if (tags.amenity === "university" || tags.landuse === "education") {
    return "campus";
  }
  return null;
}

async function main() {
  const fromIdx = process.argv.indexOf("--from");
  const raw =
    fromIdx !== -1 && process.argv[fromIdx + 1]
      ? JSON.parse(readFileSync(process.argv[fromIdx + 1], "utf8"))
      : await fetchOsmMap();

  // Build node lookup table for OSM v0.6 map.json format
  const nodeMap = new Map();
  for (const el of raw.elements ?? []) {
    if (el.type === "node" && Number.isFinite(el.lon) && Number.isFinite(el.lat)) {
      nodeMap.set(el.id, [Number(el.lon.toFixed(6)), Number(el.lat.toFixed(6))]);
    }
  }

  const features = [];
  let roads = 0;
  let areas = 0;
  const tierCounts = {};

  for (const el of raw.elements ?? []) {
    if (el.type !== "way") continue;
    let coords = [];
    if (Array.isArray(el.geometry)) {
      coords = el.geometry
        .map((p) => [Number(p.lon.toFixed(6)), Number(p.lat.toFixed(6))])
        .filter(([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat));
    } else if (Array.isArray(el.nodes)) {
      for (const nid of el.nodes) {
        const pt = nodeMap.get(nid);
        if (pt) coords.push(pt);
      }
    }
    if (coords.length < 2) continue;

    const tags = el.tags ?? {};

    if (tags.highway) {
      const tier = classifyRoad(tags.highway);
      roads++;
      tierCounts[`road:${tier}`] = (tierCounts[`road:${tier}`] || 0) + 1;
      features.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: coords },
        properties: {
          kind: "road",
          tier,
          highway: tags.highway,
          name: tags.name ?? undefined,
        },
      });
      continue;
    }

    const areaKind = classifyArea(tags);
    if (!areaKind) continue;

    const first = coords[0];
    const last = coords[coords.length - 1];
    const isClosed =
      coords.length >= 4 &&
      Math.abs(first[0] - last[0]) < 1e-6 &&
      Math.abs(first[1] - last[1]) < 1e-6;

    if (isClosed) {
      areas++;
      tierCounts[`area:${areaKind}`] = (tierCounts[`area:${areaKind}`] || 0) + 1;
      features.push({
        type: "Feature",
        geometry: { type: "Polygon", coordinates: [coords] },
        properties: {
          kind: "area",
          tier: areaKind,
          name: tags.name ?? undefined,
        },
      });
    } else if (tags.waterway) {
      roads++;
      tierCounts["waterway"] = (tierCounts["waterway"] || 0) + 1;
      features.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: coords },
        properties: {
          kind: "waterway",
          tier: "water",
          name: tags.name ?? undefined,
        },
      });
    }
  }

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify({ type: "FeatureCollection", features }));
  console.log(
    `Wrote ${OUT}: ${roads} roads/waterways, ${areas} areas (${features.length} total).`,
  );
  console.log("Breakdown:", tierCounts);
}

main().catch((err) => {
  console.error("fetch-campus-context failed:", err);
  process.exit(1);
});
