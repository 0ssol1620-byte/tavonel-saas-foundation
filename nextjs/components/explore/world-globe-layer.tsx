"use client";

/*
  Pure-SVG 3D orthographic globe wireframe + packet-pulse layer for Act 1 (WORLD).

  Zero runtime dependencies (no WebGL/Three.js), zero requestAnimationFrame loops, and zero
  `<canvas>` elements. Latitude/longitude graticules are projected once from the fixed 16:10
  layout box; active relation edges receive a CSS-driven stroke-dashoffset packet pulse that
  freezes cleanly when `reduced` is true or `prefers-reduced-motion: reduce` is active.
*/

import { useMemo } from "react";
import styles from "./explore-stage.module.css";
import type { VisualLayout } from "@/lib/visual-world-model";

const DEG = Math.PI / 180;
const TILT_X = 22 * DEG;
const YAW_Y = -18 * DEG;

type Point2D = { x: number; y: number; visible: boolean };

function projectOrthographic(
  latDeg: number,
  lonDeg: number,
  cx: number,
  cy: number,
  radius: number,
): Point2D {
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG + YAW_Y;

  const x0 = Math.cos(lat) * Math.sin(lon);
  const y0 = Math.sin(lat);
  const z0 = Math.cos(lat) * Math.cos(lon);

  // Tilt around X axis so the northern hemisphere leans slightly toward the viewer.
  const y1 = y0 * Math.cos(TILT_X) - z0 * Math.sin(TILT_X);
  const z1 = y0 * Math.sin(TILT_X) + z0 * Math.cos(TILT_X);

  return {
    x: cx + x0 * radius,
    y: cy - y1 * radius,
    visible: z1 >= 0,
  };
}

function buildPolylinePath(points: Point2D[]): string {
  let d = "";
  let drawing = false;
  for (const pt of points) {
    if (!pt.visible) {
      drawing = false;
      continue;
    }
    const cmd = drawing ? "L" : "M";
    d += `${cmd}${pt.x.toFixed(1)} ${pt.y.toFixed(1)} `;
    drawing = true;
  }
  return d.trim();
}

export function buildGlobeGraticule(width: number, height: number): {
  cx: number;
  cy: number;
  radius: number;
  latitudes: string[];
  meridians: string[];
} {
  const cx = width * 0.5;
  const cy = height * 0.52;
  const radius = Math.min(width, height) * 0.44;

  const latitudes: string[] = [];
  for (const lat of [-60, -30, 0, 30, 60]) {
    const pts: Point2D[] = [];
    for (let lon = -180; lon <= 180; lon += 6) {
      pts.push(projectOrthographic(lat, lon, cx, cy, radius));
    }
    const path = buildPolylinePath(pts);
    if (path) latitudes.push(path);
  }

  const meridians: string[] = [];
  for (let lon = -75; lon <= 75; lon += 30) {
    const pts: Point2D[] = [];
    for (let lat = -84; lat <= 84; lat += 6) {
      pts.push(projectOrthographic(lat, lon, cx, cy, radius));
    }
    const path = buildPolylinePath(pts);
    if (path) meridians.push(path);
  }

  return { cx, cy, radius, latitudes, meridians };
}

export default function WorldGlobeLayer({
  layout,
  selectedId,
  reduced,
}: {
  layout: VisualLayout;
  selectedId: string | null;
  reduced: boolean;
}) {
  const graticule = useMemo(
    () => buildGlobeGraticule(layout.width, layout.height),
    [layout.width, layout.height],
  );

  const activeEdges = useMemo(() => {
    if (!selectedId) return [];
    return layout.edges.filter((edge) => edge.from === selectedId || edge.to === selectedId);
  }, [layout.edges, selectedId]);

  return (
    <svg
      className={styles.globeSvg}
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
      data-world-globe="1"
      data-reduced={reduced ? "1" : "0"}
    >
      <defs>
        <radialGradient id="tavonel-globe-glow" cx="50%" cy="46%" r="54%">
          <stop offset="0%" stopColor="var(--verified)" stopOpacity="0.10" />
          <stop offset="68%" stopColor="var(--v34-d-link)" stopOpacity="0.04" />
          <stop offset="100%" stopColor="var(--ground)" stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* Subtle spherical atmosphere + outer horizon rim */}
      <circle
        cx={graticule.cx}
        cy={graticule.cy}
        r={graticule.radius}
        fill="url(#tavonel-globe-glow)"
        className={styles.globeRim}
      />

      {/* Orthographic latitude & longitude graticule arcs */}
      <g className={styles.globeGraticule}>
        {graticule.latitudes.map((d, idx) => (
          <path key={`lat-${idx}`} d={d} vectorEffect="non-scaling-stroke" />
        ))}
        {graticule.meridians.map((d, idx) => (
          <path key={`lon-${idx}`} d={d} vectorEffect="non-scaling-stroke" />
        ))}
      </g>

      {/* Orbital node anchors tying the DOM graph buttons to the sphere */}
      <g className={styles.globeAnchors}>
        {layout.placements.map((placement) => {
          const isSelected = selectedId === placement.id;
          return (
            <circle
              key={placement.id}
              cx={placement.x}
              cy={placement.y}
              r={isSelected ? 11 : 5}
              className={styles.globeAnchor}
              data-selected={isSelected ? "1" : "0"}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
      </g>

      {/* Packet-pulse overlay along active relation paths (CSS stroke-dashoffset, frozen on reduced-motion) */}
      {activeEdges.length > 0 ? (
        <g className={styles.packetLayer} data-packet-layer="1">
          {activeEdges.map((edge) => (
            <path
              key={`pkt-${edge.id}`}
              d={edge.d}
              className={styles.packetPulse}
              data-packet-edge={edge.id}
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </g>
      ) : null}
    </svg>
  );
}
