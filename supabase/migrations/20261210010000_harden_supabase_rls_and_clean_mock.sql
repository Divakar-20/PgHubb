-- ==============================================================================
-- PgHub Production Data Protection, Strict RLS Hardening & Sample Mock Cleanup
-- ==============================================================================

-- 1. Drop legacy overly-permissive public policies so no private rows leak
drop policy if exists "public insert bookings" on public.bookings;
drop policy if exists "public read bookings" on public.bookings;
drop policy if exists bookings_user_and_admin on public.bookings;

drop policy if exists "public insert listings" on public.listings;
drop policy if exists "public read listings" on public.listings;
drop policy if exists "public update listings" on public.listings;
drop policy if exists listings_read_published_or_owned_or_admin on public.listings;
drop policy if exists listings_owner_insert_unpaid on public.listings;
drop policy if exists listings_owner_update_own on public.listings;
drop policy if exists listings_admin_publish_paid on public.listings;

drop policy if exists "public insert images" on public.listing_images;
drop policy if exists "public read images" on public.listing_images;
drop policy if exists listing_images_read_published_or_owned_or_admin on public.listing_images;
drop policy if exists listing_images_owner_insert on public.listing_images;
drop policy if exists listing_images_owner_delete on public.listing_images;

drop policy if exists "public insert payments" on public.payments;
drop policy if exists "public read payments" on public.payments;
drop policy if exists payments_read_scoped on public.payments;

drop policy if exists notifications_self on public.notifications;
drop policy if exists notifications_self_update_read on public.notifications;

drop policy if exists profiles_select_self_or_admin on public.profiles;
drop policy if exists profiles_self_update on public.profiles;

drop policy if exists owners_self_select on public.owners;
drop policy if exists owners_self_upsert on public.owners;

-- 2. Strict RLS policies on every table

-- PROFILES: users read & update own profile (never self-escalate to admin); admins read all
create policy profiles_select_self_or_admin on public.profiles
for select to authenticated
using (
  id = (select auth.uid())
  or lower(coalesce(email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  or coalesce((((select auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin'), false)
);

create policy profiles_self_update on public.profiles
for update to authenticated
using (
  id = (select auth.uid())
)
with check (
  id = (select auth.uid())
  and role in ('resident', 'owner')
  and coalesce(account_type, 'resident') in ('resident', 'owner')
);

-- OWNERS: self select/insert/update by profile_id or verified JWT email; admins read all
create policy owners_self_select on public.owners
for select to authenticated
using (
  profile_id = (select auth.uid())
  or id = (select auth.uid())
  or lower(coalesce(email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  or coalesce((((select auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin'), false)
);

create policy owners_self_upsert on public.owners
for all to authenticated
using (
  profile_id = (select auth.uid())
  or id = (select auth.uid())
  or lower(coalesce(email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
)
with check (
  profile_id = (select auth.uid())
  or id = (select auth.uid())
  or lower(coalesce(email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
);

-- LISTINGS: public only reads approved & visible listings; owners read/submit/edit own (always pending_review); admin manages all
create policy listings_read_published_or_owned_or_admin on public.listings
for select to anon, authenticated
using (
  (visible_on_portal = true and status in ('published', 'approved'))
  or owner_id = (select auth.uid())
  or pg_owner_id = (select auth.uid())
  or lower(coalesce(owner_email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  or coalesce((((select auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin'), false)
);

create policy listings_owner_insert_unpaid on public.listings
for insert to authenticated
with check (
  (
    owner_id = (select auth.uid())
    or pg_owner_id = (select auth.uid())
    or lower(coalesce(owner_email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  )
  and status in ('pending_payment', 'pending_review')
  and coalesce(visible_on_portal, false) = false
);

create policy listings_owner_update_own on public.listings
for update to authenticated
using (
  owner_id = (select auth.uid())
  or pg_owner_id = (select auth.uid())
  or lower(coalesce(owner_email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
)
with check (
  (
    owner_id = (select auth.uid())
    or pg_owner_id = (select auth.uid())
    or lower(coalesce(owner_email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  )
  and status in ('pending_payment', 'pending_review')
  and coalesce(visible_on_portal, false) = false
);

create policy listings_admin_publish_paid on public.listings
for update to authenticated
using (
  coalesce((((select auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin'), false)
)
with check (
  coalesce((((select auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin'), false)
);

-- LISTING IMAGES: strictly inherit visibility & ownership from parent listing
create policy listing_images_read_published_or_owned_or_admin on public.listing_images
for select to anon, authenticated
using (
  exists (
    select 1 from public.listings l
    where l.id = listing_images.listing_id
      and (
        (l.visible_on_portal = true and l.status in ('published', 'approved'))
        or l.owner_id = (select auth.uid())
        or l.pg_owner_id = (select auth.uid())
        or lower(coalesce(l.owner_email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
        or coalesce((((select auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin'), false)
      )
  )
);

create policy listing_images_owner_insert on public.listing_images
for insert to authenticated
with check (
  exists (
    select 1 from public.listings l
    where l.id = listing_images.listing_id
      and (
        l.owner_id = (select auth.uid())
        or l.pg_owner_id = (select auth.uid())
        or lower(coalesce(l.owner_email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
      )
  )
);

create policy listing_images_owner_delete on public.listing_images
for delete to authenticated
using (
  exists (
    select 1 from public.listings l
    where l.id = listing_images.listing_id
      and (
        l.owner_id = (select auth.uid())
        or l.pg_owner_id = (select auth.uid())
        or lower(coalesce(l.owner_email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
      )
  )
);

-- BOOKINGS: no anon access; scoped strictly to resident, property owner, or admin
create policy bookings_user_and_admin on public.bookings
for select to authenticated
using (
  resident_id = (select auth.uid())
  or pg_owner_id = (select auth.uid())
  or lower(coalesce(resident_email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  or lower(coalesce(owner_email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  or exists (
    select 1 from public.listings l
    where l.id = bookings.listing_id
      and (l.owner_id = (select auth.uid()) or l.pg_owner_id = (select auth.uid()))
  )
  or coalesce((((select auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin'), false)
);

-- PAYMENTS: no anon access; scoped strictly to payer, property owner, or admin
create policy payments_read_scoped on public.payments
for select to authenticated
using (
  pg_owner_id = (select auth.uid())
  or lower(coalesce(payer_email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  or lower(coalesce(owner_email, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  or coalesce((((select auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin'), false)
);

-- NOTIFICATIONS: recipient reads/marks read own notifications (admin alerts withheld from non-admins)
create policy notifications_self on public.notifications
for select to authenticated
using (
  coalesce((((select auth.jwt()) -> 'app_metadata' ->> 'role') = 'admin'), false)
  or (
    coalesce(notif_key, '') not like 'notif_adm_%'
    and (
      profile_id = ((select auth.uid())::text)
      or lower(coalesce(recipient_email, profile_id, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
    )
  )
);

create policy notifications_self_update_read on public.notifications
for update to authenticated
using (
  coalesce(notif_key, '') not like 'notif_adm_%'
  and (
    profile_id = ((select auth.uid())::text)
    or lower(coalesce(recipient_email, profile_id, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  )
)
with check (
  coalesce(notif_key, '') not like 'notif_adm_%'
  and (
    profile_id = ((select auth.uid())::text)
    or lower(coalesce(recipient_email, profile_id, '')) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  )
);

-- 3. Helpful performance indexes for per-email lookups & portal queries
create index if not exists listings_visible_status_idx on public.listings (visible_on_portal, status, created_at desc);
create index if not exists listings_owner_email_lower_idx on public.listings (lower(owner_email), created_at desc);
create index if not exists bookings_resident_email_lower_idx on public.bookings (lower(resident_email), created_at desc);
create index if not exists bookings_owner_email_lower_idx on public.bookings (lower(owner_email), created_at desc);
create index if not exists payments_payer_email_lower_idx on public.payments (lower(payer_email), created_at desc);
create index if not exists payments_owner_email_lower_idx on public.payments (lower(owner_email), created_at desc);
create index if not exists notifications_recipient_lower_idx on public.notifications (lower(recipient_email), is_read, created_at desc);

-- 4. Keep auth.users -> public.profiles synced with email, phone & full_name
create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  insert into public.profiles (id, email, phone, full_name, role, account_type)
  values (
    new.id,
    lower(trim(new.email)),
    nullif(trim(new.phone), ''),
    nullif(trim(coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name', '')), ''),
    'resident',
    'resident'
  )
  on conflict (id) do update
    set email = coalesce(public.profiles.email, excluded.email),
        phone = coalesce(public.profiles.phone, excluded.phone),
        full_name = coalesce(public.profiles.full_name, excluded.full_name),
        updated_at = now();
  return new;
end;
$$;

update public.profiles p
   set email = lower(trim(u.email)),
       full_name = coalesce(
         nullif(trim(p.full_name), ''),
         nullif(trim(coalesce(u.raw_user_meta_data ->> 'full_name', u.raw_user_meta_data ->> 'name', '')), '')
       ),
       updated_at = now()
  from auth.users u
 where u.id = p.id
   and (p.full_name is null or trim(p.full_name) = '' or p.email is null);

-- 5. Remove sample/mock listings, orphaned mock favorites, & stale test notifications from Supabase
delete from public.listing_images
 where listing_id in (
   select id from public.listings
    where lower(trim(coalesce(title, name, ''))) in (
      'st. john''s executive stay',
      'urban nest luxury pg',
      'marina bay co-living residency'
    )
 );

delete from public.listings
 where lower(trim(coalesce(title, name, ''))) in (
   'st. john''s executive stay',
   'urban nest luxury pg',
   'marina bay co-living residency'
 );

delete from public.user_favorites
 where listing_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or not exists (
      select 1 from public.listings l where l.id::text = public.user_favorites.listing_id
    );

delete from public.notifications
 where title ilike '%St. John''s Executive Stay%'
    or title ilike '%Urban Nest Luxury PG%'
    or title ilike '%Live Check Residency%'
    or title ~* '(^|["\s])DG(["\s:]|$)';

update public.owners o
   set total_listings = (
     select count(*) from public.listings l
      where l.pg_owner_id = o.id or l.owner_id = o.id or lower(trim(coalesce(l.owner_email, ''))) = lower(trim(coalesce(o.email, '')))
   ),
       updated_at = now();

notify pgrst, 'reload schema';
