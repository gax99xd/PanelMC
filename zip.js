// ZIP mínimo sin dependencias: crear (para modpacks y descargar carpetas) y extraer (para subir mundos).
// Usa deflate de zlib (incluido en Node). No admite ZIP64: archivos de hasta 4 GB.
'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  if (zlib.crc32) return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// Escribe un zip en `dest`. entries: [{ name: 'a/b.txt', data: Buffer } | { name, file: '/ruta' }]
async function writeZip(dest, entries) {
  const fd = await fsp.open(dest, 'w');
  const central = [];
  let offset = 0;
  const write = async (buf) => { await fd.write(buf); offset += buf.length; };
  try {
    for (const e of entries) {
      const raw = e.data || await fsp.readFile(e.file);
      if (raw.length > 0xfffffff0) throw new Error('archivo demasiado grande para ZIP');
      const comp = zlib.deflateRawSync(raw, { level: 6 });
      const store = comp.length >= raw.length;
      const body = store ? raw : comp;
      const crc = crc32(raw);
      const name = Buffer.from(e.name.replace(/\\/g, '/'), 'utf8');
      const { time, date } = dosTime(e.mtime || new Date());
      const h = Buffer.alloc(30);
      h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6);
      h.writeUInt16LE(store ? 0 : 8, 8); h.writeUInt16LE(time, 10); h.writeUInt16LE(date, 12);
      h.writeUInt32LE(crc, 14); h.writeUInt32LE(body.length, 18); h.writeUInt32LE(raw.length, 22);
      h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
      const at = offset;
      if (at > 0xfffffff0) throw new Error('ZIP demasiado grande (más de 4 GB)');
      await write(h); await write(name); await write(body);
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
      c.writeUInt16LE(store ? 0 : 8, 10); c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14);
      c.writeUInt32LE(crc, 16); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(raw.length, 24);
      c.writeUInt16LE(name.length, 28); c.writeUInt32LE(at, 42);
      central.push(Buffer.concat([c, name]));
    }
    const cdStart = offset;
    for (const c of central) await write(c);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(offset - cdStart, 12); end.writeUInt32LE(cdStart, 16);
    await write(end);
  } finally {
    await fd.close();
  }
}

// Lista todos los archivos de una carpeta para meterlos en un zip
async function walk(dir, base = '') {
  const out = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) out.push(...await walk(full, rel));
    else if (e.isFile()) out.push({ name: rel, file: full, mtime: (await fsp.stat(full)).mtime });
  }
  return out;
}

// Extrae un zip dentro de `destDir`, sin permitir rutas que salgan de esa carpeta (zip-slip)
async function extractZip(zipFile, destDir, { maxBytes = 8 * 1024 ** 3 } = {}) {
  const fd = await fsp.open(zipFile, 'r');
  try {
    const { size } = await fd.stat();
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    await fd.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('no es un archivo ZIP válido');
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOff = tail.readUInt32LE(eocd + 16);
    const cd = Buffer.alloc(cdSize);
    await fd.read(cd, 0, cdSize, cdOff);
    const root = path.resolve(destDir);
    let p = 0, total = 0, files = 0;
    for (let i = 0; i < count; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP dañado');
      const method = cd.readUInt16LE(p + 10);
      const compSize = cd.readUInt32LE(p + 20);
      const rawSize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commLen = cd.readUInt16LE(p + 32);
      const localOff = cd.readUInt32LE(p + 42);
      const name = cd.slice(p + 46, p + 46 + nameLen).toString('utf8');
      p += 46 + nameLen + extraLen + commLen;
      if (name.startsWith('__MACOSX/')) continue;
      const target = path.resolve(root, name);
      if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`ruta no permitida en el ZIP: ${name}`);
      if (name.endsWith('/')) { await fsp.mkdir(target, { recursive: true }); continue; }
      total += rawSize;
      if (total > maxBytes) throw new Error('el ZIP es demasiado grande al descomprimir');
      const lh = Buffer.alloc(30);
      await fd.read(lh, 0, 30, localOff);
      const dataOff = localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      const comp = Buffer.alloc(compSize);
      await fd.read(comp, 0, compSize, dataOff);
      let data;
      if (method === 0) data = comp;
      else if (method === 8) data = zlib.inflateRawSync(comp, { maxOutputLength: Math.max(rawSize, 1) });
      else throw new Error(`método de compresión no soportado (${method})`);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, data);
      files++;
    }
    return files;
  } finally {
    await fd.close();
  }
}

module.exports = { writeZip, extractZip, walk, crc32 };
