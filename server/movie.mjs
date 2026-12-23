// QuickTime Motion JPEG. Keep Safari's original JPEGs, one chunk per sample.
const ascii = value => Buffer.from(value, 'ascii')
const zeros = size => Buffer.alloc(size)
const u32 = (...values) => {
  const bytes = zeros(4 * values.length)
  values.forEach((n, i) => bytes.writeUInt32BE(n, i * 4))
  return bytes
}
const u16 = (...values) => {
  const bytes = zeros(2 * values.length)
  values.forEach((n, i) => bytes.writeUInt16BE(n, i * 2))
  return bytes
}
const atom = (name, ...parts) => Buffer.concat([
  u32(parts.reduce((size, part) => size + part.length, 8)), ascii(name), ...parts,
])
const full = (name, ...parts) => atom(name, u32(0), ...parts)
const matrix = u32(65536, 0, 0, 0, 65536, 0, 0, 0, 0x40000000)

function dimensions(bytes) {
  if (bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)
    throw new Error('Invalid JPEG')
  for (let p = 2; p + 4 <= bytes.length && bytes[p] === 255;) {
    const marker = bytes[p + 1]
    const size = bytes.readUInt16BE(p + 2)
    if (size < 2 || p + 2 + size > bytes.length || marker === 0xda) break
    if ([0xc0, 0xc1, 0xc2].includes(marker) && size >= 11) {
      const width = bytes.readUInt16BE(p + 7)
      const height = bytes.readUInt16BE(p + 5)
      if (width && height && width <= 8192 && height <= 8192) return { width, height }
      break
    }
    p += size + 2
  }
  throw new Error('Unsupported JPEG dimensions')
}

export function movie(frames) {
  if (!Array.isArray(frames) || !frames.length || frames.length > 20) throw new Error('Invalid frame count')
  const ftyp = atom('ftyp', ascii('qt  '), u32(0), ascii('qt  '))
  const offsets = [], timing = []
  let width, height, size = 0, offset = ftyp.length + 8
  const images = frames.map((frame, i) => {
    if (!frame || Object.keys(frame).length !== 2 || !Number.isInteger(frame.at) ||
        frame.at < 0 || frame.at >= 10000 || (i && frame.at <= frames[i - 1].at) ||
        typeof frame.data !== 'string' || (size += frame.data.length) > 7800000)
      throw new Error('Invalid frame')
    const bytes = Buffer.from(frame.data, 'base64')
    if (bytes.toString('base64') !== frame.data) throw new Error('Invalid JPEG encoding')
    const d = dimensions(bytes)
    if (!i) { width = d.width; height = d.height }
    if (width !== d.width || height !== d.height) throw new Error('Resized video')
    if (i) timing.push(u32(1, frame.at - frames[i - 1].at))
    offsets.push(offset)
    offset += bytes.length
    return bytes
  })
  const last = frames.at(-1).at
  const tail = Math.min(500, 10000 - last)
  timing.push(u32(1, tail))
  const duration = last - frames[0].at + tail
  const mvhd = full('mvhd', u32(0, 0, 1000, duration, 65536), u16(256), zeros(10), matrix, zeros(24), u32(2))
  const tkhd = atom('tkhd', u32(7, 0, 0, 1, 0, duration), zeros(16), matrix, u32(width * 65536, height * 65536))
  const mdhd = full('mdhd', u32(0, 0, 1000, duration, 0))
  const handler = full('hdlr', ascii('mhlrvide'), zeros(13))
  const jpeg = atom('jpeg', zeros(6), u16(1), zeros(16), u16(width, height), u32(72 * 65536, 72 * 65536, 0),
    u16(1), zeros(32), u16(24, 65535))
  const samples = atom('stbl', full('stsd', u32(1), jpeg), full('stts', u32(images.length), ...timing),
    full('stsc', u32(1, 1, 1, 1)), full('stsz', u32(0, images.length, ...images.map(image => image.length))),
    full('stco', u32(images.length, ...offsets)))
  const dinf = atom('dinf', full('dref', u32(1), atom('url ', u32(1))))
  const minf = atom('minf', atom('vmhd', u32(1, 0, 0)), dinf, samples)
  const moov = atom('moov', mvhd, atom('trak', tkhd, atom('mdia', mdhd, handler, minf)))
  return Buffer.concat([ftyp, atom('mdat', ...images), moov])
}
