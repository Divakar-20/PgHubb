-- ==============================================================================
-- PgHub Launch Schema Extension: Complete Persistence & Fee Split Ledger
-- Safe, idempotent migration for fresh OR existing Supabase/Prisma databases.
-- ==============================================================================

-- 1. Profiles: store display name and account type cleanly
alter table public.profiles add column if not exists full_name text;
alter table public.profiles add column if not exists account_type text default 'resident';

-- 2. Listings: allow email owner tracking, Launch Offer plan details, and featured status
alter table public.listings alter column owner_id drop not null;
alter table public.listings add column if not exists owner_email text;
alter table public.listings add column if not exists owner_contact jsonb not null default '{}'::jsonb;
alter table public.listings add column if not exists listing_plan text default 'month_1';
alter table public.listings add column if not exists listing_duration_months integer default 1;
alter table public.listings add column if not exists feature_duration text default 'None';
alter table public.listings add column if not exists is_featured boolean not null default false;
alter table public.listings add column if not exists visible_on_portal boolean not null default false;
alter table public.listings add column if not exists listing_fee_label text;

create index if not exists listings_owner_email_idx on public.listings (owner_email, created_at desc);

-- 3. Bookings: support Launch Offer ₹49 platform fee vs PG owner room rent split + catalog IDs
alter table public.bookings alter column listing_id drop not null;
alter table public.bookings alter column resident_id drop not null;
alter table public.bookings add column if not exists booking_ref text;
alter table public.bookings add column if not exists resident_email text;
alter table public.bookings add column if not exists owner_email text;
alter table public.bookings add column if not exists listing_id_text text;
alter table public.bookings add column if not exists listing_title text;
alter table public.bookings add column if not exists room_type text;
alter table public.bookings add column if not exists platform_fee numeric(10, 2) not null default 49.00;
alter table public.bookings alter column platform_fee set default 49.00;
alter table public.bookings add column if not exists owner_payout_amount numeric(10, 2) not null default 0;
alter table public.bookings add column if not exists payment_id text;
alter table public.bookings add column if not exists razorpay_order_id text;
alter table public.bookings add column if not exists payout_status text not null default 'Allocated to PG Owner';

drop index if exists public.bookings_booking_ref_uidx;
create unique index if not exists bookings_booking_ref_uidx on public.bookings (booking_ref);
create index if not exists bookings_resident_email_idx on public.bookings (resident_email, created_at desc);
create index if not exists bookings_owner_email_idx on public.bookings (owner_email, created_at desc);

-- 4. Full Platform Payments Ledger (Owner Listing Plans + Resident Room Bookings & Split)
create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  tx_id text unique,
  booking_ref text,
  category text not null default 'resident',
  payer_email text not null default '',
  owner_email text,
  resident_name text,
  phone text,
  property_title text,
  room_type text,
  purpose text,
  room_fee_inr numeric(10, 2) not null default 0,
  platform_fee_inr numeric(10, 2) not null default 0,
  owner_payout_inr numeric(10, 2) not null default 0,
  total_amount_inr numeric(10, 2) not null default 0,
  method text,
  razorpay_payment_id text,
  razorpay_order_id text,
  status text not null default 'Success',
  payout_status text not null default 'Retained by PgHub',
  paid_date text,
  paid_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

-- Ensure all columns exist if public.payments already existed with an older schema
alter table public.payments add column if not exists tx_id text;
alter table public.payments add column if not exists booking_ref text;
alter table public.payments add column if not exists category text not null default 'resident';
alter table public.payments add column if not exists payer_email text not null default '';
alter table public.payments add column if not exists owner_email text;
alter table public.payments add column if not exists resident_name text;
alter table public.payments add column if not exists phone text;
alter table public.payments add column if not exists property_title text;
alter table public.payments add column if not exists room_type text;
alter table public.payments add column if not exists purpose text;
alter table public.payments add column if not exists room_fee_inr numeric(10, 2) not null default 0;
alter table public.payments add column if not exists platform_fee_inr numeric(10, 2) not null default 0;
alter table public.payments add column if not exists owner_payout_inr numeric(10, 2) not null default 0;
alter table public.payments add column if not exists total_amount_inr numeric(10, 2) not null default 0;
alter table public.payments add column if not exists method text;
alter table public.payments add column if not exists razorpay_payment_id text;
alter table public.payments add column if not exists razorpay_order_id text;
alter table public.payments add column if not exists status text not null default 'Success';
alter table public.payments add column if not exists payout_status text not null default 'Retained by PgHub';
alter table public.payments add column if not exists paid_date text;
alter table public.payments add column if not exists paid_at timestamptz not null default now();
alter table public.payments add column if not exists created_at timestamptz not null default now();

-- Relax legacy NOT NULL / check constraints on public.payments if table predated this schema
do $$
declare
  col text;
begin
  foreach col in array array['booking_id', 'amount', 'provider', 'user_id', 'currency', 'order_id', 'payment_id', 'payer_id'] loop
    if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'payments' and column_name = col) then
      execute format('alter table public.payments alter column %I drop not null', col);
    end if;
  end loop;
  alter table public.payments drop constraint if exists payments_category_check;
  alter table public.payments drop constraint if exists payments_status_check;
  alter table public.payments add constraint payments_category_check check (category in ('resident', 'owner'));
exception when others then
  null;
end;
$$;

drop index if exists public.payments_tx_id_uidx;
create unique index if not exists payments_tx_id_uidx on public.payments (tx_id);
create index if not exists payments_category_created_idx on public.payments (category, created_at desc);
create index if not exists payments_payer_created_idx on public.payments (payer_email, created_at desc);
create index if not exists payments_owner_created_idx on public.payments (owner_email, created_at desc);

-- 5. Platform Feedbacks (Resident Reviews & PG Owner Community Feedback)
create table if not exists public.platform_feedbacks (
  id uuid primary key default gen_random_uuid(),
  feedback_key text unique not null,
  feedback_type text not null default 'resident',
  author_name text not null default 'Member',
  author_email text,
  stay_label text,
  rating integer not null default 5,
  message text not null default '',
  review_date text not null default '',
  status text not null default 'Published',
  created_at timestamptz not null default now()
);

alter table public.platform_feedbacks add column if not exists feedback_key text;
alter table public.platform_feedbacks add column if not exists feedback_type text not null default 'resident';
alter table public.platform_feedbacks add column if not exists author_name text not null default 'Member';
alter table public.platform_feedbacks add column if not exists author_email text;
alter table public.platform_feedbacks add column if not exists stay_label text;
alter table public.platform_feedbacks add column if not exists rating integer not null default 5;
alter table public.platform_feedbacks add column if not exists message text not null default '';
alter table public.platform_feedbacks add column if not exists review_date text not null default '';
alter table public.platform_feedbacks add column if not exists status text not null default 'Published';
alter table public.platform_feedbacks add column if not exists created_at timestamptz not null default now();

drop index if exists public.platform_feedbacks_feedback_key_uidx;
create unique index if not exists platform_feedbacks_feedback_key_uidx on public.platform_feedbacks (feedback_key);
create index if not exists platform_feedbacks_type_status_idx on public.platform_feedbacks (feedback_type, status, created_at desc);

-- 6. User Favorites scoped by account email
create table if not exists public.user_favorites (
  id uuid primary key default gen_random_uuid(),
  account_email text,
  listing_id text,
  created_at timestamptz not null default now()
);

alter table public.user_favorites add column if not exists account_email text;
alter table public.user_favorites add column if not exists listing_id text;
alter table public.user_favorites add column if not exists created_at timestamptz not null default now();

drop index if exists public.user_favorites_account_listing_uidx;
create unique index if not exists user_favorites_account_listing_uidx on public.user_favorites (account_email, listing_id);
create index if not exists user_favorites_email_idx on public.user_favorites (account_email);

-- 7. Notifications additions for email targeting & read sync
alter table public.notifications add column if not exists notif_key text;
alter table public.notifications add column if not exists recipient_email text;
alter table public.notifications add column if not exists notif_date text;
alter table public.notifications add column if not exists is_read boolean not null default false;
alter table public.notifications add column if not exists is_warning boolean not null default false;
alter table public.notifications add column if not exists read_at timestamptz;

do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'notifications' and column_name = 'profile_id' and data_type = 'uuid'
  ) then
    alter table public.notifications drop constraint if exists notifications_profile_id_fkey;
    alter table public.notifications alter column profile_id drop not null;
    alter table public.notifications alter column profile_id type text using profile_id::text;
  end if;
exception when others then
  null;
end;
$$;

drop index if exists public.notifications_notif_key_uidx;
create unique index if not exists notifications_notif_key_uidx on public.notifications (notif_key);
create index if not exists notifications_recipient_email_idx on public.notifications (recipient_email, created_at desc);

-- Enable RLS & safe policies
alter table public.payments enable row level security;
alter table public.platform_feedbacks enable row level security;
alter table public.user_favorites enable row level security;

drop policy if exists payments_read_scoped on public.payments;
create policy payments_read_scoped on public.payments
for select to authenticated
using (
  lower(coalesce(payer_email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
  or lower(coalesce(owner_email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
  or (select coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false))
);

drop policy if exists platform_feedbacks_read_published on public.platform_feedbacks;
create policy platform_feedbacks_read_published on public.platform_feedbacks
for select to anon, authenticated
using (
  status = 'Published'
  or (select coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false))
);

drop policy if exists platform_feedbacks_insert_auth on public.platform_feedbacks;
create policy platform_feedbacks_insert_auth on public.platform_feedbacks
for insert to anon, authenticated
with check (status = 'Pending');

drop policy if exists user_favorites_self on public.user_favorites;
create policy user_favorites_self on public.user_favorites
for all to authenticated
using (lower(coalesce(account_email, '')) = lower(coalesce(auth.jwt() ->> 'email', '')))
with check (lower(coalesce(account_email, '')) = lower(coalesce(auth.jwt() ->> 'email', '')));

-- Harden bookings, notifications, legacy favorites & reviews so writes go through verified server functions
drop policy if exists bookings_user_and_admin on public.bookings;
create policy bookings_user_and_admin on public.bookings
for select to authenticated
using (
  resident_id = (select auth.uid())
  or lower(coalesce(resident_email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
  or lower(coalesce(owner_email, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
  or exists (select 1 from public.listings l where l.id = listing_id and l.owner_id = (select auth.uid()))
  or (select coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false))
);

drop policy if exists notifications_self on public.notifications;
create policy notifications_self on public.notifications
for select to authenticated
using (
  profile_id = (select auth.uid())::text
  or lower(coalesce(recipient_email, profile_id, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
  or (select coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false))
);

drop policy if exists notifications_self_update_read on public.notifications;
create policy notifications_self_update_read on public.notifications
for update to authenticated
using (
  profile_id = (select auth.uid())::text
  or lower(coalesce(recipient_email, profile_id, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
)
with check (
  profile_id = (select auth.uid())::text
  or lower(coalesce(recipient_email, profile_id, '')) = lower(coalesce(auth.jwt() ->> 'email', ''))
);

drop policy if exists listing_images_owner_insert on public.listing_images;
create policy listing_images_owner_insert on public.listing_images
for insert to authenticated
with check (
  exists (
    select 1 from public.listings l
    where l.id = listing_id and l.owner_id = (select auth.uid())
  )
);

drop policy if exists favorites_all on public.favorites;
drop policy if exists reviews_all on public.reviews;

-- 8. Clean up retired/removed demo listings so Admin matches live catalog
do $$
declare
  retired_ids uuid[] := array[
    '20000000-0000-4000-8000-000000000003'::uuid,
    '20000000-0000-4000-8000-000000000004'::uuid,
    '20000000-0000-4000-8000-000000000005'::uuid,
    '20000000-0000-4000-8000-000000000006'::uuid,
    '20000000-0000-4000-8000-000000000007'::uuid,
    '20000000-0000-4000-8000-000000000008'::uuid,
    '20000000-0000-4000-8000-000000000009'::uuid,
    '20000000-0000-4000-8000-000000000010'::uuid,
    '20000000-0000-4000-8000-000000000011'::uuid,
    '20000000-0000-4000-8000-000000000012'::uuid
  ];
  retired_titles text[] := array[
    'greenfield ladies hostel',
    'the courtyard co-living',
    'maple house student living',
    'palm grove women''s residence',
    'skyline premium boys pg',
    'lotus valley mixed pg',
    'horizon co-living suites',
    'tranquil nook student hostel',
    'regency ladies pg',
    'the heritage boys hostel'
  ];
begin
  update public.bookings
  set listing_id = null
  where listing_id in (
    select id from public.listings
    where id = any(retired_ids) or lower(trim(title)) = any(retired_titles)
  );

  delete from public.listings
  where id = any(retired_ids) or lower(trim(title)) = any(retired_titles);
exception when others then
  null;
end;
$$;
