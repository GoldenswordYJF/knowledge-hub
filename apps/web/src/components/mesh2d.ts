import type { BufferGeometry } from "three";

/**
 * 无 WebGL2 设备（旧 iOS / 部分内嵌浏览器只有 WebGL1）的三维兜底预览：
 * three 的 loader 只做纯 JS 解析，真正需要 GL 的只有渲染器，所以这里用 Canvas2D 画三角面。
 * 只支持最常见的五种格式；其余格式显式拒绝，由调用方给出下载入口。
 * loader 统一走 three/examples/jsm 路径：@types/three 对它必有声明（three/addons 别名没有）。
 * 用 three r163+ 是因为渲染器只支持 WebGL2（r187 直接开 webgl2 上下文），能力判断按 2 来。
 */
export const MESH2D_EXTS = new Set(["glb", "gltf", "obj", "stl", "ply"]);

export function hasWebGL2(): boolean {
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2");
    if (!gl) return false;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}

type Part = { geom: BufferGeometry; e: ArrayLike<number> };

/** 存三角顶点（世界坐标）而不是几何体：loader 的中间对象随后就能被 GC 掉。 */
const MAX_STORE_TRIS = 120_000;
const MAX_DRAW_TRIS = 45_000;
const LAYERS = 48;
const SHADES = 10;
const IDENTITY_E = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const BASE_COLOR: Record<"light" | "dark", [number, number, number]> = {
  light: [86, 118, 168],
  dark: [118, 152, 208],
};

async function loadParts(buf: ArrayBuffer, ext: string): Promise<{ parts: Part[]; dispose: () => void }> {
  const collect = (root: { updateMatrixWorld: (force?: boolean) => void; traverse: (fn: (o: unknown) => void) => void }) => {
    root.updateMatrixWorld(true);
    const parts: Part[] = [];
    root.traverse((obj) => {
      const mesh = obj as { isMesh?: boolean; geometry?: BufferGeometry; matrixWorld?: { elements: ArrayLike<number> } };
      if (!mesh.isMesh || !mesh.geometry?.getAttribute("position") || !mesh.matrixWorld) return;
      parts.push({ geom: mesh.geometry, e: mesh.matrixWorld.elements });
    });
    return parts;
  };
  switch (ext) {
    case "glb":
    case "gltf": {
      const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
      const gltf = await new GLTFLoader().parseAsync(buf, "");
      return { parts: collect(gltf.scene), dispose: () => gltf.scene.clear() };
    }
    case "obj": {
      const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
      const group = new OBJLoader().parse(new TextDecoder().decode(buf));
      return { parts: collect(group), dispose: () => group.clear() };
    }
    case "stl": {
      const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
      const geom = new STLLoader().parse(buf);
      return { parts: [{ geom, e: IDENTITY_E }], dispose: () => geom.dispose() };
    }
    case "ply": {
      const { PLYLoader } = await import("three/examples/jsm/loaders/PLYLoader.js");
      const geom = new PLYLoader().parse(buf);
      return { parts: [{ geom, e: IDENTITY_E }], dispose: () => geom.dispose() };
    }
    default:
      throw new Error(`unsupported:${ext}`);
  }
}

function collectTriangles(parts: Part[]): Float32Array {
  const prepared = parts.map(({ geom, e }) => {
    const pos = geom.getAttribute("position");
    const index = geom.getIndex();
    const count = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
    return { pos, index, count, e };
  });
  const total = prepared.reduce((sum, p) => sum + p.count, 0);
  const stride = Math.max(1, Math.ceil(total / MAX_STORE_TRIS));
  const kept = prepared.reduce((sum, p) => sum + Math.ceil(p.count / stride), 0);
  const out = new Float32Array(kept * 9);
  let o = 0;
  for (const p of prepared) {
    const e0 = p.e[0]!, e1 = p.e[1]!, e2 = p.e[2]!;
    const e4 = p.e[4]!, e5 = p.e[5]!, e6 = p.e[6]!;
    const e8 = p.e[8]!, e9 = p.e[9]!, e10 = p.e[10]!;
    const e12 = p.e[12]!, e13 = p.e[13]!, e14 = p.e[14]!;
    for (let t = 0; t < p.count; t += stride) {
      for (let k = 0; k < 3; k++) {
        const vi = p.index ? p.index.getX(t * 3 + k) : t * 3 + k;
        const x = p.pos.getX(vi);
        const y = p.pos.getY(vi);
        const z = p.pos.getZ(vi);
        out[o++] = e0 * x + e4 * y + e8 * z + e12;
        out[o++] = e1 * x + e5 * y + e9 * z + e13;
        out[o++] = e2 * x + e6 * y + e10 * z + e14;
      }
    }
  }
  // 归一化到以原点为中心、最大边长 2 的包围盒：相机与光照参数就不必随模型尺寸变。
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < o; i += 3) {
    const x = out[i]!, y = out[i + 1]!, z = out[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  const extent = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1e-6);
  const scale = 2 / extent;
  for (let i = 0; i < o; i += 3) {
    out[i] = (out[i]! - cx) * scale;
    out[i + 1] = (out[i + 1]! - cy) * scale;
    out[i + 2] = (out[i + 2]! - cz) * scale;
  }
  return out.subarray(0, o);
}

type View = { yaw: number; pitch: number; zoom: number };

export type Mesh2DHandle = { unmount: () => void; redraw: () => void };

export async function renderMesh2D(
  buf: ArrayBuffer,
  ext: string,
  host: HTMLElement,
  opts: { signal?: AbortSignal },
): Promise<Mesh2DHandle> {
  if (!MESH2D_EXTS.has(ext)) throw new Error(`unsupported:${ext}`);
  const { parts, dispose } = await loadParts(buf, ext);
  opts.signal?.throwIfAborted();
  const tri = collectTriangles(parts);
  dispose();
  if (!tri.length) throw new Error("empty-mesh");

  host.textContent = "";
  const canvas = document.createElement("canvas");
  canvas.className = "mesh2d-canvas";
  canvas.style.cssText = "display:block;width:100%;height:100%;touch-action:none;cursor:grab";
  host.appendChild(canvas);
  const ctx2d = canvas.getContext("2d");
  if (!ctx2d) throw new Error("no-2d-context");
  const ctx: CanvasRenderingContext2D = ctx2d;

  const view: View = { yaw: -0.65, pitch: 0.42, zoom: 1 };
  let raf = 0;
  let disposed = false;

  const theme = (): "light" | "dark" =>
    host.closest("[data-viewer-theme]")?.getAttribute("data-viewer-theme") === "dark" ? "dark" : "light";

  const draw = () => {
    raf = 0;
    if (disposed) return;
    const cssW = Math.max(1, host.clientWidth);
    const cssH = Math.max(1, host.clientHeight);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(cssW * dpr);
    const h = Math.round(cssH * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const t = theme();
    ctx.fillStyle = t === "dark" ? "#12161d" : "#f4f6fa";
    ctx.fillRect(0, 0, w, h);

    const cy = Math.cos(view.yaw), sy = Math.sin(view.yaw);
    const cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
    const camZ = 4;
    const focal = Math.min(w, h) * 1.15 * view.zoom;
    const cxPix = w / 2, cyPix = h / 2;
    const base = BASE_COLOR[t];
    const colors: string[] = [];
    for (let s = 0; s < SHADES; s++) {
      const k = 0.35 + 0.65 * (s / (SHADES - 1));
      colors.push(`rgb(${Math.round(base[0] * k)},${Math.round(base[1] * k)},${Math.round(base[2] * k)})`);
    }
    const paths: (Path2D | null)[] = new Array(LAYERS * SHADES).fill(null);
    const n = tri.length / 9;
    const stride = Math.max(1, Math.ceil(n / MAX_DRAW_TRIS));
    const px = [0, 0, 0], py = [0, 0, 0];
    for (let i = 0; i < n; i += stride) {
      const o = i * 9;
      let depthSum = 0;
      let ok = true;
      for (let k = 0; k < 3; k++) {
        const x = tri[o + k * 3]!, y = tri[o + k * 3 + 1]!, z = tri[o + k * 3 + 2]!;
        const x1 = x * cy + z * sy;
        const z1 = -x * sy + z * cy;
        const y2 = y * cp - z1 * sp;
        const z2 = y * sp + z1 * cp;
        const depth = camZ - z2;
        if (depth < 0.3) { ok = false; break; }
        px[k] = cxPix + (x1 / depth) * focal;
        py[k] = cyPix - (y2 / depth) * focal;
        depthSum += depth;
      }
      if (!ok) continue;
      const x0 = px[0]!, y0 = py[0]!, x1 = px[1]!, y1 = py[1]!, x2 = px[2]!, y2p = py[2]!;
      const e1x = x1 - x0, e1y = y1 - y0;
      const e2x = x2 - x0, e2y = y2p - y0;
      const area = e1x * e2y - e1y * e2x;
      if (Math.abs(area) < 0.01) continue;
      // 屏幕坐标叉积的 |z| / 边长即面法线朝向，当作固定方向光源的近似。
      const shadeI = 0.35 + 0.65 * Math.abs(area) / (Math.hypot(e1x, e1y) * Math.hypot(e2x, e2y) || 1);
      const shade = Math.max(0, Math.min(SHADES - 1, Math.round(shadeI * (SHADES - 1))));
      const d = depthSum / 3;
      const layer = Math.max(0, Math.min(LAYERS - 1, Math.floor(((d - camZ + 1.8) / 3.6) * (LAYERS - 1))));
      const slot = layer * SHADES + shade;
      let path = paths[slot];
      if (!path) {
        path = new Path2D();
        paths[slot] = path;
      }
      path.moveTo(x0, y0);
      path.lineTo(x1, y1);
      path.lineTo(x2, y2p);
      path.closePath();
    }
    // 填充次数压在 层×色阶（≈480）而不是逐三角，移动端一帧才有机会压住 16ms。
    for (let l = LAYERS - 1; l >= 0; l--) {
      for (let s = 0; s < SHADES; s++) {
        const path = paths[l * SHADES + s];
        if (!path) continue;
        ctx.fillStyle = colors[s]!;
        ctx.fill(path);
      }
    }
  };
  const schedule = () => {
    if (raf || disposed) return;
    raf = requestAnimationFrame(draw);
  };

  let drag: { id: number; x: number; y: number } | null = null;
  const pointers = new Map<number, { x: number; y: number }>();
  let pinch = 0;
  const onDown = (e: PointerEvent) => {
    try { canvas.setPointerCapture(e.pointerId); } catch { /* 合成事件没有活动指针 */ }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
    else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
      drag = null;
    }
  };
  const onMove = (e: PointerEvent) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const dist = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
      if (pinch > 0 && dist > 0) {
        view.zoom = Math.max(0.45, Math.min(5, view.zoom * (dist / pinch)));
        pinch = dist;
        schedule();
      }
      return;
    }
    if (drag && drag.id === e.pointerId) {
      view.yaw += (e.clientX - drag.x) * 0.01;
      view.pitch = Math.max(-1.45, Math.min(1.45, view.pitch + (e.clientY - drag.y) * 0.01));
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
      schedule();
    }
  };
  const onUp = (e: PointerEvent) => {
    pointers.delete(e.pointerId);
    if (drag?.id === e.pointerId) drag = null;
    if (pointers.size < 2) pinch = 0;
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    view.zoom = Math.max(0.45, Math.min(5, view.zoom * Math.exp(-e.deltaY * 0.0012)));
    schedule();
  };
  const onReset = () => {
    view.yaw = -0.65;
    view.pitch = 0.42;
    view.zoom = 1;
    schedule();
  };
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("dblclick", onReset);
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
  ro?.observe(host);

  schedule();

  return {
    redraw: schedule,
    unmount: () => {
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onUp);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("dblclick", onReset);
      canvas.remove();
    },
  };
}
