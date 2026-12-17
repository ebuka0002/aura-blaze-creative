-- Sale / "slashed" prices.
-- price_ngn_kobo stays the price customers actually pay. This new optional
-- column holds the ORIGINAL price, shown crossed out beside it. Leave it NULL
-- for products that are not on sale.
alter table products
  add column if not exists compare_at_price_ngn_kobo bigint;

-- Safety net: an original price must be higher than the selling price.
alter table products drop constraint if exists products_compare_at_gt_price;
alter table products
  add constraint products_compare_at_gt_price
  check (compare_at_price_ngn_kobo is null or compare_at_price_ngn_kobo > price_ngn_kobo);
