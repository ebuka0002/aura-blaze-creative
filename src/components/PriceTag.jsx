import { formatNGN, formatUSD } from '../data/products'

// Shows a product's price. When the product is on sale it shows the original
// price crossed out, the new price, and the percentage saved.
export function discountPercent(product) {
  if (!product?.compareAtNGN || product.compareAtNGN <= product.priceNGN) return 0
  return Math.round((1 - product.priceNGN / product.compareAtNGN) * 100)
}

export default function PriceTag({ product, currency, className = '', priceClassName = '', showPercent = true }) {
  const isNGN = currency === 'NGN'
  const price = isNGN ? formatNGN(product.priceNGN) : formatUSD(product.priceUSD)
  const was = product.compareAtNGN
    ? isNGN ? formatNGN(product.compareAtNGN) : formatUSD(product.compareAtUSD)
    : null
  const pct = discountPercent(product)

  if (!was) return <span className={`${className} ${priceClassName}`}>{price}</span>

  return (
    <span className={`inline-flex flex-wrap items-baseline gap-x-2 gap-y-0.5 ${className}`}>
      <span className={priceClassName}>{price}</span>
      <span className="text-grey line-through font-normal text-[0.85em]" aria-label={`Was ${was}`}>{was}</span>
      {showPercent && pct > 0 && (
        <span className="text-[10px] tracking-[0.08em] uppercase bg-blaze text-bone px-1.5 py-0.5 font-medium no-underline">
          -{pct}%
        </span>
      )}
    </span>
  )
}
