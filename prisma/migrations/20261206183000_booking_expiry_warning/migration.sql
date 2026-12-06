-- Rappel 30 min avant expiration auto (confirmation / choix / paiement)
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "expiryWarningSentAt" TIMESTAMP(3);
