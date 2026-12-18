-- ==============================================================================
-- PgHub Clean Relational Supabase Schema (2026-12-09)
-- Replaces redundant/legacy overlapping tables with 9 clean, linked tables:
--   1. public.profiles            (All authenticated users & roles)
--   2. public.owners              (PG Owners directory -> linked to profiles)
--   3. public.listings            (PG properties -> linked to owners & profiles)
--   4. public.listing_images      (PG photos -> linked to listings)
--   5. public.bookings            (Resident bookings -> linked to listings, profiles, owners)
--   6. public.payments            (Owner plans/boosts & resident rent -> linked to listings & owners)
--   7. public.notifications       (Per-user / per-owner / admin notifications)
--   8. public.user_favorites      (Resident saved stays)
--   9. public.platform_feedbacks  (Resident reviews & owner feedback)
-- ==============================================================================

-- 1. Drop redundant / unused legacy prototype tables
drop table if exists public.favorites cascade;
drop table if exists public.reviews cascade;
drop table if exists public.listing_payments cascade;
drop table if exists public.rooms cascade;
drop table if exists public.amenities cascade;
drop table if exists public.admins cascade;

-- 2. Profiles: clean up columns & ensure role integrity
alter table public.profiles add column if not exists email text;
alter table public.profiles add column if not exists phone text;
alter table public.profiles add column if not exists full_name text;
alter table public.profiles add column if not exists role text not null default 'resident';
alter table public.profiles add column if not exists account_type text default 'resident';
alter table public.profiles add column if not exists owner_applied_at timestamptz;
alter table public.profiles add column if not exists owner_approved_at timestamptz;
alter table public.profiles add column if not exists updated_at timestamptz not null default now();

-- 3. Owners: transform legacy owners table into canonical PG Owners directory linked to profiles
alter table public.owners alter column password_hash drop not null;
alter table public.owners alter column phone drop not null;
alter table public.owners alter column name set default 'PG Owner';
alter table public.owners add column if not exists profile_id uuid references public.profiles(id) on delete set null;
alter table public.owners add column if not exists website text;
alter table public.owners add column if not exists status text not null default 'active';
alter table public.owners add column if not exists total_listings integer not null default 0;
alter table public.owners add column if not exists last_login_at timestamptz default now();
alter table public.owners add column if not exists updated_at timestamptz not null default now();

create unique index if not exists owners_email_lower_uidx on public.owners (lower(email)) where email is not null;
create unique index if not exists owners_profile_id_uidx on public.owners (profile_id) where profile_id is not null;

alter table public.owners enable row level security;
drop policy if exists owners_self_select on public.owners;
create policy owners_self_select on public.owners
for select to authenticated
using (
  profile_id = (select auth.uid())
  or lower(coalesce(email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
  or (select coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false))
);

drop policy if exists owners_self_upsert on public.owners;
create policy owners_self_upsert on public.owners
for all to authenticated
using (
  profile_id = (select auth.uid())
  or lower(coalesce(email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
)
with check (
  profile_id = (select auth.uid())
  or lower(coalesce(email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
);

-- 4. Listings: remove legacy NOT NULL traps, add pg_owner_id FK & explicit columns
alter table public.listings alter column name drop not null;
alter table public.listings alter column locality drop not null;
alter table public.listings alter column address drop not null;
alter table public.listings alter column gender drop not null;
alter table public.listings alter column food drop not null;
alter table public.listings alter column description drop not null;
alter table public.listings alter column lat drop not null;
alter table public.listings alter column lng drop not null;
alter table public.listings alter column plan_type drop not null;
alter table public.listings alter column plan_amount drop not null;
alter table public.listings alter column featured drop not null;

alter table public.listings drop constraint if exists listings_gender_check;
alter table public.listings drop constraint if exists listings_food_check;
alter table public.listings drop constraint if exists listings_plan_type_check;
alter table public.listings drop constraint if exists listings_listing_fee_paise_check;

alter table public.listings add column if not exists pg_owner_id uuid references public.owners(id) on delete set null;
alter table public.listings add column if not exists discount_percent integer not null default 0;
alter table public.listings add column if not exists rating numeric(3,2) not null default 5.0;
alter table public.listings add column if not exists expires_at timestamptz;

create index if not exists listings_pg_owner_id_idx on public.listings (pg_owner_id, created_at desc);

-- 5. Listing Images: relational photo storage linked to listings
alter table public.listing_images alter column url drop not null;
alter table public.listing_images alter column url set default '';
alter table public.listing_images alter column sort_order set default 0;
alter table public.listing_images alter column position set default 0;
create index if not exists listing_images_listing_idx on public.listing_images (listing_id, position);

-- 6. Bookings: clean defaults & link pg_owner_id
alter table public.bookings alter column guest_name drop not null;
alter table public.bookings alter column guest_phone drop not null;
alter table public.bookings alter column room_amount drop not null;
alter table public.bookings alter column txn_id drop not null;
alter table public.bookings add column if not exists pg_owner_id uuid references public.owners(id) on delete set null;
create index if not exists bookings_pg_owner_id_idx on public.bookings (pg_owner_id, created_at desc);

-- 7. Payments: clean defaults, drop restrictive legacy check, & link pg_owner_id
alter table public.payments alter column type drop not null;
alter table public.payments alter column type set default 'listing';
alter table public.payments alter column txn_id drop not null;
alter table public.payments drop constraint if exists payments_type_check;
alter table public.payments add column if not exists pg_owner_id uuid references public.owners(id) on delete set null;
create index if not exists payments_pg_owner_id_idx on public.payments (pg_owner_id, created_at desc);

-- 8. Notifications: role & listing awareness
alter table public.notifications add column if not exists target_role text;
alter table public.notifications add column if not exists listing_id uuid references public.listings(id) on delete set null;

-- 9. Backfill owners from existing listings and profiles so owners table is synced cleanly
do $$
declare
  rec record;
  matched_profile_id uuid;
  ensured_owner_id uuid;
begin
  -- Backfill from existing listings.owner_email
  for rec in
    select distinct lower(trim(owner_email)) as email_clean
    from public.listings
    where owner_email is not null and trim(owner_email) <> ''
  loop
    select id into matched_profile_id from public.profiles where lower(trim(email)) = rec.email_clean limit 1;
    select id into ensured_owner_id from public.owners where lower(trim(email)) = rec.email_clean limit 1;
    if ensured_owner_id is null then
      ensured_owner_id := coalesce(matched_profile_id, gen_random_uuid());
      insert into public.owners (id, email, name, phone, profile_id, status, last_login_at, updated_at)
      values (
        ensured_owner_id,
        rec.email_clean,
        coalesce((select full_name from public.profiles where id = matched_profile_id), split_part(rec.email_clean, '@', 1)),
        coalesce((select phone from public.profiles where id = matched_profile_id), ''),
        matched_profile_id,
        'active',
        now(),
        now()
      )
      on conflict (id) do update
        set email = excluded.email,
            profile_id = coalesce(public.owners.profile_id, excluded.profile_id),
            updated_at = now();
    end if;

    update public.listings
       set pg_owner_id = ensured_owner_id,
           owner_id = ensured_owner_id
     where lower(trim(owner_email)) = rec.email_clean;

    if matched_profile_id is not null then
      update public.profiles
         set role = 'owner',
             account_type = 'owner',
             owner_applied_at = coalesce(owner_applied_at, now()),
             owner_approved_at = coalesce(owner_approved_at, now()),
             updated_at = now()
       where id = matched_profile_id and role <> 'admin';
    end if;
  end loop;

  -- Recompute total_listings per owner
  update public.owners o
     set total_listings = (select count(*) from public.listings l where l.pg_owner_id = o.id);

  -- Backfill listing_images from existing listings.attributes.images
  insert into public.listing_images (listing_id, url, public_url, position, sort_order)
  select
    l.id,
    elem.img_url,
    elem.img_url,
    (elem.ord - 1)::smallint,
    (elem.ord - 1)::integer
  from public.listings l,
       jsonb_array_elements_text(coalesce(l.attributes -> 'images', '[]'::jsonb)) with ordinality as elem(img_url, ord)
  where not exists (
    select 1 from public.listing_images li where li.listing_id = l.id
  );
end $$;

notify pgrst, 'reload schema';
