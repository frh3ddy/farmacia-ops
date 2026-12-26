-- A preferred supplier someone chose: receivings no longer move it.
ALTER TABLE "SupplierProduct" ADD COLUMN "preferredByHand" BOOLEAN NOT NULL DEFAULT false;
