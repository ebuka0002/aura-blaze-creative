import { useRef, useState } from 'react'
import { Zap, Download, Undo2 } from 'lucide-react'
import { supabase } from '../../lib/supabase'
import { compressImage } from '../../lib/compressImage'

// One-time tool: shrinks images that are ALREADY in Supabase Storage and
// points the database at the smaller copies.
//
// Safety:
//  * Every smaller copy is uploaded as a NEW file. Originals are never
//    deleted or overwritten, so old links (past orders, emails, carts) keep
//    working and nothing can be lost.
//  * "Revert" points the database back at the originals.
//  * Use "Test on 1 image" first.

const TARGETS = [
  { table: 'product_images', column: 'image_url', maxSize: 1600, label: 'Product photos' },
  { table: 'hero_slides', column: 'image_url', maxSize: 2000, label: 'Homepage banners' },
  { table: 'hero_slides', column: 'mobile_image_url', maxSize: 1600, label: 'Homepage banners (mobile)' },
  { table: 'homepage_gallery', column: 'image_url', maxSize: 1600, label: 'Homepage carousel' },
  { table: 'daily_drips', column: 'image_url', maxSize: 1600, label: 'Daily Drip' },
  { table: 'product_collections', column: 'image_url', maxSize: 1600, label: 'Collection images' },
]

const PUBLIC_PREFIX = `${import.meta.env.VITE_SUPABASE_URL}/storage/v1/object/public/`
const MIN_BYTES = 150 * 1024 // images under this are already small enough

const mb = (b) => (b / 1024 / 1024).toFixed(2) + ' MB'

function parseStorageUrl(url) {
  if (!url || !url.startsWith(PUBLIC_PREFIX)) return null
  const rest = decodeURIComponent(url.slice(PUBLIC_PREFIX.length).split('?')[0])
  const slash = rest.indexOf('/')
  if (slash < 1) return null
  return { bucket: rest.slice(0, slash), path: rest.slice(slash + 1) }
}

async function fetchAllRows(table, column) {
  const rows = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from(table).select(`id, ${column}`).range(from, from + 999)
    if (error) throw new Error(`${table}: ${error.message}`)
    rows.push(...data)
    if (data.length < 1000) break
  }
  return rows
}

async function runPool(items, size, worker, shouldStop) {
  let i = 0
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (i < items.length && !shouldStop()) {
        const idx = i++
        await worker(items[idx], idx)
      }
    })
  )
}

export default function AdminOptimizeImages() {
  const [images, setImages] = useState([]) // scanned: {url, bucket, path, refs, maxSize, bytes}
  const [results, setResults] = useState([])
  const [busy, setBusy] = useState('')
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [error, setError] = useState('')
  const stopRef = useRef(false)

  const candidates = images.filter((i) => i.bytes == null || i.bytes >= MIN_BYTES)
  const totalBytes = images.reduce((s, i) => s + (i.bytes || 0), 0)
  const candidateBytes = candidates.reduce((s, i) => s + (i.bytes || 0), 0)

  const scan = async () => {
    setBusy('scan'); setError(''); setResults([]); setImages([])
    try {
      const map = new Map()
      for (const t of TARGETS) {
        const rows = await fetchAllRows(t.table, t.column)
        for (const r of rows) {
          const url = r[t.column]
          const parsed = parseStorageUrl(url)
          if (!parsed) continue // external or empty URL: leave alone
          const e = map.get(url) || { url, ...parsed, refs: [], maxSize: 0, bytes: null }
          e.refs.push({ table: t.table, column: t.column, label: t.label })
          e.maxSize = Math.max(e.maxSize, t.maxSize)
          map.set(url, e)
        }
      }
      const list = [...map.values()]
      setProgress({ done: 0, total: list.length })
      let done = 0
      await runPool(list, 6, async (img) => {
        try {
          const res = await fetch(img.url, { method: 'HEAD' })
          const len = Number(res.headers.get('content-length'))
          img.bytes = Number.isFinite(len) && len > 0 ? len : null
        } catch { /* size unknown: still a candidate */ }
        setProgress({ done: ++done, total: list.length })
      }, () => false)
      list.sort((a, b) => (b.bytes || 0) - (a.bytes || 0))
      setImages(list)
    } catch (err) {
      setError(err.message || 'Scan failed.')
    } finally {
      setBusy('')
    }
  }

  const optimizeOne = async (img) => {
    const res = await fetch(img.url)
    if (!res.ok) throw new Error(`Could not download (HTTP ${res.status})`)
    const blob = await res.blob()
    const original = new File([blob], img.path.split('/').pop() || 'image', { type: blob.type })
    if (original.size < MIN_BYTES) return { status: 'skipped', note: 'already small', before: original.size, after: original.size }

    const small = await compressImage(original, { maxSize: img.maxSize, quality: 0.82 })
    if (small === original || small.size > original.size * 0.9) {
      return { status: 'skipped', note: 'no worthwhile saving', before: original.size, after: original.size }
    }

    const dir = img.path.includes('/') ? img.path.slice(0, img.path.lastIndexOf('/') + 1) : ''
    const newPath = `${dir}opt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.webp`
    const { error: upErr } = await supabase.storage.from(img.bucket).upload(newPath, small, {
      cacheControl: '31536000', upsert: false, contentType: small.type,
    })
    if (upErr) throw new Error(`Upload failed: ${upErr.message}`)
    const newUrl = supabase.storage.from(img.bucket).getPublicUrl(newPath).data.publicUrl

    let updated = 0
    for (const ref of img.refs) {
      const { data, error: dbErr } = await supabase
        .from(ref.table).update({ [ref.column]: newUrl }).eq(ref.column, img.url).select('id')
      if (dbErr) throw new Error(`Database update failed (${ref.table}): ${dbErr.message}`)
      updated += data?.length || 0
    }
    if (updated === 0) throw new Error('Nothing was updated in the database (permissions?). The new file was uploaded but is unused.')
    return { status: 'done', before: original.size, after: small.size, newUrl, updated }
  }

  const optimize = async (limit) => {
    const todo = (limit ? candidates.slice(0, limit) : candidates)
    if (!todo.length) return
    if (!limit && !window.confirm(
      `Optimize ${todo.length} image(s)?\n\nSmaller copies are uploaded and the website is pointed at them. Your original files are kept, and you can revert afterwards.`
    )) return
    stopRef.current = false
    setBusy('optimize'); setError(''); setResults([])
    setProgress({ done: 0, total: todo.length })
    const out = []
    let done = 0
    await runPool(todo, 2, async (img) => {
      let r
      try { r = await optimizeOne(img) }
      catch (err) { r = { status: 'failed', note: err.message || String(err), before: img.bytes || 0, after: img.bytes || 0 } }
      out.push({ ...r, url: img.url, path: img.path, refs: img.refs })
      setResults([...out])
      setProgress({ done: ++done, total: todo.length })
    }, () => stopRef.current)
    setBusy('')
  }

  const revert = async () => {
    const done = results.filter((r) => r.status === 'done')
    if (!done.length || !window.confirm(`Point the website back at the ${done.length} original image(s)?`)) return
    setBusy('revert'); setError('')
    try {
      for (const r of done) {
        for (const ref of r.refs) {
          const { error: e } = await supabase.from(ref.table).update({ [ref.column]: r.url }).eq(ref.column, r.newUrl)
          if (e) throw new Error(`${ref.table}: ${e.message}`)
        }
      }
      setResults(results.map((r) => (r.status === 'done' ? { ...r, status: 'reverted' } : r)))
    } catch (err) {
      setError(`Revert failed: ${err.message}`)
    } finally {
      setBusy('')
    }
  }

  const downloadLog = () => {
    const blob = new Blob([JSON.stringify(results, null, 2)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `image-optimization-log-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  const doneRows = results.filter((r) => r.status === 'done')
  const saved = doneRows.reduce((s, r) => s + (r.before - r.after), 0)

  return (
    <div className="p-4 md:p-8 max-w-[1000px]">
      <h1 className="font-display text-2xl sm:text-3xl tracking-wide mb-2">Optimize Images</h1>
      <p className="text-sm text-grey mb-6 max-w-2xl">
        Shrinks the photos already on your website so pages load faster and use far less Supabase bandwidth.
        Smaller copies are added and the site is pointed at them. <strong>Your original files are never deleted</strong>, and you can revert.
      </p>

      <div className="flex flex-wrap gap-3 mb-6">
        <button onClick={scan} disabled={!!busy}
          className="border border-void px-4 py-2.5 text-sm font-medium hover:bg-void hover:text-bone transition-colors disabled:opacity-50">
          {busy === 'scan' ? `Scanning… ${progress.done}/${progress.total}` : '1. Scan images'}
        </button>
        <button onClick={() => optimize(1)} disabled={!!busy || !candidates.length}
          className="border border-void px-4 py-2.5 text-sm font-medium hover:bg-void hover:text-bone transition-colors disabled:opacity-40">
          2. Test on the largest image
        </button>
        <button onClick={() => optimize(0)} disabled={!!busy || !candidates.length}
          className="bg-void text-bone px-4 py-2.5 text-sm font-medium hover:bg-blaze transition-colors disabled:opacity-40 inline-flex items-center gap-2">
          <Zap size={15} /> 3. Optimize all ({candidates.length})
        </button>
        {busy === 'optimize' && (
          <button onClick={() => { stopRef.current = true }} className="text-sm text-blaze underline underline-offset-4">Stop</button>
        )}
      </div>

      {error && <p className="text-sm text-blaze mb-4">{error}</p>}

      {busy === 'optimize' && (
        <div className="mb-6">
          <div className="h-2 bg-hairline"><div className="h-2 bg-blaze transition-all" style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }} /></div>
          <p className="text-xs text-grey mt-1">{progress.done} of {progress.total} done. Keep this tab open.</p>
        </div>
      )}

      {images.length > 0 && !results.length && (
        <div className="bg-white border border-hairline p-5 mb-6 text-sm">
          Found <strong>{images.length}</strong> images in your storage totalling <strong>{mb(totalBytes)}</strong>.
          {' '}<strong>{candidates.length}</strong> are over 150 KB ({mb(candidateBytes)}) and will be optimized.
        </div>
      )}

      {results.length > 0 && (
        <div className="bg-white border border-hairline p-5 mb-6 text-sm">
          <p>
            <strong>{doneRows.length}</strong> optimized, saving <strong>{mb(saved)}</strong>
            {results.some((r) => r.status === 'failed') && <>, <span className="text-blaze">{results.filter((r) => r.status === 'failed').length} failed</span></>}
            {results.some((r) => r.status === 'skipped') && <>, {results.filter((r) => r.status === 'skipped').length} skipped</>}.
          </p>
          <div className="flex flex-wrap gap-4 mt-3">
            <button onClick={downloadLog} className="inline-flex items-center gap-1.5 text-xs underline underline-offset-4 text-grey hover:text-blaze"><Download size={13} /> Download log</button>
            {doneRows.length > 0 && (
              <button onClick={revert} disabled={!!busy} className="inline-flex items-center gap-1.5 text-xs underline underline-offset-4 text-grey hover:text-blaze disabled:opacity-50"><Undo2 size={13} /> Revert this run</button>
            )}
          </div>
          <p className="text-xs text-grey mt-3">After optimizing, open your shop, a product page and the home page to check everything looks right. Revert is only available until you leave this page.</p>
        </div>
      )}

      {(results.length > 0 ? results : images).length > 0 && (
        <div className="bg-white border border-hairline overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead><tr className="border-b border-hairline text-grey">
              <th className="px-4 py-3 font-medium">Image</th>
              <th className="px-4 py-3 font-medium">Used in</th>
              <th className="px-4 py-3 font-medium">Size</th>
              <th className="px-4 py-3 font-medium">Result</th>
            </tr></thead>
            <tbody>
              {(results.length > 0 ? results : images).map((r) => (
                <tr key={r.url} className="border-b border-hairline last:border-0 align-top">
                  <td className="px-4 py-3 break-all max-w-[280px]">{r.path}</td>
                  <td className="px-4 py-3 text-grey">{[...new Set(r.refs.map((x) => x.label || x.table))].join(', ')}</td>
                  <td className="px-4 py-3 whitespace-nowrap">
                    {results.length > 0
                      ? `${mb(r.before)}${r.status === 'done' || r.status === 'reverted' ? ` → ${mb(r.after)}` : ''}`
                      : r.bytes != null ? mb(r.bytes) : '?'}
                  </td>
                  <td className="px-4 py-3">
                    {results.length > 0
                      ? <span className={r.status === 'failed' ? 'text-blaze' : r.status === 'done' ? 'text-green-700' : 'text-grey'}>
                          {r.status}{r.note ? `: ${r.note}` : ''}
                        </span>
                      : (r.bytes != null && r.bytes < MIN_BYTES ? <span className="text-grey">small, skipped</span> : <span>will optimize</span>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
