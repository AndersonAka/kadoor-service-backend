-- Horodatage de confirmation (paiement) pour la fenêtre d'annulation client 24 h
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "confirmedAt" TIMESTAMP(3);
