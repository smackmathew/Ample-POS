-- Importing sales again skips lines already imported: found by receipt.
create index sales_history_receipt on sales_history (tenant_id, receipt) where receipt is not null;
