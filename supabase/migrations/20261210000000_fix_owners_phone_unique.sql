-- Fix owners.phone unique constraint blocking multiple owners from signing in or listing PGs without a unique phone
ALTER TABLE public.owners DROP CONSTRAINT IF EXISTS owners_phone_key;
DROP INDEX IF EXISTS public.owners_phone_key;

UPDATE public.owners SET phone = NULL WHERE phone = '';
