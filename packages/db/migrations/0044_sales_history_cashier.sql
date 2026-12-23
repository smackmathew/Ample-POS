-- Imported sales: who rang each one up and how it was paid, when the previous
-- system says (the Migration Assistant reads both from QuickBooks POS). Empty
-- for sales imported before; sending the same sales again fills them in.
alter table sales_history add column cashier text check (char_length(cashier) <= 60);
alter table sales_history add column paid_with text check (char_length(paid_with) <= 120);

-- The app can fill in only these two columns of an imported line, never
-- change what was sold or for how much (and, as before, only its own
-- business's lines).
grant update (cashier, paid_with) on sales_history to pos_app;
