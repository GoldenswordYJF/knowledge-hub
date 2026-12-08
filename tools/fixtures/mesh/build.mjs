// 三期 T3a 夹具：三维 mesh 样本全部现场合成，不落二进制进仓（GLB 要自带贴图，才验得出「贴图不引出站」）。
// 只依赖 node:zlib——glTF 的 BIN 块与 PNG 的 CRC 都自己写，避免给探针再加依赖。
import { deflateSync } from "node:zlib";

const ALIGN = (n, a) => (n % a === 0 ? n : n + (a - (n % a)));

/** 立方体 24 顶点（每面 4 个，法线/UV 才不共享）、36 索引。 */
function cube() {
  const faces = [
    { n: [0, 0, 1], v: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
    { n: [0, 0, -1], v: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]] },
    { n: [1, 0, 0], v: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]] },
    { n: [-1, 0, 0], v: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]] },
    { n: [0, 1, 0], v: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]] },
    { n: [0, -1, 0], v: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]] },
  ];
  const uv = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const pos = [];
  const nor = [];
  const uvs = [];
  for (const f of faces) for (let i = 0; i < 4; i++) { pos.push(...f.v[i]); nor.push(...f.n); uvs.push(...uv[i]); }
  const idx = [];
  for (let f = 0; f < 6; f++) idx.push(4 * f, 4 * f + 1, 4 * f + 2, 4 * f, 4 * f + 2, 4 * f + 3);
  return { pos: new Float32Array(pos), nor: new Float32Array(nor), uv: new Float32Array(uvs), idx: new Uint16Array(idx) };
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** 8×8 棋盘 RGBA PNG：GLB 内嵌贴图，走 GLTFLoader 的 texture 通道。 */
export function pngBytes() {
  const w = 8;
  const h = 8;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 4)] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const on = (x + y) % 2 === 0;
      const at = y * (1 + w * 4) + 1 + x * 4;
      raw[at] = on ? 210 : 40;
      raw[at + 1] = on ? 120 : 60;
      raw[at + 2] = on ? 60 : 120;
      raw[at + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 自持 GLB：一个带贴图立方体，PNG 直接进 BIN 块，所以渲染它不该产生任何网络请求。 */
export function glbBytes() {
  const c = cube();
  const png = pngBytes();
  const pos = Buffer.from(c.pos.buffer);
  const nor = Buffer.from(c.nor.buffer);
  const uv = Buffer.from(c.uv.buffer);
  const idx = Buffer.from(c.idx.buffer);
  const at = { pos: 0, nor: pos.length, uv: pos.length + nor.length };
  at.idx = ALIGN(at.uv + uv.length, 4);
  at.png = ALIGN(at.idx + idx.length, 4);
  const bin = Buffer.alloc(at.png + png.length);
  pos.copy(bin, at.pos);
  nor.copy(bin, at.nor);
  uv.copy(bin, at.uv);
  idx.copy(bin, at.idx);
  png.copy(bin, at.png);

  const min = [-1, -1, -1];
  const max = [1, 1, 1];
  const json = {
    asset: { version: "2.0", generator: "kh-probe-mesh" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: "probe-cube" }],
    meshes: [{
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
        indices: 3,
        material: 0,
      }],
    }],
    materials: [{
      name: "probe-material",
      pbrMetallicRoughness: { baseColorTexture: { index: 0, texCoord: 0 }, metallicFactor: 0.15, roughnessFactor: 0.7 },
    }],
    textures: [{ source: 0, sampler: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    images: [{ bufferView: 4, mimeType: "image/png" }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 24, type: "VEC3", min, max },
      { bufferView: 1, componentType: 5126, count: 24, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 24, type: "VEC2" },
      { bufferView: 3, componentType: 5123, count: 36, type: "SCALAR" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: at.pos, byteLength: pos.length, target: 34962 },
      { buffer: 0, byteOffset: at.nor, byteLength: nor.length, target: 34962 },
      { buffer: 0, byteOffset: at.uv, byteLength: uv.length, target: 34962 },
      { buffer: 0, byteOffset: at.idx, byteLength: idx.length, target: 34963 },
      { buffer: 0, byteOffset: at.png, byteLength: png.length },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  const jsonBuf = Buffer.from(JSON.stringify(json), "utf8");
  const jsonPad = Buffer.alloc(ALIGN(jsonBuf.length, 4) - jsonBuf.length, 0x20);
  const header = Buffer.alloc(12);  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBuf.length + jsonPad.length + 8 + bin.length, 8);
  const ch0 = Buffer.alloc(8);
  ch0.writeUInt32LE(jsonBuf.length + jsonPad.length, 0);
  ch0.write("JSON", 4, "ascii");
  const ch1 = Buffer.alloc(8);
  ch1.writeUInt32LE(bin.length, 0);
  ch1.write("BIN", 4, "ascii");
  const out = Buffer.concat([header, ch0, jsonBuf, jsonPad, ch1, bin]);
  header.writeUInt32LE(out.length, 8);
  return out;
}

/** 立方体表面三角形（4 顶点/面 → 6 顶点/面，共 12 个三角形/立方体）。 */
function stlCubes(cubes) {
  const tris = cubes * 12;
  const buf = Buffer.alloc(84 + tris * 50);
  buf.write("kh-probe binary stl", 0, "ascii");
  buf.writeUInt32LE(tris, 80);
  const face = (n, verts) => [...n, ...verts[0], ...verts[1], ...verts[2]];
  const quad = (n, a, b, cc, d) => [face(n, [a, b, cc]), face(n, [a, cc, d])];
  const F = [
    ...quad([0, 0, 1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]),
    ...quad([0, 0, -1], [1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]),
    ...quad([1, 0, 0], [1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]),
    ...quad([-1, 0, 0], [-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]),
    ...quad([0, 1, 0], [-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]),
    ...quad([0, -1, 0], [-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]),
  ];
  let o = 84;
  for (let i = 0; i < tris; i++) {
    for (const v of F[i % 12]) {
      buf.writeFloatLE(v, o);
      o += 4;
    }
    buf.writeUInt16LE(0, o);
    o += 2;
  }
  return buf;
}
/** 12 MB 级二进制 STL：体积门与解析耗时都要有真字节可测。 */
export function stlBytes(megabytes = 12) {
  const perCube = 12 * 50;
  return stlCubes(Math.max(1, Math.floor((megabytes * 1024 * 1024 - 84) / perCube)));
}

/** 带面片的 ASCII PLY：PLYLoader 有 face 元素才出 Mesh（纯点云只出 Points）。 */
export function plyBytes() {
  const c = cube();
  const lines = [
    "ply",
    "format ascii 1.0",
    "comment kh-probe",
    "element vertex 24",
    "property float x",
    "property float y",
    "property float z",
    "element face 12",
    "property list uchar int vertex_indices",
    "end_header",
  ];
  for (let i = 0; i < 24; i++) lines.push(`${c.pos[i * 3]} ${c.pos[i * 3 + 1]} ${c.pos[i * 3 + 2]}`);
  for (let t = 0; t < 12; t++) lines.push(`3 ${c.idx[t * 3]} ${c.idx[t * 3 + 1]} ${c.idx[t * 3 + 2]}`);
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

/** OBJ 只带 mtllib/usemtl 而不上传 mtl：外部材质表（含贴图域）都不许被请求。 */
export function objBytes() {
  const c = cube();
  const lines = ["# kh-probe", "mtllib probe-offsite.mtl", "o probe-cube"];
  for (let i = 0; i < 24; i += 4) for (let k = 0; k < 4; k++) lines.push(`v ${c.pos[(i + k) * 3]} ${c.pos[(i + k) * 3 + 1]} ${c.pos[(i + k) * 3 + 2]}`);
  for (let i = 0; i < 6; i++) for (let k = 0; k < 4; k++) lines.push(`vn ${c.nor[(i * 4 + k) * 3]} ${c.nor[(i * 4 + k) * 3 + 1]} ${c.nor[(i * 4 + k) * 3 + 2]}`);
  for (let i = 0; i < 24; i++) lines.push(`vt ${c.uv[i * 2]} ${c.uv[i * 2 + 1]}`);
  for (let f = 0; f < 6; f++) for (const [a, b, cc] of [[0, 1, 2], [0, 2, 3]])
    lines.push(`f ${4 * f + a + 1}//${4 * f + a + 1} ${4 * f + b + 1}//${4 * f + b + 1} ${4 * f + cc + 1}//${4 * f + cc + 1}`);
  lines.push("usemtl probe-material");
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

/** 假 mxfile 式的「扩展名对不上内容」夹具：GLB 头不是 glTF。 */
export function fakeGlb() {
  return Buffer.from("not-a-gltf-file-but-called-glb", "utf8");
}
