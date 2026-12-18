-- Revoke & remove unused legacy prototype RPC functions flagged by Supabase Security Advisor
drop function if exists public.admin_list_owners();
drop function if exists public.login_admin(text, text);
drop function if exists public.login_owner(text, text);
drop function if exists public.rpc_admin_login(text, text);
drop function if exists public.rpc_owner_login(text, text);
drop function if exists public.rpc_owner_signup(text, text, text, text);
drop function if exists public.signup_owner(text, text, text, text);
drop function if exists public.update_owner_profile(uuid, text, text);

notify pgrst, 'reload schema';
