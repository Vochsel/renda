/** Polygon mesh as Blender stores it, and the modifiers cheap enough to evaluate in the browser. Pure data. */
export type PolyMesh = {
  /** xyz per vertex */
  positions: Float32Array;
  /** First corner of each face, plus the total at the end. */
  faceOffsets: Int32Array;
  cornerVerts: Int32Array;
  /** uv per corner, v up */
  uvs: Float32Array | null;
  /** linear rgba per corner */
  colors: Float32Array | null;
  faceMaterial: Int32Array;
  faceSmooth: Uint8Array;
  /** Edges marked sharp, as edgeKey(a, b). */
  sharpEdges: Set<number> | null;
};

const edgeKey = (a: number, b: number) => (a < b ? a * 2 ** 26 + b : b * 2 ** 26 + a);
export const faceCount = (m: PolyMesh) => m.faceOffsets.length - 1;
export { edgeKey };

/** Most faces a modifier may produce here; beyond it the viewer keeps the unmodified mesh and says so. */
export const MAX_FACES = 1_500_000;

export type ArrayOptions = { count: number; offset: [number, number, number] };

export function relativeOffset(m: PolyMesh, scale: number[]): [number, number, number] {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < m.positions.length; i++) {
    const a = i % 3, v = m.positions[i];
    if (v < lo[a]) lo[a] = v;
    if (v > hi[a]) hi[a] = v;
  }
  return [0, 1, 2].map((a) => (m.positions.length ? (hi[a] - lo[a]) * scale[a] : 0)) as [number, number, number];
}

/** `copies` meshes back to back; `place` writes copy k's position for a source vertex. */
function repeat(m: PolyMesh, copies: number, place: (k: number, p: Float32Array, at: number) => void): PolyMesh {
  const nv = m.positions.length / 3, nc = m.cornerVerts.length, nf = faceCount(m);
  const out: PolyMesh = {
    positions: new Float32Array(nv * 3 * copies),
    faceOffsets: new Int32Array(nf * copies + 1),
    cornerVerts: new Int32Array(nc * copies),
    uvs: m.uvs && new Float32Array(nc * 2 * copies),
    colors: m.colors && new Float32Array(nc * 4 * copies),
    faceMaterial: new Int32Array(nf * copies),
    faceSmooth: new Uint8Array(nf * copies),
    sharpEdges: m.sharpEdges && new Set(),
  };
  for (let k = 0; k < copies; k++) {
    out.positions.set(m.positions, nv * 3 * k);
    for (let v = 0; v < nv; v++) place(k, out.positions, (nv * k + v) * 3);
    for (let f = 0; f < nf; f++) out.faceOffsets[nf * k + f] = m.faceOffsets[f] + nc * k;
    for (let c = 0; c < nc; c++) out.cornerVerts[nc * k + c] = m.cornerVerts[c] + nv * k;
    out.uvs?.set(m.uvs!, nc * 2 * k);
    out.colors?.set(m.colors!, nc * 4 * k);
    out.faceMaterial.set(m.faceMaterial, nf * k);
    out.faceSmooth.set(m.faceSmooth, nf * k);
    for (const e of m.sharpEdges ?? []) out.sharpEdges!.add(e + nv * k * (2 ** 26 + 1));
  }
  out.faceOffsets[nf * copies] = nc * copies;
  return out;
}

export function arrayModifier(m: PolyMesh, o: ArrayOptions): PolyMesh {
  return repeat(m, Math.max(1, o.count), (k, p, at) => {
    for (let a = 0; a < 3; a++) p[at + a] += o.offset[a] * k;
  });
}

/** Mirror across one axis plane, welding vertices on the plane like Blender's Merge option. */
export function mirrorModifier(m: PolyMesh, axis: 0 | 1 | 2, merge: number | null, flip: { u: boolean; v: boolean }): PolyMesh {
  const nv = m.positions.length / 3, nc = m.cornerVerts.length, nf = faceCount(m);
  const out = repeat(m, 2, (k, p, at) => { if (k) p[at + axis] = -p[at + axis]; });
  const weld = (v: number) => (merge !== null && Math.abs(m.positions[v * 3 + axis]) * 2 <= merge ? v : v + nv);
  if (merge !== null) for (let v = 0; v < nv; v++) if (weld(v) === v) out.positions[v * 3 + axis] = 0;
  // The copy's faces wind the other way, or they'd be inside out.
  for (let f = 0; f < nf; f++) {
    const from = m.faceOffsets[f], to = m.faceOffsets[f + 1];
    for (let c = from; c < to; c++) {
      const src = c === from ? from : to - (c - from), dst = nc + c;
      out.cornerVerts[dst] = weld(m.cornerVerts[src]);
      if (out.uvs) {
        const u = m.uvs![src * 2], v = m.uvs![src * 2 + 1];
        out.uvs[dst * 2] = flip.u ? 1 - u : u;
        out.uvs[dst * 2 + 1] = flip.v ? 1 - v : v;
      }
      if (out.colors) out.colors.set(m.colors!.subarray(src * 4, src * 4 + 4), dst * 4);
    }
  }
  if (m.sharpEdges) {
    for (const e of m.sharpEdges) out.sharpEdges!.add(edgeKey(weld(Math.floor(e / 2 ** 26)), weld(e % 2 ** 26)));
  }
  return out;
}

type Edge = { a: number; b: number; faces: number[] };

function edgesOf(m: PolyMesh) {
  const map = new Map<number, number>();
  const edges: Edge[] = [];
  const cornerEdge = new Int32Array(m.cornerVerts.length); // edge from this corner to the next one in its face
  for (let f = 0; f < faceCount(m); f++) {
    const from = m.faceOffsets[f], to = m.faceOffsets[f + 1];
    for (let c = from; c < to; c++) {
      const a = m.cornerVerts[c], b = m.cornerVerts[c + 1 < to ? c + 1 : from];
      const key = edgeKey(a, b);
      let i = map.get(key);
      if (i === undefined) {
        i = edges.push({ a, b, faces: [] }) - 1;
        map.set(key, i);
      }
      edges[i].faces.push(f);
      cornerEdge[c] = i;
    }
  }
  return { edges, cornerEdge };
}

/** Subdivision surface: `levels` Catmull-Clark (or simple) steps, then vertices moved to the limit surface. */
export function subdivide(mesh: PolyMesh, levels: number, simple: boolean): PolyMesh {
  let m = mesh;
  for (let i = 0; i < levels; i++) m = subdivideOnce(m, simple);
  return simple || levels === 0 ? m : toLimit(m);
}

function subdivideOnce(m: PolyMesh, simple: boolean): PolyMesh {
  const nv = m.positions.length / 3, nf = faceCount(m), nc = m.cornerVerts.length;
  const { edges, cornerEdge } = edgesOf(m);
  const ne = edges.length, P = m.positions;
  const out = new Float32Array((nv + ne + nf) * 3);
  const faceAt = (nv + ne) * 3, edgeAt = nv * 3;
  for (let f = 0; f < nf; f++) {
    const from = m.faceOffsets[f], to = m.faceOffsets[f + 1];
    for (let c = from; c < to; c++) for (let a = 0; a < 3; a++) out[faceAt + f * 3 + a] += P[m.cornerVerts[c] * 3 + a] / (to - from);
  }
  // Per vertex: sums of face points and edge midpoints, and the two boundary neighbours if there are any.
  const sumF = new Float32Array(nv * 3), sumE = new Float32Array(nv * 3), sumB = new Float32Array(nv * 3);
  const nF = new Uint16Array(nv), nE = new Uint16Array(nv), nB = new Uint16Array(nv);
  for (let i = 0; i < ne; i++) {
    const { a: va, b: vb, faces } = edges[i];
    const interior = faces.length === 2 && !simple;
    for (let a = 0; a < 3; a++) {
      const pa = P[va * 3 + a], pb = P[vb * 3 + a], mid = (pa + pb) / 2;
      out[edgeAt + i * 3 + a] = interior ? (pa + pb + out[faceAt + faces[0] * 3 + a] + out[faceAt + faces[1] * 3 + a]) / 4 : mid;
      sumE[va * 3 + a] += mid;
      sumE[vb * 3 + a] += mid;
      if (faces.length !== 2) {
        sumB[va * 3 + a] += pb;
        sumB[vb * 3 + a] += pa;
      }
    }
    nE[va]++; nE[vb]++;
    if (faces.length !== 2) { nB[va]++; nB[vb]++; }
  }
  for (let f = 0; f < nf; f++) for (let c = m.faceOffsets[f]; c < m.faceOffsets[f + 1]; c++) {
    const v = m.cornerVerts[c];
    nF[v]++;
    for (let a = 0; a < 3; a++) sumF[v * 3 + a] += out[faceAt + f * 3 + a];
  }
  for (let v = 0; v < nv; v++) for (let a = 0; a < 3; a++) {
    const p = P[v * 3 + a], i = v * 3 + a;
    if (simple || !nE[v]) out[i] = p;
    // Blender's default "Keep Corners": a boundary vertex with a single face stays put.
    else if (nB[v]) out[i] = nB[v] === 2 && nF[v] > 1 ? p * 0.75 + sumB[i] * 0.125 : p;
    else out[i] = (sumF[i] / nF[v] + (2 * sumE[i]) / nE[v] + (nE[v] - 3) * p) / nE[v];
  }

  const faceOffsets = new Int32Array(nc + 1), cornerVerts = new Int32Array(nc * 4);
  const faceMaterial = new Int32Array(nc), faceSmooth = new Uint8Array(nc);
  const interp = (src: Float32Array | null, n: number) => {
    if (!src) return null;
    const dst = new Float32Array(nc * 4 * n);
    for (let f = 0; f < nf; f++) {
      const from = m.faceOffsets[f], to = m.faceOffsets[f + 1];
      for (let k = 0; k < n; k++) {
        let mid = 0;
        for (let c = from; c < to; c++) mid += src[c * n + k] / (to - from);
        for (let c = from; c < to; c++) {
          const next = c + 1 < to ? c + 1 : from, prev = c > from ? c - 1 : to - 1, at = c * 4 * n + k;
          dst[at] = src[c * n + k];
          dst[at + n] = (src[c * n + k] + src[next * n + k]) / 2;
          dst[at + 2 * n] = mid;
          dst[at + 3 * n] = (src[c * n + k] + src[prev * n + k]) / 2;
        }
      }
    }
    return dst;
  };
  for (let f = 0; f < nf; f++) {
    const from = m.faceOffsets[f], to = m.faceOffsets[f + 1];
    for (let c = from; c < to; c++) {
      faceOffsets[c] = c * 4;
      cornerVerts[c * 4] = m.cornerVerts[c];
      cornerVerts[c * 4 + 1] = nv + cornerEdge[c];
      cornerVerts[c * 4 + 2] = nv + ne + f;
      cornerVerts[c * 4 + 3] = nv + cornerEdge[c > from ? c - 1 : to - 1];
      faceMaterial[c] = m.faceMaterial[f];
      faceSmooth[c] = m.faceSmooth[f];
    }
  }
  faceOffsets[nc] = nc * 4;
  let sharpEdges: Set<number> | null = null;
  if (m.sharpEdges) {
    sharpEdges = new Set();
    edges.forEach((e, i) => {
      if (!m.sharpEdges!.has(edgeKey(e.a, e.b))) return;
      sharpEdges!.add(edgeKey(e.a, nv + i));
      sharpEdges!.add(edgeKey(e.b, nv + i));
    });
  }
  return { positions: out, faceOffsets, cornerVerts, uvs: interp(m.uvs, 2), colors: interp(m.colors, 4), faceMaterial, faceSmooth, sharpEdges };
}

/** Catmull-Clark limit positions of an all-quad mesh: (n²·v + 4·Σedge neighbours + Σface opposites) / (n(n+5)). */
function toLimit(m: PolyMesh): PolyMesh {
  const nv = m.positions.length / 3, P = m.positions;
  const { edges } = edgesOf(m);
  const sum = new Float32Array(nv * 3), sumB = new Float32Array(nv * 3);
  const n = new Uint16Array(nv), nB = new Uint16Array(nv), nF = new Uint16Array(nv);
  for (const { a, b, faces } of edges) {
    n[a]++; n[b]++;
    const boundary = faces.length !== 2;
    if (boundary) { nB[a]++; nB[b]++; }
    for (let k = 0; k < 3; k++) {
      sum[a * 3 + k] += 4 * P[b * 3 + k];
      sum[b * 3 + k] += 4 * P[a * 3 + k];
      if (boundary) {
        sumB[a * 3 + k] += P[b * 3 + k];
        sumB[b * 3 + k] += P[a * 3 + k];
      }
    }
  }
  for (let f = 0; f < faceCount(m); f++) for (let i = 0; i < 4; i++) {
    const v = m.cornerVerts[f * 4 + i], opposite = m.cornerVerts[f * 4 + ((i + 2) % 4)];
    nF[v]++;
    for (let k = 0; k < 3; k++) sum[v * 3 + k] += P[opposite * 3 + k];
  }
  const positions = new Float32Array(P.length);
  for (let v = 0; v < nv; v++) for (let k = 0; k < 3; k++) {
    const i = v * 3 + k;
    if (nB[v]) positions[i] = nB[v] === 2 && nF[v] > 1 ? (4 * P[i] + sumB[i]) / 6 : P[i];
    else positions[i] = n[v] ? (n[v] * n[v] * P[i] + sum[i]) / (n[v] * (n[v] + 5)) : P[i];
  }
  return { ...m, positions };
}

export type TriMesh = {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array | null;
  colors: Float32Array | null;
  /** Triangle ranges per material slot, in vertices (three.js geometry groups). */
  groups: { start: number; count: number; material: number }[];
};

/** Unindexed triangles with Blender's shading: flat faces, smooth faces, sharp edges, and an optional angle limit. */
export function triangulate(m: PolyMesh, smoothAngle: number | null): TriMesh {
  const nf = faceCount(m), P = m.positions;
  const faceN = new Float32Array(nf * 3);
  for (let f = 0; f < nf; f++) {
    const from = m.faceOffsets[f], to = m.faceOffsets[f + 1];
    let x = 0, y = 0, z = 0; // Newell's method: right for concave and slightly bent polygons too
    for (let c = from; c < to; c++) {
      const a = m.cornerVerts[c] * 3, b = m.cornerVerts[c + 1 < to ? c + 1 : from] * 3;
      x += (P[a + 1] - P[b + 1]) * (P[a + 2] + P[b + 2]);
      y += (P[a + 2] - P[b + 2]) * (P[a] + P[b]);
      z += (P[a] - P[b]) * (P[a + 1] + P[b + 1]);
    }
    const l = Math.hypot(x, y, z) || 1;
    faceN.set([x / l, y / l, z / l], f * 3);
  }
  const cornerN = cornerNormals(m, faceN, smoothAngle);

  const order = Array.from({ length: nf }, (_, f) => f).sort((a, b) => m.faceMaterial[a] - m.faceMaterial[b] || a - b);
  let tris = 0;
  for (let f = 0; f < nf; f++) tris += Math.max(0, m.faceOffsets[f + 1] - m.faceOffsets[f] - 2);
  const positions = new Float32Array(tris * 9), normals = new Float32Array(tris * 9);
  const uvs = m.uvs && new Float32Array(tris * 6), colors = m.colors && new Float32Array(tris * 12);
  const groups: TriMesh["groups"] = [];
  let at = 0;
  for (const f of order) {
    const from = m.faceOffsets[f], n = m.faceOffsets[f + 1] - from;
    if (n < 3) continue;
    const last = groups[groups.length - 1];
    if (last?.material === m.faceMaterial[f]) last.count += (n - 2) * 3;
    else groups.push({ start: at, count: (n - 2) * 3, material: m.faceMaterial[f] });
    for (const i of polygonTriangles(m, f, faceN)) {
      const c = from + i, v = m.cornerVerts[c] * 3;
      for (let k = 0; k < 3; k++) {
        positions[at * 3 + k] = P[v + k];
        normals[at * 3 + k] = cornerN[c * 3 + k];
      }
      if (uvs) uvs.set(m.uvs!.subarray(c * 2, c * 2 + 2), at * 2);
      if (colors) colors.set(m.colors!.subarray(c * 4, c * 4 + 4), at * 4);
      at++;
    }
  }
  return { positions, normals, uvs, colors, groups };
}

/** Local corner indices of a polygon's triangles: always n − 2 of them, so callers can size buffers up front. */
function polygonTriangles(m: PolyMesh, f: number, faceN: Float32Array): number[] {
  const from = m.faceOffsets[f], n = m.faceOffsets[f + 1] - from;
  if (n === 3) return [0, 1, 2];
  // Project onto the face's dominant plane, keeping counter-clockwise winding.
  const nx = Math.abs(faceN[f * 3]), ny = Math.abs(faceN[f * 3 + 1]), nz = Math.abs(faceN[f * 3 + 2]);
  const drop = nx >= ny && nx >= nz ? 0 : ny >= nz ? 1 : 2;
  const flip = faceN[f * 3 + drop] < 0 ? -1 : 1;
  const u = (drop + 1) % 3, w = (drop + 2) % 3;
  const X = (i: number) => m.positions[m.cornerVerts[from + i] * 3 + u];
  const Y = (i: number) => m.positions[m.cornerVerts[from + i] * 3 + w] * flip;
  const cross = (a: number, b: number, c: number) => (X(b) - X(a)) * (Y(c) - Y(a)) - (Y(b) - Y(a)) * (X(c) - X(a));
  if (n === 4) return cross(0, 1, 2) > 0 && cross(0, 2, 3) > 0 ? [0, 1, 2, 0, 2, 3] : [0, 1, 3, 1, 2, 3];
  const left = Array.from({ length: n }, (_, i) => i), out: number[] = [];
  while (left.length > 3) {
    let ear = left.findIndex((b, i) => {
      const a = left[(i + left.length - 1) % left.length], c = left[(i + 1) % left.length];
      if (cross(a, b, c) <= 0) return false;
      return !left.some((p) => p !== a && p !== b && p !== c && cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0);
    });
    if (ear < 0) ear = 1; // degenerate polygon: any split will do
    out.push(left[(ear + left.length - 1) % left.length], left[ear], left[(ear + 1) % left.length]);
    left.splice(ear, 1);
  }
  return [...out, ...left];
}

function cornerNormals(m: PolyMesh, faceN: Float32Array, smoothAngle: number | null): Float32Array {
  const nf = faceCount(m), nc = m.cornerVerts.length, nv = m.positions.length / 3, P = m.positions;
  const out = new Float32Array(nc * 3), weight = new Float32Array(nc);
  for (let f = 0; f < nf; f++) {
    const from = m.faceOffsets[f], to = m.faceOffsets[f + 1];
    for (let c = from; c < to; c++) {
      out.set(faceN.subarray(f * 3, f * 3 + 3), c * 3);
      const v = m.cornerVerts[c] * 3, a = m.cornerVerts[c > from ? c - 1 : to - 1] * 3, b = m.cornerVerts[c + 1 < to ? c + 1 : from] * 3;
      const ax = P[a] - P[v], ay = P[a + 1] - P[v + 1], az = P[a + 2] - P[v + 2];
      const bx = P[b] - P[v], by = P[b + 1] - P[v + 1], bz = P[b + 2] - P[v + 2];
      const d = (ax * bx + ay * by + az * bz) / ((Math.hypot(ax, ay, az) * Math.hypot(bx, by, bz)) || 1);
      weight[c] = Math.acos(Math.min(1, Math.max(-1, d)));
    }
  }
  if (!m.faceSmooth.some(Boolean)) return out;

  // Corners sharing a vertex average together. With sharp edges or an angle limit, only corners joined by a
  // smooth edge do, so split them with a union-find over corners.
  const group = new Int32Array(nc);
  const split = smoothAngle !== null || Boolean(m.sharpEdges?.size) || m.faceSmooth.some((s) => !s);
  if (split) {
    for (let c = 0; c < nc; c++) group[c] = c;
    const find = (c: number): number => {
      while (group[c] !== c) c = group[c] = group[group[c]];
      return c;
    };
    const { edges, cornerEdge } = edgesOf(m);
    const cos = smoothAngle === null ? -2 : Math.cos(smoothAngle);
    const seen = new Map<number, { f: number; a: number; b: number }>();
    for (let f = 0; f < nf; f++) {
      const from = m.faceOffsets[f], to = m.faceOffsets[f + 1];
      for (let c = from; c < to; c++) {
        const e = cornerEdge[c], next = c + 1 < to ? c + 1 : from;
        if (edges[e].faces.length !== 2) continue;
        const other = seen.get(e);
        if (!other) {
          seen.set(e, { f, a: c, b: next });
          continue;
        }
        const g = other.f;
        if (!m.faceSmooth[f] || !m.faceSmooth[g] || m.sharpEdges?.has(edgeKey(edges[e].a, edges[e].b))) continue;
        if (faceN[f * 3] * faceN[g * 3] + faceN[f * 3 + 1] * faceN[g * 3 + 1] + faceN[f * 3 + 2] * faceN[g * 3 + 2] < cos) continue;
        for (const x of [other.a, other.b]) for (const y of [c, next]) {
          if (m.cornerVerts[x] === m.cornerVerts[y]) group[find(x)] = find(y);
        }
      }
    }
    for (let c = 0; c < nc; c++) group[c] = find(c);
  } else group.set(m.cornerVerts);

  const sums = new Float32Array((split ? nc : nv) * 3);
  for (let f = 0; f < nf; f++) if (m.faceSmooth[f]) for (let c = m.faceOffsets[f]; c < m.faceOffsets[f + 1]; c++) {
    for (let k = 0; k < 3; k++) sums[group[c] * 3 + k] += faceN[f * 3 + k] * weight[c];
  }
  for (let f = 0; f < nf; f++) if (m.faceSmooth[f]) for (let c = m.faceOffsets[f]; c < m.faceOffsets[f + 1]; c++) {
    const g = group[c] * 3, l = Math.hypot(sums[g], sums[g + 1], sums[g + 2]);
    if (l > 1e-12) for (let k = 0; k < 3; k++) out[c * 3 + k] = sums[g + k] / l;
  }
  return out;
}
