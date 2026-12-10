DROP TABLE IF EXISTS "payment_methods";

DELETE FROM "permissions"
WHERE "name" IN (
  'store.methods.read',
  'store.methods.update',
  'store.methods.create',
  'store.methods.delete'
);
