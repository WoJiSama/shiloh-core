export const maxSkinFileBytes = 2 * 1024 * 1024
export const maxSkinFrames = 32
const maxEdge = 512
const maxPixels = 4 * 1024 * 1024
type ImageKind = 'png' | 'gif'
export interface SkinImage { kind: ImageKind; frames: number; pixels: number }

function invalid(): never { throw new Error('invalid-companion-skin') }

function dimensions(width: number, height: number) {
  if (!width || !height || width > maxEdge || height > maxEdge) invalid()
  return width * height
}

export function inspectImage(bytes: Uint8Array): SkinImage {
  if (bytes.length > maxSkinFileBytes || bytes.length < 13) invalid()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const label = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length))
  if (view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
    let pixels = 0
    let data = false
    let dataEnded = false
    const seen = new Set<string>()
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const length = view.getUint32(offset)
      const type = label(offset + 4, 4)
      const end = offset + 12 + length
      if (end > bytes.length) invalid()
      if (data && type !== 'IDAT') dataEnded = true
      if (type !== 'IDAT' && seen.has(type)) invalid()
      if (offset === 8 && type !== 'IHDR') invalid()
      if (type === 'IHDR') {
        if (length !== 13 || offset !== 8) invalid()
        pixels = dimensions(view.getUint32(offset + 8), view.getUint32(offset + 12))
      } else if (type === 'IDAT') {
        if (dataEnded) invalid()
        data ||= length > 0
      } else if (type === 'IEND') {
        if (!data || length || end !== bytes.length) invalid()
        return { kind: 'png', frames: 1, pixels }
      } else if (type === 'PLTE' || type === 'tRNS') {
        if (data || !length || length > (type === 'PLTE' ? 768 : 256)) invalid()
      } else if (type === 'sRGB' || type === 'gAMA' || type === 'cHRM' || type === 'pHYs') {
        if (length !== ({ sRGB: 1, gAMA: 4, cHRM: 32, pHYs: 9 })[type]) invalid()
      } else invalid()
      seen.add(type)
      offset = end
    }
    return invalid()
  }

  if (!['GIF87a', 'GIF89a'].includes(label(0, 6))) invalid()
  const width = view.getUint16(6, true)
  const height = view.getUint16(8, true)
  const area = dimensions(width, height)
  const paletteSize = (flags: number) => flags & 128 ? 3 * (2 ** ((flags & 7) + 1)) : 0
  let offset = 13 + paletteSize(bytes[10]!)
  let frames = 0
  let control = false

  while (offset < bytes.length) {
    const type = bytes[offset++]
    if (type === 0x3b) {
      if (offset !== bytes.length || !frames || control) invalid()
      return { kind: 'gif', frames, pixels: frames * area }
    }
    if (type === 0x21) {
      const extension = bytes[offset++]
      if (extension === 0xf9) {
        if (control || offset + 6 > bytes.length || bytes[offset] !== 4 || bytes[offset + 5] !== 0) invalid()
        offset += 6
        control = true
      } else if (extension === 0xff) {
        if (frames || control || bytes[offset] !== 11 || !['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(label(offset + 1, 11))) invalid()
        offset += 12
        if (offset + 5 > bytes.length || bytes[offset] !== 3 || bytes[offset + 1] !== 1 || bytes[offset + 4] !== 0) invalid()
        offset += 5
      } else invalid()
      continue
    }
    if (type !== 0x2c || offset + 9 > bytes.length) invalid()
    const left = view.getUint16(offset, true)
    const top = view.getUint16(offset + 2, true)
    const frameWidth = view.getUint16(offset + 4, true)
    const frameHeight = view.getUint16(offset + 6, true)
    if (!frameWidth || !frameHeight || left + frameWidth > width || top + frameHeight > height) invalid()
    frames += 1
    if (frames > maxSkinFrames || frames * area > maxPixels) invalid()
    control = false
    offset += 9 + paletteSize(bytes[offset + 8]!)
    const codeSize = bytes[offset++]
    if (codeSize === undefined || codeSize < 2 || codeSize > 8 || !bytes[offset]) invalid()
    while (offset < bytes.length && bytes[offset]) offset += bytes[offset]! + 1
    if (offset >= bytes.length) invalid()
    offset += 1
  }
  return invalid()
}

export function validateSkin(files: readonly Uint8Array[]) {
  if (!files.length || files.length > maxSkinFrames) invalid()
  let bytes = 0, pixels = 0
  return files.map(file => {
    bytes += file.length
    if (bytes > maxSkinFileBytes) invalid()
    const image = inspectImage(file)
    pixels += image.pixels
    if (pixels > maxPixels || (files.length > 1 && image.kind !== 'png')) invalid()
    return image.kind
  })
}

export async function loadVisualSkin(files: readonly File[]): Promise<string[]> {
  if (!files.length || files.length > maxSkinFrames || files.reduce((total, file) => total + file.size, 0) > maxSkinFileBytes) invalid()
  const data = await Promise.all(files.map(async file => new Uint8Array(await file.arrayBuffer())))
  const images = validateSkin(data)
  const urls = data.map((bytes, i) => {
    const parts = []
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)))
    }
    return 'data:image/' + images[i] + ';base64,' + btoa(parts.join(''))
  })
  await Promise.all(urls.map(async url => {
    const image = new Image()
    image.src = url
    await image.decode()
  }))
  return urls
}
