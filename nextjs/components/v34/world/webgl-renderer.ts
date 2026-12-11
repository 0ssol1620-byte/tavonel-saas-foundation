import { applyFocus, buildMesh, cameraMatrix, COMPANIES, EDGE_FLOATS, EDGE_FOCUS, NODE_FLOATS, stageUnit } from "@/lib/v34/world-geometry";
import type { Camera, WorldLayout, WorldMesh } from "@/lib/v34/world-geometry";
import { WORLD_BUDGET } from "@/lib/v34/world-budget";
import type { RendererOptions, Stage, WorldRenderer } from "./renderer-types";

/*
  Dependency-free WebGL renderer for the world projection (ADR A6). Two programs, five draw calls:
  layer planes (LINES), relationships (indexed TRIANGLES), records + source particles + backdrop (POINTS), and the
  focus ring (one more point from the same buffer). Shaders and blend state are the target's World29, so the first
  frame matches the Canvas2D and static SVG frames.

  Records are point sprites drawn additively, so a bright core sits in a faint halo and the order does not matter.
  The sprite is 3.2 times the record's CSS-px core radius, with a squared smoothstep falloff; it grows and shrinks with
  view depth and dims with distance, the same numbers as depthScale and depthLight in world-geometry.ts. A Claim or a
  Change breathes (size and alpha, ~4 s, a phase of its own) from `time`, so the CPU re-uploads nothing for it.

  A relationship is a screen-space quad about 1.5 CSS px wide: a 1 px LINES edge is one device pixel and vanishes at
  DPR 3. A flowing edge carries a travelling bright head computed from `time` in the vertex shader (highp; a mediump
  fragment shader would lose the fraction after a few minutes) and `smoothstep`-shaped in the fragment shader.

  The hero's `Stage` draws the same buffers once per world: `walpha` (opacity) and `wscale` are the two
  per-world uniforms, and each world's matrix is the camera's times the scene scale and that world's own place. A copy
  is only ever a smaller, fainter, cheaper draw of the real mesh (no copy has records of its own), so it never adds
  vertex data; four faint links come from one 8-vertex buffer uploaded once.

  Focus changes upload only the two one-float focus arrays. The shader eases between the previous and the current
  focus with `ease`, so the dim is 900 ms of shader time and not a mesh rebuild per frame.
*/

type GL = WebGLRenderingContext | WebGL2RenderingContext;

const LIT = `float lv(float bit,float a){return a<.5?1.:(bit>.5?1.:dim);}`;
/* `ring` is read by both stages, and a uniform shared across stages must have the same precision in both: the vertex stage is highp by default and the fragment stage is mediump, which ANGLE refuses to link (the whole renderer then fell to Canvas2D). */
const NODE_VS = `attribute vec3 pos;attribute vec4 color;attribute float size,ph,foc;uniform mat4 mvp;uniform vec2 act;uniform float dpr,unit,time,ease,dim,wscale,walpha;uniform mediump float ring;varying vec4 col;varying float side,lit;${LIT}void main(){gl_Position=mvp*vec4(pos,1.);float w=max(gl_Position.w,2.);float b=ph<0.?0.:sin(time*1.5708+ph*6.2832);float r=size*unit*clamp(10.5/w,.8,1.25)*(1.+.12*b);float f=floor(foc/2.);float l=mix(lv(f,act.y),lv(foc-2.*f,act.x),ease);side=(ring>0.?4.8:3.2)*r*wscale;lit=clamp(1.-(w-9.)*.1,.5,1.);col=vec4(color.rgb,color.a*l*(1.+.2*b)*walpha);gl_PointSize=clamp(side*dpr,1.,64.);}`;
const NODE_FS = `precision mediump float;varying vec4 col;varying float side,lit;uniform float points,ring;void main(){if(points<.5){gl_FragColor=col;return;}vec2 p=(gl_PointCoord-.5)*side;if(ring>0.){gl_FragColor=vec4(.96,.97,.92,ring*(1.-smoothstep(.45,.75,abs(length(p)-side*.3958))));return;}float d=length(p)/(side*.5);float a=1.-smoothstep(0.,1.,d);a*=a;gl_FragColor=vec4(mix(col.rgb,vec3(.97),(1.-smoothstep(0.,.22,d))*.35)*lit,col.a*a);}`;
const EDGE_VS = `attribute vec3 pos,other;attribute vec4 color,e;attribute float foc;uniform mat4 mvp;uniform vec2 vp,act;uniform float dpr,time,ease,dim,walpha;varying vec4 col,q;${LIT}void main(){vec4 a=mvp*vec4(pos,1.),b=mvp*vec4(other,1.);vec2 d=(b.xy/b.w-a.xy/a.w)*vp*(1.-2.*e.y);vec2 n=vec2(-d.y,d.x)/max(length(d),1e-4);gl_Position=vec4((a.xy/a.w+n*e.x*dpr*2./vp)*a.w,a.z,a.w);float f=floor(foc/2.);float c=foc-2.*f;float hot=mix(act.y*f,act.x*c,ease);float l=mix(lv(f,act.y),lv(c,act.x),ease);col=vec4(mix(color.rgb,vec3(${EDGE_FOCUS[0]},${EDGE_FOCUS[1]},${EDGE_FOCUS[2]}),hot),mix(color.a*l,${EDGE_FOCUS[3]},hot)*walpha);q=vec4(e.x,e.y,fract(time*e.w+e.z),e.w);}`;
const EDGE_FS = `precision mediump float;varying vec4 col,q;void main(){float k=1.-smoothstep(.45,1.,abs(q.x));vec3 c=col.rgb;float a=col.a*k;if(q.w>0.){float f=1.-smoothstep(0.,.22,fract(q.z-q.y));f*=f;c+=vec3(.5,.55,.5)*f;a+=.55*f*k;}gl_FragColor=vec4(c,a);}`;

/* WORLD_GROUND (#07100e) as floats, so the GL clear colour matches the Canvas2D and SVG grounds exactly. */
const GROUND_RGB = [7 / 255, 16 / 255, 14 / 255] as const;

/** `o` = `m` with its first three columns scaled by `k` (m x diag(k,k,k,1)). */
const scaled = (o: Float32Array, m: Float32Array, k: number) => {
  for (let c = 0; c < 16; c++) o[c] = c < 12 ? m[c]! * k : m[c]!;
  return o;
};
/** What every caller without a stage draws: the one real world, whole, at the camera's own matrix (all of the maths below is then the identity). */
const SOLO: Stage = { scale: 1, build: 1, spread: 1, worlds: [{ x: 0, y: 0, z: 0, s: 1, a: 1, lod: 0 }], links: false };

type Spec = readonly [name: string, size: number, offset: number];
const NODE_SPECS: readonly Spec[] = [["pos", 3, 0], ["color", 4, 12], ["size", 1, 28], ["ph", 1, 32]];
const EDGE_SPECS: readonly Spec[] = [["pos", 3, 0], ["other", 3, 12], ["color", 4, 24], ["e", 4, 40]];

/** Throws when WebGL is unavailable or the program cannot be built; the island then tries Canvas2D on a new canvas. */
export function createWebglRenderer(canvas: HTMLCanvasElement, options: RendererOptions = {}): WorldRenderer {
  const gl = (canvas.getContext("webgl2", { antialias: true, alpha: false, depth: true, preserveDrawingBuffer: false }) ??
    canvas.getContext("webgl", { antialias: true, alpha: false, depth: true, preserveDrawingBuffer: false })) as GL | null;
  if (!gl) throw new Error("WebGL unavailable");

  const compile = (type: number, source: string): WebGLShader => {
    const shader = gl.createShader(type);
    if (!shader) throw new Error("WebGL: could not create a shader");
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`WebGL: shader failed to compile: ${gl.getShaderInfoLog(shader) ?? "no log"}`);
    return shader;
  };
  const link = (vs: string, fs: string, specs: readonly Spec[]) => {
    const program = gl.createProgram();
    if (!program) throw new Error("WebGL: could not create a program");
    for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
      const shader = compile(type, source);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`WebGL: program failed to link: ${gl.getProgramInfoLog(program) ?? "no log"}`);
    const at = (name: string) => gl.getAttribLocation(program, name);
    const locations: Record<string, WebGLUniformLocation | null> = {};
    return {
      program,
      attributes: specs.map(([name, size, offset]) => ({ location: at(name), size, offset })),
      foc: at("foc"),
      // Looked up once: a staged frame sets a dozen uniforms per world.
      uniform: (name: string) => (locations[name] ??= gl.getUniformLocation(program, name)),
    };
  };
  const nodeProgram = link(NODE_VS, NODE_FS, NODE_SPECS);
  const edgeProgram = link(EDGE_VS, EDGE_FS, EDGE_SPECS);

  const [planeBuffer, nodeBuffer, nodeFocusBuffer, edgeBuffer, edgeFocusBuffer, indexBuffer, linkBuffer] = [0, 1, 2, 3, 4, 5, 6].map(() => gl.createBuffer());
  const upload = (target: number, buffer: WebGLBuffer | null, data: Float32Array | Uint16Array) => {
    gl.bindBuffer(target, buffer);
    gl.bufferData(target, data, gl.STATIC_DRAW);
  };
  // The four metaphor links, centre to company, in the node layout (#6E8FA3): one upload, only ever drawn faint.
  upload(gl.ARRAY_BUFFER, linkBuffer, new Float32Array(COMPANIES.flatMap(([x, y]) => [[0, 0], [x, y]].flatMap(([a, b]) => [a, b, 0, 0.43, 0.56, 0.64, 1, 1, -1]))));
  const scene = new Float32Array(16);
  const mvps = Array.from({ length: 20 }, () => new Float32Array(16));
  /** The worlds this frame draws, in order (references into the stage, so nothing is copied). */
  const drawn: Stage["worlds"] = [];
  let mesh: WorldMesh | null = null;
  let uploaded: WorldLayout | null = null;
  let ring = -1;
  let active: [number, number] = [0, 0];
  let disposed = false;
  let dprCap = 2;

  const lost = (event: Event) => {
    event.preventDefault();
    options.onContextLost?.();
  };
  canvas.addEventListener("webglcontextlost", lost);

  /** Points an attribute set at a buffer; the focus attribute comes from its own buffer, or is a constant "lit under both". */
  const bind = (p: ReturnType<typeof link>, buffer: WebGLBuffer | null, stride: number, focus: WebGLBuffer | null) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    for (const a of p.attributes) {
      gl.enableVertexAttribArray(a.location);
      gl.vertexAttribPointer(a.location, a.size, gl.FLOAT, false, stride * 4, a.offset);
    }
    if (focus) {
      gl.bindBuffer(gl.ARRAY_BUFFER, focus);
      gl.enableVertexAttribArray(p.foc);
      gl.vertexAttribPointer(p.foc, 1, gl.FLOAT, false, 0, 0);
    } else {
      gl.disableVertexAttribArray(p.foc);
      gl.vertexAttrib1f(p.foc, 3);
    }
  };

  return {
    kind: "webgl",
    setScene(layout: WorldLayout, focus: string | null, previous: string | null = null) {
      mesh = buildMesh(layout);
      applyFocus(mesh, layout, focus, previous);
      if (uploaded !== layout) {
        uploaded = layout;
        upload(gl.ARRAY_BUFFER, planeBuffer, mesh.planes);
        upload(gl.ARRAY_BUFFER, nodeBuffer, mesh.nodes);
        upload(gl.ARRAY_BUFFER, edgeBuffer, mesh.edges);
        upload(gl.ELEMENT_ARRAY_BUFFER, indexBuffer, mesh.edgeIndex);
      }
      upload(gl.ARRAY_BUFFER, nodeFocusBuffer, mesh.nodeFocus);
      upload(gl.ARRAY_BUFFER, edgeFocusBuffer, mesh.edgeFocus);
      ring = focus ? layout.nodes.findIndex((n) => n.id === focus) : -1;
      active = [focus ? 1 : 0, previous ? 1 : 0];
    },
    setDprCap(cap: number) {
      dprCap = cap;
    },
    draw(camera: Camera, time = 0, ease = 1, stage = SOLO) {
      if (disposed || !mesh || gl.isContextLost()) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) return;
      const dpr = Math.min(window.devicePixelRatio || 1, dprCap);
      const w = Math.round(rect.width * dpr);
      const h = Math.round(rect.height * dpr);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, w, h);
      gl.clearColor(...GROUND_RGB, 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      const cam = cameraMatrix(camera, rect.width / rect.height);
      const { scale: k, build } = stage;
      let n = 0;
      scaled(scene, cam, k);
      // Act I condenses the layer axis (x) of the one world there is; by 1.5 s it is 1, before any copy is placed, so the placements below can use it as is.
      for (let r = 0; r < 4; r++) scene[r] *= 0.12 + 0.88 * build;
      stage.worlds.forEach((w) => {
        if (w.a < 0.004) return;
        // camera x scale x T(centre) x diag(s, s, s), a column at a time. Every copy faces the way the real world does: the model's
        // structure is uniform, and only its place, size and opacity differ.
        const m = mvps[n]!;
        for (let r = 0; r < 4; r++) {
          for (let c = 0; c < 12; c += 4) m[c + r] = scene[c + r]! * w.s;
          m[12 + r] = scene[r]! * w.x + scene[4 + r]! * w.y + scene[8 + r]! * w.z + scene[12 + r]!;
        }
        drawn[n++] = w;
      });
      // A relationship is a quad about 1.5 px wide however far the scene has shrunk, so its coverage per pixel grows as the scene falls (~1/scale). Fading with the scale keeps the real world from burning out.
      const thin = Math.min(1, k * 1.5);
      // One world's matrix, opacity and saturation. (While a stage is up the island holds the focus at none, so a copy is never dimmed by the mesh's focus bits.)
      const setWorld = (p: ReturnType<typeof link>, i: number, fade: number) => {
        gl.uniformMatrix4fv(p.uniform("mvp"), false, mvps[i]!);
        gl.uniform1f(p.uniform("walpha"), drawn[i]!.a * fade);
      };
      const common = (p: ReturnType<typeof link>) => {
        gl.useProgram(p.program);
        gl.uniform2f(p.uniform("act"), active[0], active[1]);
        gl.uniform1f(p.uniform("dpr"), dpr);
        gl.uniform1f(p.uniform("time"), time);
        gl.uniform1f(p.uniform("ease"), ease);
        gl.uniform1f(p.uniform("dim"), WORLD_BUDGET.focus.dim);
      };

      common(nodeProgram);
      gl.uniform1f(nodeProgram.uniform("unit"), stageUnit(rect.width));
      gl.uniform1f(nodeProgram.uniform("ring"), 0);
      gl.uniform1f(nodeProgram.uniform("points"), 0);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      bind(nodeProgram, planeBuffer, NODE_FLOATS, null);
      // The real world's planes (and below, its relationships) come up with `build`; a copy's planes are always as faint as the copy.
      for (let i = 0; i < n; i++) {
        if (drawn[i]!.lod > 1) continue;
        setWorld(nodeProgram, i, drawn[i]!.lod ? 1 : build);
        gl.drawArrays(gl.LINES, 0, mesh.planes.length / NODE_FLOATS);
      }
      if (stage.links) {
        // Scene transform x the model's spread (the links are built at the final company centres, so one matrix opens them with the worlds). They fade in with
        // the last company's first world (0.36 opaque once present, and 0.56 x 0.36 is 0.2), so none points at nothing; never above 0.2.
        gl.uniformMatrix4fv(nodeProgram.uniform("mvp"), false, scaled(mvps[19]!, scene, stage.spread));
        gl.uniform1f(nodeProgram.uniform("walpha"), 0.56 * stage.worlds[16]!.a);
        bind(nodeProgram, linkBuffer, NODE_FLOATS, null);
        gl.drawArrays(gl.LINES, 0, 8);
      }

      common(edgeProgram);
      gl.uniform2f(edgeProgram.uniform("vp"), w, h);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      bind(edgeProgram, edgeBuffer, EDGE_FLOATS, edgeFocusBuffer);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
      for (let i = 0; i < n; i++) {
        if (drawn[i]!.lod) continue;
        setWorld(edgeProgram, i, build * thin);
        gl.drawElements(gl.TRIANGLES, mesh.edgeIndex.length, gl.UNSIGNED_SHORT, 0);
      }

      common(nodeProgram);
      gl.uniform1f(nodeProgram.uniform("points"), 1);
      bind(nodeProgram, nodeBuffer, NODE_FLOATS, nodeFocusBuffer);
      // Last to first, so the real world (always the first) is drawn last and its focus ring needs no resetting for the copies.
      for (let i = n; i--; ) {
        setWorld(nodeProgram, i, 1);
        // Outer worlds keep about a pixel however far the scene has shrunk (the shader clamps the sprite at 1 px as well).
        gl.uniform1f(nodeProgram.uniform("wscale"), Math.max(k * drawn[i]!.s, 0.2));
        gl.drawArrays(gl.POINTS, 0, mesh.nodes.length / NODE_FLOATS);
        if (ring >= 0 && !i) {
          gl.uniform1f(nodeProgram.uniform("ring"), 0.02 + 0.98 * ease);
          gl.drawArrays(gl.POINTS, ring, 1);
        }
      }
    },
    stats() {
      return { nodes: mesh ? mesh.records : 0, edges: mesh ? mesh.edgeIndex.length / 6 : 0 };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener("webglcontextlost", lost);
      if (!gl.isContextLost()) {
        for (const b of [planeBuffer, nodeBuffer, nodeFocusBuffer, edgeBuffer, edgeFocusBuffer, indexBuffer, linkBuffer]) if (b) gl.deleteBuffer(b);
        gl.deleteProgram(nodeProgram.program);
        gl.deleteProgram(edgeProgram.program);
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      }
    },
  };
}
