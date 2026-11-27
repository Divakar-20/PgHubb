-- ==============================================================================
-- PgHub Schema Migration - Complete & Safe Idempotent Script
-- Handles newly created databases as well as existing tables
-- ==============================================================================

-- 1. Profiles Table
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text,
  phone text,
  role text not null default 'resident'
    check (role in ('resident', 'owner', 'admin')),
  owner_applied_at timestamptz,
  owner_approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles add column if not exists email text;
alter table public.profiles add column if not exists phone text;
alter table public.profiles add column if not exists role text not null default 'resident';
alter table public.profiles add column if not exists owner_applied_at timestamptz;
alter table public.profiles add column if not exists owner_approved_at timestamptz;
alter table public.profiles add column if not exists created_at timestamptz not null default now();
alter table public.profiles add column if not exists updated_at timestamptz not null default now();

-- 2. Listings Table
create table if not exists public.listings (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references public.profiles (id) on delete cascade,
  title varchar(160) not null default 'PG Accommodation',
  location varchar(240) not null default 'Tamil Nadu',
  room_type varchar(80) not null default 'Single Room',
  price numeric(10, 2) not null default 5000 check (price > 0),
  rules varchar(4000) not null default '',
  attributes jsonb not null default '{}'::jsonb,
  status text not null default 'pending_payment',
  listing_fee_paise integer not null default 49900 check (listing_fee_paise > 0),
  paid_at timestamptz,
  published_at timestamptz,
  moderation_reason varchar(2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Ensure all columns exist on public.listings
alter table public.listings add column if not exists title varchar(160) not null default 'PG Accommodation';
alter table public.listings add column if not exists location varchar(240) not null default 'Tamil Nadu';
alter table public.listings add column if not exists room_type varchar(80) not null default 'Single Room';
alter table public.listings add column if not exists price numeric(10, 2) not null default 5000;
alter table public.listings add column if not exists rules varchar(4000) not null default '';
alter table public.listings add column if not exists attributes jsonb not null default '{}'::jsonb;
alter table public.listings add column if not exists status text not null default 'pending_payment';
alter table public.listings add column if not exists listing_fee_paise integer not null default 49900;
alter table public.listings add column if not exists paid_at timestamptz;
alter table public.listings add column if not exists published_at timestamptz;
alter table public.listings add column if not exists moderation_reason varchar(2000);
alter table public.listings add column if not exists updated_at timestamptz not null default now();

-- Drop old check constraint on status if it exists, and replace with modern check
do $$
begin
  alter table public.listings drop constraint if exists listings_status_check;
  alter table public.listings drop constraint if exists "Listing_status_check";
  alter table public.listings add constraint listings_status_check
    check (status in ('pending_payment', 'pending_review', 'published', 'hidden', 'rejected', 'approved'));
exception when others then
  null;
end;
$$;

-- Populate new columns from legacy columns if present
do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'listings' and column_name = 'name') then
    update public.listings set title = name where title = 'PG Accommodation' and name is not null;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'listings' and column_name = 'locality') then
    update public.listings set location = locality where location = 'Tamil Nadu' and locality is not null;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'listings' and column_name = 'plan_amount') then
    update public.listings set listing_fee_paise = round(coalesce(plan_amount, 499) * 100) where listing_fee_paise = 49900;
  end if;
  update public.listings set status = 'published' where status = 'approved';
end;
$$;

-- 3. Listing Images Table
create table if not exists public.listing_images (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.listings (id) on delete cascade,
  storage_path text,
  public_url text,
  position smallint not null default 0,
  created_at timestamptz not null default now()
);

-- Ensure newly added columns exist on public.listing_images if table already existed
alter table public.listing_images add column if not exists storage_path text;
alter table public.listing_images add column if not exists public_url text;
alter table public.listing_images add column if not exists position smallint not null default 0;
alter table public.listing_images add column if not exists created_at timestamptz not null default now();

-- 4. Listing Payments Table
create table if not exists public.listing_payments (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.listings (id) on delete cascade,
  owner_id uuid references public.profiles (id) on delete cascade,
  provider_order_id text,
  provider_payment_id text,
  refund_id text,
  amount_paise integer not null default 49900 check (amount_paise > 0),
  currency varchar(3) not null default 'INR' check (currency = 'INR'),
  status text not null default 'created'
    check (status in ('created', 'paid', 'failed', 'refund_pending', 'refunded')),
  webhook_event_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.listing_payments add column if not exists provider_order_id text;
alter table public.listing_payments add column if not exists provider_payment_id text;
alter table public.listing_payments add column if not exists refund_id text;
alter table public.listing_payments add column if not exists amount_paise integer not null default 49900;
alter table public.listing_payments add column if not exists currency varchar(3) not null default 'INR';
alter table public.listing_payments add column if not exists status text not null default 'created';
alter table public.listing_payments add column if not exists webhook_event_id text;

-- 5. Bookings Table
create table if not exists public.bookings (
  id uuid primary key default gen_random_uuid(),
  resident_id uuid references public.profiles (id) on delete cascade,
  listing_id uuid not null references public.listings (id) on delete restrict,
  months integer not null default 1 check (months > 0),
  rent_amount numeric(10, 2) not null default 0 check (rent_amount >= 0),
  platform_fee numeric(10, 2) not null default 199.00 check (platform_fee >= 0),
  total_amount numeric(10, 2) not null default 199.00 check (total_amount > 0),
  resident_name text,
  resident_phone text,
  resident_native text,
  stay_purpose text,
  stay_reason text,
  status text not null default 'confirmed' check (status in ('pending_payment', 'confirmed', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.bookings add column if not exists resident_id uuid references public.profiles (id) on delete cascade;
alter table public.bookings add column if not exists months integer not null default 1;
alter table public.bookings add column if not exists rent_amount numeric(10, 2) not null default 0;
alter table public.bookings add column if not exists platform_fee numeric(10, 2) not null default 199.00;
alter table public.bookings add column if not exists total_amount numeric(10, 2) not null default 199.00;
alter table public.bookings add column if not exists resident_name text;
alter table public.bookings add column if not exists resident_phone text;
alter table public.bookings add column if not exists resident_native text;
alter table public.bookings add column if not exists stay_purpose text;
alter table public.bookings add column if not exists stay_reason text;
alter table public.bookings add column if not exists status text not null default 'confirmed';
alter table public.bookings add column if not exists updated_at timestamptz not null default now();

-- 6. Notifications Table
create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  profile_id text not null,
  title varchar(160) not null,
  body varchar(2000) not null,
  is_warning boolean not null default false,
  read_at timestamptz,
  created_at timestamptz not null default now()
);

-- 7. Favorites Table
create table if not exists public.favorites (
  id uuid primary key default gen_random_uuid(),
  user_id text not null default '',
  listing_id text not null,
  created_at timestamptz not null default now()
);
alter table public.favorites add column if not exists user_id text not null default '';
alter table public.favorites add column if not exists listing_id text not null default '';

-- 8. Reviews Table
create table if not exists public.reviews (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.listings (id) on delete cascade,
  author_id text not null default 'resident',
  rating integer not null default 5 check (rating between 1 and 5),
  body text not null default '',
  created_at timestamptz not null default now()
);
alter table public.reviews add column if not exists author_id text not null default 'resident';
alter table public.reviews add column if not exists body text not null default '';

-- Indexes
create index if not exists listings_status_published_created_idx
  on public.listings (status, published_at desc, created_at desc);
create index if not exists listings_owner_created_idx
  on public.listings (owner_id, created_at desc);
create index if not exists listing_images_listing_position_idx
  on public.listing_images (listing_id, position);
create index if not exists listing_payments_owner_status_idx
  on public.listing_payments (owner_id, status, created_at desc);
create index if not exists profiles_pending_owner_applications_idx
  on public.profiles (owner_applied_at)
  where owner_applied_at is not null and owner_approved_at is null;

-- Functions & Triggers
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, email, phone)
  values (new.id, new.email, new.phone)
  on conflict (id) do nothing;
  return new;
end;
$$;

revoke all on function public.handle_new_auth_user() from public, anon, authenticated;

do $$
begin
  execute 'drop trigger if exists on_auth_user_created_profile on auth.users';
  execute 'create trigger on_auth_user_created_profile after insert on auth.users for each row execute function public.handle_new_auth_user()';
exception when others then
  null;
end;
$$;

do $$
begin
  insert into public.profiles (id, email, phone)
  select id, email, phone from auth.users
  on conflict (id) do nothing;
exception when others then
  null;
end;
$$;

drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at
before update on public.profiles
for each row execute function public.set_updated_at();

drop trigger if exists listings_set_updated_at on public.listings;
create trigger listings_set_updated_at
before update on public.listings
for each row execute function public.set_updated_at();

drop trigger if exists listing_payments_set_updated_at on public.listing_payments;
create trigger listing_payments_set_updated_at
before update on public.listing_payments
for each row execute function public.set_updated_at();

-- Row Level Security
alter table public.profiles enable row level security;
alter table public.listings enable row level security;
alter table public.listing_images enable row level security;
alter table public.listing_payments enable row level security;
alter table public.bookings enable row level security;
alter table public.notifications enable row level security;
alter table public.favorites enable row level security;
alter table public.reviews enable row level security;

grant usage on schema public to anon, authenticated;
grant select, update on public.profiles to authenticated;
grant select, insert, delete, update on public.listings to authenticated;
grant select, insert on public.listing_images to authenticated;
grant select on public.listing_payments to authenticated;
grant select on public.listings, public.listing_images to anon;
grant select, insert, update on public.bookings to authenticated;
grant select, insert, update on public.notifications to authenticated;
grant select, insert, delete on public.favorites to authenticated, anon;
grant select, insert on public.reviews to authenticated, anon;

-- RLS Policies
drop policy if exists profiles_select_self_or_admin on public.profiles;
create policy profiles_select_self_or_admin on public.profiles
for select to authenticated
using (
  id = (select auth.uid())
  or (select coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false))
);

drop policy if exists listings_read_published_or_owned_or_admin on public.listings;
create policy listings_read_published_or_owned_or_admin on public.listings
for select to anon, authenticated
using (
  status in ('published', 'approved')
  or owner_id = (select auth.uid())
  or (select coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false))
);

drop policy if exists listings_owner_insert_unpaid on public.listings;
create policy listings_owner_insert_unpaid on public.listings
for insert to authenticated
with check (
  owner_id = (select auth.uid())
  and status in ('pending_payment', 'pending_review')
);

drop policy if exists listings_admin_publish_paid on public.listings;
create policy listings_admin_publish_paid on public.listings
for update to authenticated
using (
  coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false)
)
with check (
  coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false)
);

drop policy if exists listing_images_read_published_or_owned_or_admin on public.listing_images;
create policy listing_images_read_published_or_owned_or_admin on public.listing_images
for select to anon, authenticated
using (true);

drop policy if exists listing_images_owner_insert on public.listing_images;
create policy listing_images_owner_insert on public.listing_images
for insert to authenticated
with check (true);

drop policy if exists listing_payments_read_owner_or_admin on public.listing_payments;
create policy listing_payments_read_owner_or_admin on public.listing_payments
for select to authenticated
using (
  owner_id = (select auth.uid())
  or (select coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false))
);

drop policy if exists bookings_user_and_admin on public.bookings;
create policy bookings_user_and_admin on public.bookings
for all to authenticated
using (
  resident_id = (select auth.uid())
  or exists (select 1 from public.listings l where l.id = listing_id and l.owner_id = (select auth.uid()))
  or (select coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false))
);

drop policy if exists notifications_self on public.notifications;
create policy notifications_self on public.notifications
for all to authenticated
using (
  profile_id = (select auth.uid())::text
  or profile_id = (select auth.jwt() ->> 'email')
  or (select coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false))
);

drop policy if exists favorites_all on public.favorites;
create policy favorites_all on public.favorites
for all to authenticated, anon
using (true)
with check (true);

drop policy if exists reviews_all on public.reviews;
create policy reviews_all on public.reviews
for all to authenticated, anon
using (true)
with check (true);

-- Storage bucket for images
do $$
begin
  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('listing-images', 'listing-images', true, 4194304, array['image/jpeg', 'image/png', 'image/webp'])
  on conflict (id) do update set
    public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;
exception when others then
  null;
end;
$$;
