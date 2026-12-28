// Shrinks an image in the browser before it is uploaded to Supabase Storage.
// - Resizes so the longest side is at most `maxSize` (never enlarges).
// - Re-encodes as WebP (or JPEG for emails) at a visually lossless quality.
// - Skips GIF/SVG, and keeps the original if compression would not help.
// - If anything goes wrong it returns the original file, so uploads never break.

function loadBitmap(file) {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => loadViaImg(file))
  }
  return loadViaImg(file)
}

function loadViaImg(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => { URL.revokeObjectURL(url); resolve(img) }
    img.onerror = (e) => { URL.revokeObjectURL(url); reject(e) }
    img.src = url
  })
}

export async function compressImage(file, { maxSize = 1600, quality = 0.82, type = 'image/webp' } = {}) {
  try {
    if (!file || !file.type?.startsWith('image/')) return file
    if (/gif|svg/.test(file.type)) return file

    const bitmap = await loadBitmap(file)
    const w = bitmap.width
    const h = bitmap.height
    const scale = Math.min(1, maxSize / Math.max(w, h))
    const tw = Math.max(1, Math.round(w * scale))
    const th = Math.max(1, Math.round(h * scale))

    const canvas = document.createElement('canvas')
    canvas.width = tw
    canvas.height = th
    const ctx = canvas.getContext('2d')
    if (type === 'image/jpeg') {
      ctx.fillStyle = '#ffffff' // JPEG has no transparency
      ctx.fillRect(0, 0, tw, th)
    }
    ctx.drawImage(bitmap, 0, 0, tw, th)
    bitmap.close?.()

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, quality))
    if (!blob || blob.type !== type) return file // browser could not encode this format
    if (scale === 1 && blob.size >= file.size) return file // already small enough

    const base = (file.name || 'image').replace(/\.[^.]+$/, '')
    const ext = type === 'image/jpeg' ? 'jpg' : 'webp'
    return new File([blob], `${base}.${ext}`, { type, lastModified: Date.now() })
  } catch (err) {
    console.warn('Image compression skipped:', err)
    return file
  }
}
