-- Store credit and charge accounts at the register: two new ways to pay, and
-- payments on account sold like gift cards (a sale line with no product).

-- Paying with an account: the payment names the customer whose balance it used.
alter table payments drop constraint payments_method_check;
alter table payments add constraint payments_method_check check (method in ('cash', 'card', 'gift_card', 'store_credit', 'charge'));
alter table payments add column customer_id uuid;
alter table payments add constraint payments_customer_fk foreign key (tenant_id, customer_id) references customers (tenant_id, id) on delete set null (customer_id);
-- Set for account payments when made; it can only become null if the customer is deleted afterwards.
alter table payments add constraint payments_customer check (customer_id is null or method in ('store_credit', 'charge'));

-- A payment on account: money in (by any tender) that lowers what the customer owes.
alter table sale_lines drop constraint sale_lines_kind;
alter table sale_lines drop constraint sale_lines_kind_check;
alter table sale_lines add constraint sale_lines_kind_check check (kind in ('item', 'gift_card', 'account_payment'));
alter table sale_lines add constraint sale_lines_kind check (
  (kind = 'item' and variant_id is not null and gift_card_code is null)
  or (kind = 'gift_card' and variant_id is null and gift_card_code is not null and discount_minor = 0 and tax_minor = 0 and quantity = 1)
  or (kind = 'account_payment' and variant_id is null and gift_card_code is null and discount_minor = 0 and tax_minor = 0 and quantity = 1)
);

-- Account entries now come from sales too.
--   sale:    spent store credit (-) or charged to the account (+) on a sale
--   refund:  given back: credit returned (+), a charge taken off (-), or a payment on account undone (+)
--   payment: a payment on account (-)
alter table customer_account_entries drop constraint customer_account_entries_kind_check;
alter table customer_account_entries add constraint customer_account_entries_kind_check check (kind in ('adjust', 'sale', 'refund', 'payment'));
alter table customer_account_entries
  add column sale_id uuid,
  add column payment_id uuid,
  add column refund_id uuid;
alter table customer_account_entries add constraint customer_account_entries_sale_fk foreign key (tenant_id, sale_id) references sales (tenant_id, id);
