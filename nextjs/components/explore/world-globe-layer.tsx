"use client";

/*
  Pure-SVG 3D orthographic globe wireframe + packet-pulse layer for Act 1 (WORLD).

  Zero runtime dependencies (no WebGL/Three.js), zero requestAnimationFrame loops, and zero
  `<canvas>` elements. The sphere, its dotted surface, the orbital ellipses and the packet-pulse
  overlay are all projected once from the layout box with a seeded generator, so a server render
  and a browser render are the same drawing. `reduced` freezes the CSS motion cleanly.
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

  const y1 = y0 * Math.cos(TILT_X) - z0 * Math.sin(TILT_X);
  const z1 = y0 * Math.sin(TILT_X) + z0 * Math.cos(TILT_X);

  return { x: cx + x0 * radius, y: cy - y1 * radius, visible: z1 >= 0 };
}

function buildPolylinePath(points: Point2D[]): string {
  let d = "";
  let drawing = false;
  for (const pt of points) {
    if (!pt.visible) { drawing = false; continue; }
    d += `${drawing ? "L" : "M"}${pt.x.toFixed(1)} ${pt.y.toFixed(1)} `;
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
    for (let lon = -180; lon <= 180; lon += 6) pts.push(projectOrthographic(lat, lon, cx, cy, radius));
    const path = buildPolylinePath(pts);
    if (path) latitudes.push(path);
  }
  const meridians: string[] = [];
  for (let lon = -75; lon <= 75; lon += 30) {
    const pts: Point2D[] = [];
    for (let lat = -84; lat <= 84; lat += 6) pts.push(projectOrthographic(lat, lon, cx, cy, radius));
    const path = buildPolylinePath(pts);
    if (path) meridians.push(path);
  }
  return { cx, cy, radius, latitudes, meridians };
}

type Star = { x: number; y: number; r: number; o: number };
type SurfaceDot = { x: number; y: number; r: number; c: string; o: number };

function drawScene(width: number, height: number) {
  /*
    Centre the sphere on the layout midpoint. `layoutVisualWorld` puts the DOCUMENT column at 20%
    and the ENTITY column at 80% (a single column sits at 50%), so a globe on the box centre leaves
    an equal gap to both columns. At 0.455 the sphere overlapped the left DOCUMENT cards and left
    a visibly wider gap on the right.
  */
  const cx = width * 0.5;
  const cy = height * 0.5;
  const r = Math.min(width * 0.176, height * 0.276);
  let seed = 719;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pt = (a: number, b: number) => `${a.toFixed(1)} ${b.toFixed(1)}`;

  const stars: Star[] = [];
  for (let i = 0; i < 240; i += 1) {
    stars.push({ x: rand() * width, y: rand() * height, r: rand() > 0.8 ? 1 : 0.55, o: 0.08 + rand() * 0.4 });
  }

  /* Surface grid: latitude and longitude arcs projected on the visible hemisphere. */
  const driftLines: string[] = [];
  const project = (lat: number, lon: number): [number, number, number] => {
    const a = Math.cos(lat) * Math.sin(lon);
    const b = Math.sin(lat);
    const z = Math.cos(lat) * Math.cos(lon);
    return [r * (a * 0.92 + b * 0.392), r * (b * 0.92 - a * 0.392), z];
  };
  for (let j = 0; j < 26; j += 1) {
    let path = "";
    for (let k = 0; k <= 56; k += 1) {
      const a = (k / 56 - 0.5) * Math.PI;
      const [u, v] = j < 14 ? project(a, j * 0.22 - 1.5) : project((j - 20) * 0.225, a);
      path += `${k ? "L" : "M"}${pt(u, v)}`;
    }
    driftLines.push(path);
  }

  const dots: SurfaceDot[] = [];
  for (let i = 0; i < 760; i += 1) {
    const [u, v, z] = project(Math.asin(rand() * 2 - 1), rand() * Math.PI * 2);
    dots.push({ x: u, y: v, r: i % 43 ? 0.42 + rand() * 0.74 : 1.9, c: u + v * 0.45 > 0 ? "#86ffcd" : "#40efaf", o: 0.47 + 0.4 * z });
  }

  const arcs: string[] = [];
  const arcDots: { x: number; y: number }[] = [];
  for (let i = 0; i < 30; i += 1) {
    const a = rand() * 6.28;
    const b = a + rand() * 2.5 + 1;
    const p = pt(r * Math.cos(a), r * Math.sin(a));
    const q = pt(r * Math.cos(b), r * Math.sin(b));
    arcs.push(`M${p}Q${pt((rand() - 0.5) * r * 2, (rand() - 0.5) * r * 2)} ${q}`);
    arcDots.push({ x: r * Math.cos(a), y: r * Math.sin(a) });
  }

  const orbits: { rx: number; ry: number; rotate: number; dashed: boolean; opacity: number; x: number; y: number }[] = [];
  for (let j = 0; j < 7; j += 1) {
    const a = j * 2.43;
    orbits.push({
      rx: r * (1.16 + j * 0.055),
      ry: r * (0.74 + j * 0.082),
      rotate: j * 23 - 50,
      dashed: j % 2 === 1,
      opacity: j === 4 ? 0.38 : 0.16,
      x: Math.cos(a) * r * 1.26,
      y: Math.sin(a) * r * 1.26,
    });
  }

  return { cx, cy, r, stars, driftLines, dots, arcs, arcDots, orbits };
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
  const scene = useMemo(() => drawScene(layout.width, layout.height), [layout.width, layout.height]);
  const activeEdges = useMemo(() => {
    if (!selectedId) return [];
    return layout.edges.filter((edge) => edge.from === selectedId || edge.to === selectedId);
  }, [layout.edges, selectedId]);

  const { cx, cy, r } = scene;

  return (
    <svg
      className={styles.globeSvg}
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
      data-world-globe="1"
      data-reduced={reduced ? "1" : "0"}
    >
      <defs>
        <radialGradient id="tavonel-globe-mist">
          <stop stopColor="#55ffcd" stopOpacity="0.22" />
          <stop offset="0.6" stopColor="#2bd9ca" stopOpacity="0.07" />
          <stop offset="1" stopColor="#208d93" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="tavonel-globe-core" cx="0.38" cy="0.28" r="0.74">
          <stop stopColor="#135561" />
          <stop offset="0.68" stopColor="#14201c" />
          <stop offset="0.91" stopColor="#0b353d" />
          <stop offset="1" stopColor="#56dfbb" stopOpacity="0.58" />
        </radialGradient>
        <radialGradient id="tavonel-globe-glow" cx="50%" cy="46%" r="54%">
          <stop offset="0%" stopColor="var(--verified)" stopOpacity="0.10" />
          <stop offset="68%" stopColor="var(--v34-d-info)" stopOpacity="0.04" />
          <stop offset="100%" stopColor="var(--ground)" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="tavonel-globe-flow">
          <stop stopColor="#11d58d" />
          <stop offset="1" stopColor="#6fffd2" />
        </linearGradient>
        <filter id="tavonel-globe-blur" x="-200%" y="-200%" width="500%" height="500%">
          <feGaussianBlur stdDeviation="3" />
        </filter>
      </defs>

      {/* Atmosphere and star field */}
      <circle cx={cx} cy={cy} r={r * 2.13} fill="url(#tavonel-globe-mist)" />
      <g className={styles.globeStars}>
        {scene.stars.map((star, idx) => (
          <circle key={`star-${idx}`} cx={star.x} cy={star.y} r={star.r} fill="#bdefff" opacity={star.o} />
        ))}
      </g>

      {/* Orbital rims, graticule and the flowing sphere core */}
      <g transform={`translate(${cx} ${cy})`}>
        {scene.orbits.map((orbit, idx) => (
          <ellipse
            key={`orbit-${idx}`}
            rx={orbit.rx}
            ry={orbit.ry}
            transform={`rotate(${orbit.rotate})`}
            stroke="url(#tavonel-globe-flow)"
            opacity={orbit.opacity}
            fill="none"
            strokeDasharray={orbit.dashed ? "2 6" : undefined}
          />
        ))}
        {scene.orbits.map((orbit, idx) => (
          <circle key={`orbit-dot-${idx}`} cx={orbit.x} cy={orbit.y} r={2} fill="#bdfff3" opacity="0.72" />
        ))}
        <circle r={r} fill="url(#tavonel-globe-core)" opacity="0.98" />
        <g className={styles.globeDrift}>
          {scene.driftLines.map((d, idx) => (
            <path key={`drift-${idx}`} d={d} stroke="#80fff0" strokeWidth="0.72" opacity="0.23" fill="none" />
          ))}
          {scene.dots.map((dot, idx) => (
            <circle key={`dot-${idx}`} cx={dot.x} cy={dot.y} r={dot.r} fill={dot.c} opacity={dot.o} />
          ))}
          {scene.arcs.map((d, idx) => (
            <path key={`arc-${idx}`} d={d} stroke="#9bffec" opacity="0.18" fill="none" />
          ))}
          {scene.arcDots.map((dot, idx) => (
            <circle key={`arc-dot-${idx}`} cx={dot.x} cy={dot.y} r={1.65} fill="#dafffc" opacity="0.84" />
          ))}
        </g>
        <ellipse rx={r * 1.31} ry={r * 0.46} transform="rotate(-24)" fill="none" stroke="url(#tavonel-globe-flow)" opacity="0.69" />
        <circle r={r} fill="none" stroke="#aaefef" strokeOpacity="0.49" />
      </g>

      {/* Subtle spherical atmosphere rim for the CSS token fallback */}
      <circle cx={cx} cy={cy} r={r} fill="url(#tavonel-globe-glow)" className={styles.globeRim} />

      {/* Orbital node anchors tying the DOM graph buttons to the sphere */}
      <g className={styles.globeAnchors}>
        {layout.placements.map((placement) => {
          const isSelected = selectedId === placement.id;
          return (
            <circle
              key={placement.id}
              cx={placement.x}
              cy={placement.y}
              r={isSelected ? 12 : 5}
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
            <g key={`pkt-${edge.id}`}>
              <path d={edge.d} className={styles.packetGlow} aria-hidden="true" vectorEffect="non-scaling-stroke" />
              <path
                d={edge.d}
                className={styles.packetPulse}
                data-packet-edge={edge.id}
                vectorEffect="non-scaling-stroke"
              />
            </g>
          ))}
        </g>
      ) : null}
    </svg>
  );
}
