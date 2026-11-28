/**
 * MapboxCampus3D
 *
 * Interactive 3D satellite viewer for the University of Uyo main campus:
 * - High-resolution Mapbox `satellite-streets-v12` imagery (shows every real
 *   road, inner walkway, footpath between venues, lawn, and tree automatically)
 * - Real 3D elevation via Mapbox Terrain DEM + atmospheric fog
 * - 3D extruded campus buildings from `public/data/campus-polygons.geojson`,
 *   with named venues dynamically colored by live room availability
 * - Smooth 3D fly-to focus on tap + NavigationControl (rotate/pitch/zoom)
 */

import { useEffect, useRef, useState } from "react";
import "mapbox-gl/dist/mapbox-gl.css";
import {
  CAMPUS_CENTER,
  CAMPUS_MAX_BOUNDS,
  mapboxgl,
} from "@/integrations/mapbox/client";
import type { BuildingStatus } from "@/hooks/useBuildingStatus";

interface MapboxCampus3DProps {
  statusBySlug: Map<string, BuildingStatus>;
  onSelect: (slug: string) => void;
  focusSlug?: string | null;
  onDevCoords?: (lngLat: [number, number]) => void;
}

interface RawPolyFeature {
  type: "Feature";
  id?: string;
  geometry: { type: string; coordinates: unknown };
  properties: {
    slug: string;
    title: string;
    named: boolean;
    height_est: number;
    source: string;
    center?: [number, number];
  };
}

const SOURCE_BUILDINGS = "campus-3d-buildings";
const SOURCE_LABELS = "campus-3d-labels";
const LAYER_UNNAMED = "campus-3d-unnamed";
const LAYER_NAMED = "campus-3d-named";
const LAYER_LABELS = "campus-3d-label-layer";

const INITIAL_CAMERA = {
  center: CAMPUS_CENTER,
  zoom: 16.3,
  pitch: 58,
  bearing: -24,
};

export default function MapboxCampus3D({
  statusBySlug,
  onSelect,
  focusSlug = null,
  onDevCoords,
}: MapboxCampus3DProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const loadedRef = useRef(false);
  const centersRef = useRef(new Map<string, [number, number]>());
  const slugsRef = useRef<string[]>([]);

  const statusRef = useRef(statusBySlug);
  const selectRef = useRef(onSelect);
  const devCoordsRef = useRef(onDevCoords);
  statusRef.current = statusBySlug;
  selectRef.current = onSelect;
  devCoordsRef.current = onDevCoords;

  const [error, setError] = useState<string | null>(null);

  const applyStatuses = () => {
    const map = mapRef.current;
    if (!map || !loadedRef.current || !map.getSource(SOURCE_BUILDINGS)) return;
    for (const slug of slugsRef.current) {
      const status = statusRef.current.get(slug) ?? "UNKNOWN";
      map.setFeatureState({ source: SOURCE_BUILDINGS, id: slug }, { status });
      map.setFeatureState({ source: SOURCE_LABELS, id: slug }, { status });
    }
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    if (!mapboxgl.accessToken) {
      setError("Mapbox token (VITE_MAPBOX_TOKEN) is not configured.");
      return;
    }

    let disposed = false;
    const map = new mapboxgl.Map({
      container,
      style: "mapbox://styles/mapbox/satellite-streets-v12",
      center: INITIAL_CAMERA.center,
      zoom: INITIAL_CAMERA.zoom,
      pitch: INITIAL_CAMERA.pitch,
      bearing: INITIAL_CAMERA.bearing,
      minZoom: 14.5,
      maxZoom: 20,
      maxPitch: 78,
      maxBounds: CAMPUS_MAX_BOUNDS,
      antialias: true,
    });
    mapRef.current = map;

    map.addControl(
      new mapboxgl.NavigationControl({ visualizePitch: true }),
      "bottom-right",
    );

    map.on("load", async () => {
      if (disposed) return;

      // 1. Real 3D elevation + atmospheric horizon
      if (!map.getSource("mapbox-dem")) {
        map.addSource("mapbox-dem", {
          type: "raster-dem",
          url: "mapbox://mapbox.mapbox-terrain-dem-v1",
          tileSize: 512,
          maxzoom: 14,
        });
        map.setTerrain({ source: "mapbox-dem", exaggeration: 1.25 });
      }
      map.setFog({
        color: "rgb(232, 238, 244)",
        "high-color": "rgb(142, 182, 224)",
        "horizon-blend": 0.08,
        "space-color": "rgb(11, 11, 25)",
        "star-intensity": 0,
      });

      // 2. Load joined campus footprints
      try {
        const res = await fetch(
          `${import.meta.env.BASE_URL}data/campus-polygons.geojson`,
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = (await res.json()) as { features: RawPolyFeature[] };
        if (disposed) return;

        const validPolys = raw.features.filter(
          (f) =>
            f.geometry?.type === "Polygon" &&
            f.properties?.source !== "hand-box",
        );

        const labelFeatures: Array<{
          type: "Feature";
          id: string;
          geometry: { type: "Point"; coordinates: [number, number] };
          properties: { slug: string; title: string };
        }> = [];

        const namedSlugs: string[] = [];
        const centers = new Map<string, [number, number]>();

        for (const f of validPolys) {
          const slug = f.properties.slug;
          if (f.properties.named && slug) {
            namedSlugs.push(slug);
            const pt = f.properties.center;
            if (pt && pt.length === 2) {
              centers.set(slug, pt);
              labelFeatures.push({
                type: "Feature",
                id: slug,
                geometry: { type: "Point", coordinates: pt },
                properties: { slug, title: f.properties.title },
              });
            }
          }
        }

        slugsRef.current = namedSlugs;
        centersRef.current = centers;

        map.addSource(SOURCE_BUILDINGS, {
          type: "geojson",
          data: {
            type: "FeatureCollection",
            features: validPolys,
          } as mapboxgl.GeoJSONSourceSpecification["data"],
          promoteId: "slug",
        });

        map.addSource(SOURCE_LABELS, {
          type: "geojson",
          data: {
            type: "FeatureCollection",
            features: labelFeatures,
          } as mapboxgl.GeoJSONSourceSpecification["data"],
          promoteId: "slug",
        });

        // Unnamed campus buildings: subtle translucent 3D massing
        map.addLayer({
          id: LAYER_UNNAMED,
          type: "fill-extrusion",
          source: SOURCE_BUILDINGS,
          filter: ["==", ["get", "named"], false],
          paint: {
            "fill-extrusion-color": "#e2e8f0",
            "fill-extrusion-height": [
              "max",
              ["coalesce", ["to-number", ["get", "height_est"]], 7],
              4,
            ],
            "fill-extrusion-base": 0,
            "fill-extrusion-opacity": 0.55,
            "fill-extrusion-vertical-gradient": true,
          },
        });

        // Named venues: status-colored 3D extrusions
        map.addLayer({
          id: LAYER_NAMED,
          type: "fill-extrusion",
          source: SOURCE_BUILDINGS,
          filter: ["==", ["get", "named"], true],
          paint: {
            "fill-extrusion-color": [
              "match",
              ["feature-state", "status"],
              "FREE",
              "#10b981",
              "ENDING_SOON",
              "#f59e0b",
              "OCCUPIED",
              "#ef4444",
              "#64748b",
            ],
            "fill-extrusion-height": [
              "max",
              ["coalesce", ["to-number", ["get", "height_est"]], 10],
              5,
            ],
            "fill-extrusion-base": 0,
            "fill-extrusion-opacity": 0.86,
            "fill-extrusion-vertical-gradient": true,
          },
        });

        // Venue labels above buildings
        map.addLayer({
          id: LAYER_LABELS,
          type: "symbol",
          source: SOURCE_LABELS,
          layout: {
            "text-field": ["get", "title"],
            "text-font": ["DIN Pro Bold", "Arial Unicode MS Bold"],
            "text-size": ["interpolate", ["linear"], ["zoom"], 15, 10, 18, 13],
            "text-max-width": 11,
            "text-anchor": "bottom",
            "text-offset": [0, -0.6],
            "text-padding": 4,
          },
          paint: {
            "text-color": "#0f172a",
            "text-halo-color": "rgba(255,255,255,0.95)",
            "text-halo-width": 2,
          },
        });

        // Pointer cursor on interactive venues
        for (const layerId of [LAYER_NAMED, LAYER_LABELS]) {
          map.on("mouseenter", layerId, () => {
            map.getCanvas().style.cursor = "pointer";
          });
          map.on("mouseleave", layerId, () => {
            map.getCanvas().style.cursor = "";
          });
        }

        // Click to select venue (or clear selection on empty ground)
        map.on("click", (e) => {
          const hits = map.queryRenderedFeatures(e.point, {
            layers: [LAYER_NAMED, LAYER_LABELS],
          });
          const hit = hits[0] as { properties?: { slug?: string } } | undefined;
          const slug = hit?.properties?.slug;
          selectRef.current(slug ?? "");
        });

        // DEV coordinate picker on double-click
        if (import.meta.env.DEV) {
          map.doubleClickZoom.disable();
          map.on("dblclick", (e) => {
            devCoordsRef.current?.([e.lngLat.lng, e.lngLat.lat]);
          });
        }

        loadedRef.current = true;
        applyStatuses();
      } catch (err) {
        console.warn("[3d-mapbox] failed to load campus polygons:", err);
        if (!disposed) setError("Could not load campus building data.");
      }
    });

    return () => {
      disposed = true;
      loadedRef.current = false;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Sync live availability colors whenever statusBySlug changes
  useEffect(() => {
    applyStatuses();
  }, [statusBySlug]);

  // Smooth camera flight on venue selection / deselect
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current || focusSlug === null) return;
    if (focusSlug === "") {
      map.flyTo({
        center: INITIAL_CAMERA.center,
        zoom: INITIAL_CAMERA.zoom,
        pitch: INITIAL_CAMERA.pitch,
        bearing: INITIAL_CAMERA.bearing,
        duration: 1100,
      });
      return;
    }
    const center = centersRef.current.get(focusSlug);
    if (!center) return;
    map.flyTo({
      center,
      zoom: 18,
      pitch: 64,
      bearing: map.getBearing() + 18,
      duration: 1000,
    });
  }, [focusSlug]);

  if (error) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-neutral-100 p-8 text-center">
        <p className="max-w-sm text-sm text-neutral-600">{error}</p>
      </div>
    );
  }

  return <div ref={containerRef} className="h-full w-full" />;
}
