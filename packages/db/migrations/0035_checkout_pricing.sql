-- Customer pricing at checkout: a customer's price level picks each item's
-- price (levels 2-5, falling back to the regular price), and their discount %
-- comes off what's left after any discount the cashier gave.

-- What the sale was priced at, for the receipt and the sale page.
alter table sales
  add column price_level smallint check (price_level between 2 and 5),
  add column customer_discount_bps integer check (customer_discount_bps between 1 and 10000);

-- Per line: the level whose price was used (null: the regular price), and the
-- customer discount's share of discount_minor, next to the loyalty reward's.
alter table sale_lines
  add column price_level smallint check (price_level between 2 and 5),
  add column customer_discount_minor bigint not null default 0;
alter table sale_lines add constraint sale_lines_customer_discount check (
  customer_discount_minor >= 0 and customer_discount_minor + reward_minor <= discount_minor
);

-- An unpaid sale is priced again when its customer changes.
grant update (unit_price_minor, price_level, customer_discount_minor) on sale_lines to pos_app;
grant update (price_level, customer_discount_bps) on sales to pos_app;
