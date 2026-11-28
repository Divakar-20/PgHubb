import { supabase, supabaseConfigured } from "./supabase.js";

    const RAZORPAY_PAYMENT_PAGE_URL = 'https://rzp.io/rzp/tdy5DLW';
    window.RAZORPAY_PAYMENT_PAGE_URL = RAZORPAY_PAYMENT_PAGE_URL;
    const SUPABASE_CONFIG = {
  url: window.PGHUB_SUPABASE_URL || import.meta.env.VITE_SUPABASE_URL || '',
  anonKey: window.PGHUB_SUPABASE_ANON_KEY || import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || ''
};
    const ALLOW_LOCAL_PERSISTENCE = true;
    const supabaseClient = SUPABASE_CONFIG.url && SUPABASE_CONFIG.anonKey && window.supabase?.createClient
      ? window.supabase.createClient(SUPABASE_CONFIG.url, SUPABASE_CONFIG.anonKey, {
          auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
        })
      : null;

    function isSupabaseConfigured() {
      return Boolean(supabaseClient);
    }

    async function loadAuthProviderAvailability() {
      const emailButton = document.getElementById('auth-send-code');
      const googleButton = document.getElementById('auth-google-button');
      if (emailButton) emailButton.disabled = false;
      if (googleButton) googleButton.disabled = false;

      if (!isSupabaseConfigured()) {
        console.info('Supabase auth client not initialized.');
        return;
      }

      try {
        const response = await fetch(`${SUPABASE_CONFIG.url}/auth/v1/settings`, {
          headers: { apikey: SUPABASE_CONFIG.anonKey },
          signal: AbortSignal.timeout(6000)
        });
        if (!response.ok) return;
        const settings = await response.json();
        const providers = settings.external || {};
        if (emailButton && typeof providers.email === 'boolean') emailButton.disabled = !providers.email;
        if (googleButton && typeof providers.google === 'boolean') googleButton.disabled = !providers.google;
      } catch (error) {
        console.info('Supabase background connectivity check deferred:', error.message);
      }
    }

    async function loadNotificationsFromApi() {
      if (!state.supabaseSession?.access_token || !isUserLoggedIn()) return;
      try {
        const resp = await apiRequest('/api/notifications');
        const notifications = Array.isArray(resp?.notifications) ? resp.notifications : [];
        const currentIdentity = getAccountIdentity(state.currentUser);
        if (notifications.length > 0 && currentIdentity) {
          const existing = Array.isArray(state.notifications) ? state.notifications : [];
          const existingIds = new Set(existing.map(item => String(item.id)));
          const mapped = notifications.map(notification => ({
            id: notification.id,
            recipient: currentIdentity,
            title: notification.title,
            msg: notification.body,
            date: new Date(notification.createdAt).toLocaleString(),
            readAt: notification.readAt,
            read: Boolean(notification.readAt),
            isWarning: (notification.title || '').toLowerCase().includes('listing hidden')
          })).filter(item => !existingIds.has(String(item.id)));
          if (mapped.length > 0) {
            state.notifications = [...mapped, ...existing];
            saveState();
          }
          updateNotificationsUI();
        }
        if (!document.getElementById('modal-notifications')?.classList.contains('hidden')) {
          renderNotificationsModal();
        }
      } catch (error) {
        console.info('PgHub notifications deferred:', error.message);
      }
    }

    async function syncDb(action, payload = null, method = 'POST') {
      try {
        const url = method === 'GET'
          ? `/api/db-sync?action=${encodeURIComponent(action)}`
          : '/api/db-sync';
        const headers = {};
        if (method === 'POST') headers['Content-Type'] = 'application/json';

        let token = state.supabaseSession?.access_token || null;
        if (!token && isSupabaseConfigured() && typeof supabaseClient?.auth?.getSession === 'function') {
          try {
            const { data } = await supabaseClient.auth.getSession();
            if (data?.session?.access_token) {
              state.supabaseSession = data.session;
              token = data.session.access_token;
            }
          } catch (_) {}
        }
        if (token) {
          headers['Authorization'] = `Bearer ${token}`;
        }

        const enrichedPayload = payload && typeof payload === 'object' ? { ...payload } : {};
        if (state.currentUser?.adminToken) {
          headers['X-Admin-Token'] = state.currentUser.adminToken;
          if (!enrichedPayload.adminToken) enrichedPayload.adminToken = state.currentUser.adminToken;
          if (!enrichedPayload.adminEmail) enrichedPayload.adminEmail = getAccountIdentity(state.currentUser);
        }

        const resp = await fetch(url, {
          method,
          headers: Object.keys(headers).length > 0 ? headers : undefined,
          body: method === 'POST' ? JSON.stringify({ action, ...enrichedPayload }) : undefined,
          signal: AbortSignal.timeout(8000)
        });
        if (!resp.ok) return null;
        return await resp.json().catch(() => null);
      } catch (err) {
        console.info('PgHub Supabase sync fallback:', err?.message || action);
        return null;
      }
    }

    function mapDbBookingToUi(dbB) {
      const matchedPg = (state?.pgs || []).find(p =>
        String(p.id) === String(dbB.listing_id || dbB.listing_id_text || '') ||
        String(p.title || '').toLowerCase().trim() === String(dbB.listing_title || '').toLowerCase().trim()
      );
      const rentAmt = Number(dbB.rent_amount ?? matchedPg?.price ?? 8000);
      const platformFee = Number(dbB.platform_fee ?? 0);
      const totalPaid = Number(dbB.total_amount ?? (rentAmt + platformFee));
      const ownerEmail = String(dbB.owner_email || matchedPg?.ownerId || 'DarkGenisisApex@gmail.com').toLowerCase().trim();
      const residentEmail = String(dbB.resident_email || '').toLowerCase().trim();
      return {
        pg: matchedPg || {
          id: dbB.listing_id || dbB.listing_id_text || dbB.booking_ref,
          title: dbB.listing_title || 'PG Accommodation',
          roomType: dbB.room_type || 'Single Room',
          price: rentAmt,
          ownerId: ownerEmail,
          location: 'Tamil Nadu',
          imgs: ['https://images.unsplash.com/photo-1555854877-bab0e564b8d5?auto=format&fit=crop&w=600&q=80']
        },
        months: Number(dbB.months || 1),
        rentAmount: rentAmt,
        platformFee,
        ownerPayoutAmount: Number(dbB.owner_payout_amount ?? rentAmt),
        amountPaid: totalPaid,
        bookingId: dbB.booking_ref || String(dbB.id),
        paymentId: dbB.payment_id || '',
        razorpayOrderId: dbB.razorpay_order_id || null,
        date: String(dbB.created_at || new Date().toISOString()).split('T')[0],
        accountEmail: residentEmail,
        ownerId: ownerEmail,
        status: dbB.status || 'confirmed',
        payoutStatus: dbB.payout_status || 'Allocated to PG Owner',
        resident: {
          name: dbB.resident_name || residentEmail.split('@')[0] || 'Resident',
          phone: dbB.resident_phone || '',
          nativePlace: dbB.resident_native || '',
          purpose: dbB.stay_purpose || '',
          reason: dbB.stay_reason || '',
          email: residentEmail
        }
      };
    }

    function mapDbPaymentToUi(dbP) {
      const roomFee = Number(dbP.room_fee_inr || 0);
      const platformFee = Number(dbP.platform_fee_inr || 0);
      const totalAmt = Number(dbP.total_amount_inr || (roomFee + platformFee));
      return {
        id: dbP.tx_id || String(dbP.id),
        bookingRef: dbP.booking_ref || null,
        category: dbP.category || 'resident',
        payer: dbP.payer_email || '',
        ownerEmail: dbP.owner_email || '',
        residentName: dbP.resident_name || null,
        phone: dbP.phone || null,
        property: dbP.property_title || 'PG Accommodation',
        roomType: dbP.room_type || 'Single Room',
        type: dbP.purpose || 'PgHub Transaction',
        roomFee,
        platformFee,
        ownerPayout: Number(dbP.owner_payout_inr ?? roomFee),
        amountNum: totalAmt,
        amount: `₹${totalAmt.toLocaleString('en-IN')}`,
        method: dbP.method || 'Razorpay Verified Checkout',
        rzpId: dbP.razorpay_payment_id || dbP.tx_id,
        razorpayOrderId: dbP.razorpay_order_id || null,
        status: dbP.status || 'Success',
        payoutStatus: dbP.payout_status || '',
        date: dbP.paid_date || String(dbP.created_at || new Date().toISOString()).split('T')[0]
      };
    }

    function mapDbFeedbackToUi(dbF) {
      return {
        id: dbF.feedback_key || String(dbF.id),
        name: dbF.author_name || 'Member',
        owner: dbF.author_email || dbF.author_name || '',
        email: dbF.author_email || '',
        stay: dbF.stay_label || 'Verified Resident Stay',
        rating: Number(dbF.rating || 5),
        msg: dbF.message || '',
        date: dbF.review_date || String(dbF.created_at || new Date().toISOString()).split('T')[0],
        status: dbF.status || 'Published'
      };
    }

    function mapDbNotificationToUi(dbN) {
      return {
        id: dbN.notif_key ? dbN.notif_key.replace(/^notif_/, '') : String(dbN.id),
        notifKey: dbN.notif_key || String(dbN.id),
        recipient: String(dbN.recipient_email || dbN.profile_id || '').toLowerCase().trim(),
        title: dbN.title || 'Notification',
        msg: dbN.body || '',
        isWarning: Boolean(dbN.is_warning),
        read: Boolean(dbN.is_read),
        readAt: dbN.read_at || null,
        date: dbN.notif_date || String(dbN.created_at || new Date().toISOString()).split('T')[0]
      };
    }

    let accountSyncInFlight = false;
    async function syncAccountStateFromDb(targetUser) {
      const user = targetUser || state.currentUser;
      const identity = getAccountIdentity(user);
      if (!identity || isDefaultGuestIdentity(identity) || user?.role === 'admin' || accountSyncInFlight) return;
      accountSyncInFlight = true;
      try {
        const res = await syncDb('account_state', { email: identity });
        if (!res || !res.ok) return;

        if (Array.isArray(res.favorites) && res.favorites.length > 0) {
          const mergedFavs = new Set([...(state.favs || []).map(String), ...res.favorites.map(String)]);
          state.favs = Array.from(mergedFavs);
        }

        if (Array.isArray(res.bookings) && res.bookings.length > 0) {
          const mappedBookings = res.bookings.map(mapDbBookingToUi);
          const existing = Array.isArray(state.allBookings) ? state.allBookings : [];
          const seen = new Set(mappedBookings.map(b => String(b.bookingId)));
          state.allBookings = [...mappedBookings, ...existing.filter(b => !seen.has(String(b.bookingId)))];
          const confirmedMine = mappedBookings.find(b => b.status === 'confirmed' || !b.status) || mappedBookings[0];
          if (confirmedMine && user?.role !== 'owner') {
            state.activeBooking = confirmedMine;
          }
        }

        if (Array.isArray(res.ownerListings) && res.ownerListings.length > 0) {
          const mappedOwnerPgs = res.ownerListings.filter(item => !isRetiredListing(item)).map(mapSupabaseListing);
          const localOwnerPgs = (state.ownerListings || []).filter(l => !mappedOwnerPgs.some(m => String(m.id) === String(l.id)));
          state.ownerListings = [...mappedOwnerPgs, ...localOwnerPgs];
          const globalSeen = new Set(mappedOwnerPgs.map(m => String(m.id)));
          state.pgs = [...mappedOwnerPgs, ...(state.pgs || []).filter(p => !globalSeen.has(String(p.id)))];
        }

        if (Array.isArray(res.ownerBookings)) {
          const mappedOwnerBookings = res.ownerBookings.map(mapDbBookingToUi);
          state.ownerBookings = mappedOwnerBookings;
          const existingAll = Array.isArray(state.allBookings) ? state.allBookings : [];
          const seenAll = new Set(existingAll.map(b => String(b.bookingId)));
          mappedOwnerBookings.forEach(ob => {
            if (!seenAll.has(String(ob.bookingId))) existingAll.push(ob);
          });
          state.allBookings = existingAll;
        }

        if (Array.isArray(res.notifications) && res.notifications.length > 0) {
          const mappedNotifs = res.notifications.map(mapDbNotificationToUi);
          const existingNotifs = Array.isArray(state.notifications) ? state.notifications : [];
          const seenNotifs = new Set(mappedNotifs.map(n => String(n.notifKey || `notif_${n.id}`)));
          state.notifications = [
            ...mappedNotifs,
            ...existingNotifs.filter(n => !seenNotifs.has(String(n.notifKey || `notif_${n.id}`)))
          ];
        }

        saveState();
        renderBookingBillBanner();
        updateNotificationsUI();
        if (state.currentUser?.role === 'owner') renderOwnerDashboard();
        else if (state.currentUser?.role === 'user') {
          renderUserPortal();
          renderFavourites();
        }
      } finally {
        accountSyncInFlight = false;
      }
    }

    let adminSyncInFlight = false;
    async function loadAdminStateFromDb() {
      if (!isAuthenticated('admin') || adminSyncInFlight) return false;
      adminSyncInFlight = true;
      try {
        const res = await syncDb('admin_state', { adminEmail: getAccountIdentity(state.currentUser) });
        if (!res || !res.ok) return false;

        if (Array.isArray(res.listings)) {
          const dbListings = res.listings.filter(item => !isRetiredListing(item)).map(mapSupabaseListing);
          const existingIds = new Set(dbListings.map(l => String(l.id)));
          const existingTitles = new Set(dbListings.map(l => String(l.title || '').toLowerCase().trim()));
          const fallbackToAdd = INITIAL_LISTINGS.filter(d =>
            !existingIds.has(String(d.id)) && !existingTitles.has(String(d.title || '').toLowerCase().trim())
          );
          state.pgs = dedupeListings([...dbListings, ...fallbackToAdd]);
        }

        if (Array.isArray(res.bookings)) {
          const mappedBookings = res.bookings.map(mapDbBookingToUi);
          const seenBk = new Set(mappedBookings.map(b => String(b.bookingId)));
          const localOnly = (state.allBookings || []).filter(b => !seenBk.has(String(b.bookingId)));
          state.allBookings = [...mappedBookings, ...localOnly];
        }

        if (Array.isArray(res.payments)) {
          const mappedPayments = res.payments.map(mapDbPaymentToUi);
          const seenPay = new Set(mappedPayments.map(p => String(p.id)));
          const localPay = (state.payments || []).filter(p => !seenPay.has(String(p.id)));
          state.payments = [...mappedPayments, ...localPay];
        }

        if (Array.isArray(res.feedbacks) && res.feedbacks.length > 0) {
          const resFbs = res.feedbacks.filter(f => f.feedback_type === 'resident').map(mapDbFeedbackToUi);
          const ownFbs = res.feedbacks.filter(f => f.feedback_type === 'owner').map(mapDbFeedbackToUi);
          if (resFbs.length > 0) {
            const seenRes = new Set(resFbs.map(f => String(f.id)));
            state.feedbacks = [...resFbs, ...(state.feedbacks || []).filter(f => !seenRes.has(String(f.id)))];
          }
          if (ownFbs.length > 0) {
            const seenOwn = new Set(ownFbs.map(f => String(f.id)));
            state.ownerFeedbacks = [...ownFbs, ...(state.ownerFeedbacks || []).filter(f => !seenOwn.has(String(f.id)))];
          }
        }

        if (Array.isArray(res.notifications) && res.notifications.length > 0) {
          const mappedNotifs = res.notifications.map(mapDbNotificationToUi);
          const seenNotifs = new Set(mappedNotifs.map(n => String(n.notifKey || `notif_${n.id}`)));
          state.notifications = [
            ...mappedNotifs,
            ...(state.notifications || []).filter(n => !seenNotifs.has(String(n.notifKey || `notif_${n.id}`)))
          ];
        }

        if (Array.isArray(res.profiles)) {
          state.adminProfiles = res.profiles;
        }

        saveState();
        renderAdminPgs();
        renderAdminBookings();
        renderAdminPayments();
        renderAdminFeedbacks();
        renderAdminNotifications();
        updateNotificationsUI();
        void loadAdminOwnerApplications();
        return true;
      } finally {
        adminSyncInFlight = false;
      }
    }

    async function getAccessToken() {
      if (!isSupabaseConfigured()) return null;
      const { data, error } = await supabaseClient.auth.getSession();
      if (error) throw error;
      state.supabaseSession = data.session || null;
      return state.supabaseSession?.access_token || null;
    }

    async function apiRequest(path, { method = 'GET', body, auth = true } = {}) {
      const headers = {};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (auth) {
        const token = await getAccessToken();
        if (!token) throw new Error('Sign in to your PgHub account to continue.');
        headers.Authorization = `Bearer ${token}`;
      }
      const response = await fetch(path, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'The request could not be completed.');
      return payload;
    }

    function normalizePortalRole(role) {
      const normalized = String(role || '').trim().toLowerCase();
      if (normalized === 'admin') return 'admin';
      if (normalized === 'owner') return 'owner';
      return 'user';
    }

    async function resolveAuthenticatedRole(fallbackRole = 'user') {
      const oauthIntent = sessionStorage.getItem('pghub_oauth_intended_role') || localStorage.getItem('pghub_oauth_intended_role');
      if (oauthIntent === 'owner' || fallbackRole === 'owner' || state.currentUser?.role === 'owner') {
        return 'owner';
      }
      if (state.currentUser?.role === 'admin' && state.currentUser?.adminToken) {
        return 'admin';
      }
      if (state.supabaseSession?.user?.app_metadata?.role === 'admin') {
        return 'admin';
      }
      if (isSupabaseConfigured() && state.supabaseSession?.user?.id) {
        try {
          const { data: prof } = await supabaseClient.from('profiles').select('role').eq('id', state.supabaseSession.user.id).single();
          if (prof?.role) return normalizePortalRole(prof.role);
        } catch (_) {}
      }
      if (!state.supabaseSession?.access_token) return normalizePortalRole(fallbackRole);
      try {
        const { user } = await apiRequest('/api/me');
        return normalizePortalRole(user.role || fallbackRole);
      } catch (error) {
        return normalizePortalRole(fallbackRole);
      }
    }

    const RETIRED_LISTING_IDS = new Set(
      Array.from({ length: 18 }, (_, i) => `20000000-0000-4000-8000-${String(i + 3).padStart(12, '0')}`)
    );
    const RETIRED_LISTING_TITLES = new Set([
      'greenfield ladies hostel',
      'the courtyard co-living',
      'maple house student living',
      "palm grove women's residence",
      'skyline premium boys pg',
      'lotus valley mixed pg',
      'horizon co-living suites',
      'tranquil nook student hostel',
      'regency ladies pg',
      'the heritage boys hostel'
    ]);

    function isRetiredListing(item) {
      const idStr = String(item?.id || '').trim();
      const titleStr = String(item?.title || '').toLowerCase().trim();
      const numId = Number(idStr);
      if (idStr === 'mock-pg-1' || idStr === 'mock-pg-2' || item?.isDemoMock) return true;
      if (RETIRED_LISTING_IDS.has(idStr)) return true;
      if (RETIRED_LISTING_TITLES.has(titleStr)) return true;
      if (!isNaN(numId) && numId >= 3 && numId <= 20) return true;
      return false;
    }

    function dedupeListings(list) {
      const byTitle = new Map();
      for (const item of (Array.isArray(list) ? list : [])) {
        if (!item || isRetiredListing(item)) continue;
        const key = String(item.title || '').toLowerCase().trim() || String(item.id || '');
        const prev = byTitle.get(key);
        if (!prev) {
          byTitle.set(key, item);
          continue;
        }
        const prevIsUuid = /^[0-9a-f]{8}-/i.test(String(prev.id || ''));
        const curIsUuid = /^[0-9a-f]{8}-/i.test(String(item.id || ''));
        if (!prevIsUuid && curIsUuid) {
          byTitle.set(key, item);
        } else if (prev.visibleOnPortal !== true && item.visibleOnPortal === true && prevIsUuid === curIsUuid) {
          byTitle.set(key, item);
        }
      }
      return Array.from(byTitle.values());
    }

    function mapSupabaseListing(dbItem) {
      const attrs = dbItem.attributes || {};
      const images = Array.isArray(attrs.images) && attrs.images.length > 0
        ? attrs.images
        : ['https://images.unsplash.com/photo-1555854877-bab0e564b8d5?auto=format&fit=crop&w=600&q=80'];
      const cleanId = String(dbItem.id || '');
      const cleanTitle = String(dbItem.title || '').trim();
      const isSecondInitial = cleanId === '20000000-0000-4000-8000-000000000002' || cleanTitle === 'Urban Nest Luxury PG';
      const isFirstInitial = cleanId === '20000000-0000-4000-8000-000000000001' || cleanTitle === "St. John's Executive Stay";
      const isFeatured = isSecondInitial
        ? false
        : (isFirstInitial ? true : Boolean(dbItem.is_featured || attrs.isFeatured || attrs.featured));
      const status = dbItem.status || 'published';
      const visibleOnPortal = dbItem.visible_on_portal !== undefined
        ? Boolean(dbItem.visible_on_portal)
        : (status === 'published');
      const derivedPlanLabel = attrs.listingPlanLabel
        || LISTING_PLANS.find(p => p.id === dbItem.listing_plan)?.label
        || `${Number(dbItem.listing_duration_months || 1)} Month(s) Plan`;
      const rawRoomTypes = Array.isArray(attrs.roomTypes) && attrs.roomTypes.length > 0
        ? attrs.roomTypes
        : String(dbItem.room_type || 'Single Room').split(',').map(s => s.trim()).filter(Boolean);
      const roomTypes = [...new Set(rawRoomTypes)];
      return {
        id: dbItem.id,
        title: dbItem.title,
        location: dbItem.location,
        price: Number(dbItem.price) || 5000,
        roomType: roomTypes.join(', ') || 'Single Room',
        roomTypes,
        rules: dbItem.rules || '',
        rating: attrs.rating || 5,
        reviews: attrs.reviews || '',
        facilities: attrs.facilities || [],
        imgs: images,
        ownerId: dbItem.owner_email || dbItem.owner_id || 'DarkGenisisApex@gmail.com',
        ownerUuid: dbItem.owner_id || null,
        ownerContact: dbItem.owner_contact || attrs.ownerContact || null,
        attributes: attrs,
        discountPercent: Number(attrs.discountPercent ?? dbItem.discount_percent ?? (isFirstInitial ? 10 : 0)),
        listingPlan: dbItem.listing_plan || 'month_1',
        listingDurationMonths: Number(dbItem.listing_duration_months || 1),
        featureDuration: dbItem.feature_duration || 'None',
        featureExpiresAt: attrs.featureExpiresAt || null,
        status,
        visibleOnPortal,
        listingPlanLabel: derivedPlanLabel,
        isFeatured,
        createdAt: dbItem.created_at || attrs.createdAt || null,
        paidAt: dbItem.paid_at || attrs.paidAt || null,
        expiresAt: attrs.expiresAt || dbItem.expires_at || null,
        renewedAt: attrs.renewedAt || null,
        listingFee: dbItem.listing_fee_label || (dbItem.listing_fee_paise ? `₹${(dbItem.listing_fee_paise / 100).toLocaleString('en-IN')} Paid (Launching Offer)` : '₹9 Paid (Launching Offer)')
      };
    }

    async function loadListingsFromApi() {
      const boot = await syncDb('bootstrap', null, 'GET');
      if (boot && boot.ok) {
        if (Array.isArray(boot.listings)) {
          const dbListings = boot.listings.filter(dbItem => !isRetiredListing(dbItem)).map(mapSupabaseListing);
          const existingIds = new Set(dbListings.map(l => String(l.id)));
          const existingTitles = new Set(dbListings.map(l => String(l.title || '').toLowerCase().trim()));
          const fallbackToAdd = INITIAL_LISTINGS.filter(d =>
            !existingIds.has(String(d.id)) && !existingTitles.has(String(d.title || '').toLowerCase().trim())
          );
          state.pgs = dedupeListings([...dbListings, ...fallbackToAdd]);
        }
        if (Array.isArray(boot.feedbacks)) {
          const resFbs = boot.feedbacks.filter(f => f.feedback_type === 'resident').map(mapDbFeedbackToUi);
          const ownFbs = boot.feedbacks.filter(f => f.feedback_type === 'owner').map(mapDbFeedbackToUi);
          const seenRes = new Set(resFbs.map(f => String(f.id)));
          const keptRes = (state.feedbacks || []).filter(f => !seenRes.has(String(f.id)));
          state.feedbacks = [...resFbs, ...keptRes];
          if (!state.feedbacks.some(f => f.status === 'Published' || !f.status) && INITIAL_RESIDENT_REVIEWS.length > 0) {
            state.feedbacks = [...INITIAL_RESIDENT_REVIEWS, ...state.feedbacks];
          }
          const seenOwn = new Set(ownFbs.map(f => String(f.id)));
          const keptOwn = (state.ownerFeedbacks || []).filter(f => !seenOwn.has(String(f.id)));
          state.ownerFeedbacks = [...ownFbs, ...keptOwn];
          if (state.ownerFeedbacks.length === 0 && INITIAL_OWNER_REVIEWS.length > 0) {
            state.ownerFeedbacks = [...INITIAL_OWNER_REVIEWS];
          }
        }
        if (Number(boot.userCount) >= 0) {
          state.supabaseUserCount = Number(boot.userCount);
        }
        saveState();
        renderUserPortal();
        applyListingFilters();
        renderPublicFeedbacks();
        updateHeroStats();
        return;
      }

      if (isSupabaseConfigured()) {
        try {
          const { data, error } = await supabaseClient
            .from('listings')
            .select('*')
            .order('created_at', { ascending: false });
          if (!error && Array.isArray(data)) {
            const dbListings = data
              .filter(dbItem => !isRetiredListing(dbItem))
              .map(mapSupabaseListing);
            const existingIds = new Set(dbListings.map(l => String(l.id)));
            const existingTitles = new Set(dbListings.map(l => String(l.title || '').toLowerCase().trim()));
            const fallbackToAdd = INITIAL_LISTINGS.filter(d =>
              !existingIds.has(String(d.id)) && !existingTitles.has(String(d.title || '').toLowerCase().trim())
            );
            state.pgs = dedupeListings([...dbListings, ...fallbackToAdd]);
            saveState();
            renderUserPortal();
            applyListingFilters();
            updateHeroStats();
            return;
          }
        } catch (sbErr) {
          console.info('Supabase listings fetch error, keeping cached listings:', sbErr);
        }
      }

      if (!Array.isArray(state.pgs) || state.pgs.length === 0) {
        state.pgs = [...INITIAL_LISTINGS];
      }
      renderUserPortal();
      applyListingFilters();
      updateHeroStats();
    }

    async function loadOwnerListings() {
      const currentOwnerEmail = (state.currentUser?.email || '').toLowerCase().trim();
      const currentOwnerId = state.supabaseSession?.user?.id ? String(state.supabaseSession.user.id).toLowerCase().trim() : null;

      await syncAccountStateFromDb(state.currentUser);
      if (Array.isArray(state.ownerListings) && state.ownerListings.length > 0) {
        renderOwnerDashboard();
        return;
      }

      const isOwnedByCurrent = (ownerIdVal) => {
        if (!ownerIdVal) return false;
        const val = String(ownerIdVal).toLowerCase().trim();
        if (currentOwnerEmail && val === currentOwnerEmail) return true;
        if (currentOwnerId && val === currentOwnerId) return true;
        return false;
      };

      if (isSupabaseConfigured()) {
        try {
          const { data, error } = await supabaseClient.from('listings').select('*').order('created_at', { ascending: false });
          if (!error && Array.isArray(data)) {
            state.ownerListings = data
              .filter(dbItem => isOwnedByCurrent(dbItem.owner_email) || isOwnedByCurrent(dbItem.owner_id))
              .map(mapSupabaseListing);
            renderOwnerDashboard();
            return;
          }
        } catch (_) {}
      }
      state.ownerListings = state.ownerListings || [];
      renderOwnerDashboard();
    }

    async function loadAdminListings() {
      const synced = await loadAdminStateFromDb();
      if (synced) return;

      if (isSupabaseConfigured()) {
        try {
          const { data, error } = await supabaseClient.from('listings').select('*').order('created_at', { ascending: false });
          if (!error && Array.isArray(data)) {
            const dbListings = data
              .filter(dbItem => !isRetiredListing(dbItem))
              .map(mapSupabaseListing);
            const existingIds = new Set(dbListings.map(l => String(l.id)));
            const existingTitles = new Set(dbListings.map(l => String(l.title || '').toLowerCase().trim()));
            const fallbackToAdd = INITIAL_LISTINGS.filter(d =>
              !existingIds.has(String(d.id)) && !existingTitles.has(String(d.title || '').toLowerCase().trim())
            );
            state.pgs = dedupeListings([...dbListings, ...fallbackToAdd]);
          }
        } catch (_) {}
      }
      renderAdminPgs();
      await loadAdminOwnerApplications();
    }

    async function loadAdminOwnerApplications() {
      const tbody = document.getElementById('admin-owner-applications-table');
      if (!tbody) return;
      const pendingFromDb = Array.isArray(state.adminProfiles)
        ? state.adminProfiles.filter(p => p.owner_applied_at && !p.owner_approved_at)
        : [];
      if (pendingFromDb.length > 0) {
        tbody.innerHTML = pendingFromDb.map(application => `
          <tr>
            <td>${escapeHtml(application.email || '—')}</td>
            <td>${escapeHtml(application.phone || '—')}</td>
            <td>${escapeHtml(new Date(application.owner_applied_at).toLocaleString())}</td>
            <td><button class="btn btn-success btn-sm" onclick="approveOwnerApplication('${String(application.id).replace(/'/g, "\\'")}')">Approve</button></td>
          </tr>
        `).join('');
        return;
      }
      tbody.innerHTML = '<tr><td colspan="4" style="text-align:center; color:var(--muted);">No owner applications are pending.</td></tr>';
    }

    async function approveOwnerApplication(profileId) {
      try {
        await apiRequest(`/api/admin/owners/${encodeURIComponent(profileId)}/approve`, { method: 'POST' });
        await loadAdminOwnerApplications();
        showAlert('Owner Approved', 'The owner can now submit property listings for review.');
      } catch (error) {
        showAlert('Approval Failed', error.message || 'PgHub could not approve this owner application.');
      }
    }

    async function loadBookingsFromApi() {
      if (!state.supabaseSession?.access_token || !isUserLoggedIn()) {
        renderBookingBillBanner();
        return;
      }
      try {
        const { bookings } = await apiRequest('/api/bookings');
        const currentIdentity = getAccountIdentity(state.currentUser);
        const booking = bookings.find(item => item.status === 'confirmed');
        if (!booking) {
          const existingOwner = String(state.activeBooking?.accountEmail || state.activeBooking?.resident?.email || '').trim().toLowerCase();
          if (!ALLOW_LOCAL_PERSISTENCE || (existingOwner && existingOwner !== currentIdentity)) {
            state.activeBooking = null;
          }
          renderBookingBillBanner();
          return;
        }
        state.activeBooking = {
          pg: {
            id: booking.listing.id,
            title: booking.listing.title,
            roomType: booking.listing.roomType,
            price: Number(booking.listing.price),
            imgs: (booking.listing.images || []).map(image => image.url)
          },
          months: booking.months,
          rentAmount: Number(booking.listing.price),
          amountPaid: Number(booking.totalAmount),
          bookingId: booking.id,
          accountEmail: currentIdentity,
          resident: {
            name: state.currentUser?.name || currentIdentity.split('@')[0] || 'Resident',
            email: currentIdentity
          }
        };
        saveAccountData();
        renderBookingBillBanner();
      } catch (error) {
        console.info('Database bookings are unavailable.');
        renderBookingBillBanner();
      }
    }

    let authListenerRegistered = false;
    let isInitAppComplete = false;
    let pendingOAuthIntendedRole = null;

    function readOAuthIntendedRole() {
      try {
        const urlRole = new URLSearchParams(window.location.search).get('portal');
        if (urlRole === 'owner' || urlRole === 'user') return urlRole;
      } catch {}
      const storedRole = sessionStorage.getItem('pghub_oauth_intended_role') || localStorage.getItem('pghub_oauth_intended_role');
      if (storedRole === 'owner' || storedRole === 'user') return storedRole;
      return pendingOAuthIntendedRole;
    }

    function clearOAuthIntendedRole() {
      pendingOAuthIntendedRole = null;
      sessionStorage.removeItem('pghub_oauth_intended_role');
      localStorage.removeItem('pghub_oauth_intended_role');
      try {
        const cleanUrl = new URL(window.location.href);
        if (cleanUrl.searchParams.has('portal')) {
          cleanUrl.searchParams.delete('portal');
          window.history.replaceState({}, '', cleanUrl.pathname + (cleanUrl.search || '') + (cleanUrl.hash || ''));
        }
      } catch {}
    }

    function resolveSupabaseUserTargetRole(user, storedSession = null) {
      const oauthRole = readOAuthIntendedRole();
      const onOwnerAuthUi = authPageMode === 'owner' && !document.getElementById('auth-page')?.classList.contains('hidden');
      if (oauthRole === 'owner' || onOwnerAuthUi) return 'owner';
      if (state.currentUser?.role === 'owner' || storedSession?.role === 'owner') return 'owner';
      if (oauthRole === 'user') return 'user';
      if (storedSession?.role === 'admin' && user?.app_metadata?.role === 'admin') return 'admin';
      return normalizePortalRole(user?.app_metadata?.role || 'user');
    }

    function persistOwnerRoleProfile(userId) {
      if (!isSupabaseConfigured() || !supabaseClient || !userId) return;
      supabaseClient
        .from('profiles')
        .update({ role: 'owner' })
        .eq('id', userId)
        .then(() => {})
        .catch(() => {});
    }

    function setupSupabaseAuthListener() {
      if (authListenerRegistered || !isSupabaseConfigured() || !supabaseClient?.auth?.onAuthStateChange) return;
      authListenerRegistered = true;
      supabaseClient.auth.onAuthStateChange((event, session) => {
        if ((event === 'SIGNED_IN' || event === 'INITIAL_SESSION') && session?.user && (session.user.email || session.user.phone)) {
          const latestStoredSession = loadStoredValue('pghub_session_v1', null);
          if (latestStoredSession?.adminToken && (latestStoredSession?.role === 'admin' || latestStoredSession?.isAdminSession)) return;
          const oauthIntent = readOAuthIntendedRole();
          const hadOAuthIntent = Boolean(oauthIntent);
          const targetRole = resolveSupabaseUserTargetRole(session.user, latestStoredSession);
          state.supabaseSession = session;
          state.currentUser = {
            email: session.user.email || session.user.phone,
            phone: session.user.phone || null,
            name: session.user.user_metadata?.full_name || (session.user.email ? session.user.email.split('@')[0] : undefined),
            role: targetRole
          };
          persistCurrentSession();
          updateAuthUI();
          if (targetRole === 'owner') {
            persistOwnerRoleProfile(session.user.id);
            if (oauthIntent === 'user') {
              document.getElementById('auth-page')?.classList.add('hidden');
              switchPortal('user');
              void syncAccountStateFromDb(state.currentUser);
            } else if (hadOAuthIntent || event === 'SIGNED_IN') {
              document.getElementById('auth-page')?.classList.add('hidden');
              switchPortal('owner');
              navigateOwner('dash');
              void syncAccountStateFromDb(state.currentUser);
            }
          } else if (hadOAuthIntent || event === 'SIGNED_IN') {
            document.getElementById('auth-page')?.classList.add('hidden');
            switchPortal('user');
          }
          if (hadOAuthIntent && isInitAppComplete && event === 'SIGNED_IN') {
            clearOAuthIntendedRole();
          }
        }
      });
    }

    async function restoreSupabaseSession() {
      pendingOAuthIntendedRole = readOAuthIntendedRole() || pendingOAuthIntendedRole;
      const storedSession = loadStoredValue('pghub_session_v1', null);
      if (storedSession?.role === 'admin' && !storedSession?.adminToken) {
        localStorage.removeItem('pghub_session_v1');
        state.currentUser = { email: 'resident@pghub.com', role: 'user' };
      }

      if (!isSupabaseConfigured()) {
        state.supabaseSession = null;
        return;
      }

      setupSupabaseAuthListener();

      const { data, error } = await supabaseClient.auth.getSession();
      if (error) {
        console.error('Supabase session restore failed:', error.message);
        return;
      }

      state.supabaseSession = data.session || null;
      const latestStoredSession = loadStoredValue('pghub_session_v1', storedSession);
      if (latestStoredSession?.adminToken && isAdminAccountEmail(latestStoredSession?.email) && (latestStoredSession?.role === 'admin' || latestStoredSession?.isAdminSession)) {
        state.currentUser = {
          email: latestStoredSession.email,
          name: latestStoredSession.name || 'Master Admin',
          role: latestStoredSession.role || 'admin',
          authenticated: true,
          isAdminSession: true,
          adminToken: latestStoredSession.adminToken
        };
        return;
      }

      if (data.session?.user && (data.session.user.email || data.session.user.phone)) {
        const targetRole = resolveSupabaseUserTargetRole(data.session.user, latestStoredSession);
        state.currentUser = {
          email: data.session.user.email || data.session.user.phone,
          phone: data.session.user.phone || null,
          name: data.session.user.user_metadata?.full_name || (data.session.user.email ? data.session.user.email.split('@')[0] : undefined),
          role: targetRole
        };
        if (targetRole === 'owner') {
          persistOwnerRoleProfile(data.session.user.id);
        }
      }
    }

    async function signInWithSupabase(email, password) {
      if (!isSupabaseConfigured()) return null;

      const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
      if (error) throw error;
      state.supabaseSession = data.session || null;
      return data.user;
    }

    const MOCK_OWNER_EMAILS = new Set(['owner1@pghub.com', 'owner2@pghub.com', 'owner3@pghub.com']);
    const MOCK_PAYMENT_IDS = new Set(['PAY-OWN-1092', 'PAY-OWN-1088', 'PAY-RES-8821']);
    const OWNER_CONTACTS = {
      "owner1@pghub.com": { name: "Priya Sharma", phone: "+91 9176287736", email: "DarkGenisisApex@gmail.com", website: "" },
      "owner2@pghub.com": { name: "Arjun Mehta", phone: "+91 9176287736", email: "DarkGenisisApex@gmail.com", website: "" }
    };

    function getOwnerContact(pg) {
      return pg.ownerContact || OWNER_CONTACTS[pg.ownerId] || { name: pg.ownerId || 'PG Owner', phone: "", email: pg.ownerId || "", website: "" };
    }

    const LISTING_PLANS = [
      { id: 'month_1', label: '1 Month (Launching Offer)', months: 1, price: 9, savings: null },
      { id: 'month_3', label: '3 Months (Launching Offer)', months: 3, price: 29, savings: null },
      { id: 'month_6', label: '6 Months (Launching Offer)', months: 6, price: 59, savings: null },
      { id: 'month_12', label: '1 Year (Launching Offer)', months: 12, price: 99, savings: 9 }
    ];
    const FEATURING_PLANS = [
      { id: 'feat_1m', label: '1 Month Featured (Launching Offer)', months: 1, price: 49 },
      { id: 'feat_2m', label: '2 Months Featured (Launching Offer)', months: 2, price: 89 },
      { id: 'feat_3m', label: '3 Months Featured (Launching Offer)', months: 3, price: 129 },
      // Legacy aliases retained so existing DB listings/renewals resolve cleanly
      { id: 'feat_week', label: '1 Month Featured (Launching Offer)', months: 1, price: 49 },
      { id: 'feat_month', label: '1 Month Featured (Launching Offer)', months: 1, price: 49 },
      { id: 'feat_3month', label: '3 Months Featured (Launching Offer)', months: 3, price: 129 }
    ];

    const INITIAL_LISTINGS = [
      {
        id: 1,
        title: "St. John's Executive Stay",
        location: "T. Nagar, Chennai, Tamil Nadu",
        price: 9500,
        roomType: "Single Room, Shared Room",
        roomTypes: ["Single Room", "Shared Room"],
        listingDurationMonths: 6,
        listingPlanLabel: "6 Months (Launching Offer)",
        featureDuration: "1 Month Featured (Launching Offer)",
        featureExpiresAt: new Date(Date.now() + 24 * 86400000).toISOString(),
        paidAt: new Date(Date.now() - 45 * 86400000).toISOString(),
        expiresAt: new Date(Date.now() + 135 * 86400000).toISOString(),
        ownerId: "DarkGenisisApex@gmail.com",
        ownerContact: {
          name: "Karthik Rajan",
          phone: "+91 98400 11223",
          email: "DarkGenisisApex@gmail.com",
          website: "https://pghub.dgatech.website"
        },
        facilities: ["High-speed Wi-Fi", "3-Time Meals", "CCTV Surveillance", "Power Backup", "Daily Housekeeping"],
        rules: "No loud music after 10 PM. Visitors allowed in common lounge till 8 PM.",
        rating: 5,
        reviews: "Extremely hygienic environment and great community!",
        imgs: [
          "https://images.unsplash.com/photo-1555854877-bab0e564b8d5?auto=format&fit=crop&w=600&q=80",
          "https://images.unsplash.com/photo-1595526114035-0d45ed16cfbf?auto=format&fit=crop&w=600&q=80"
        ],
        attributes: {
          target: "Working Professionals & Students",
          gender: "Co-Living",
          sharing: "Single",
          food: "Included",
          roomTypes: ["Single Room", "Shared Room"],
          roomFeatures: ["Attached Bathroom", "High-Speed Wi-Fi", "Work Desk", "AC"],
          facilities: ["CCTV Surveillance", "Power Backup", "Daily Housekeeping"],
          discountPercent: 10,
          ownerContact: { name: "Karthik Rajan", phone: "+91 98400 11223", email: "DarkGenisisApex@gmail.com", website: "https://pghub.dgatech.website" },
          reviews: "Extremely hygienic environment and great community!"
        },
        discountPercent: 10,
        isFeatured: true,
        status: 'published',
        visibleOnPortal: true,
        listingPlan: 'month_6',
        mapUrl: "https://maps.google.com/maps?q=T.+Nagar,Chennai,Tamil+Nadu&t=&z=13&ie=UTF8&iwloc=&output=embed"
      },
      {
        id: 2,
        title: "Urban Nest Luxury PG",
        location: "Saravanampatti, Coimbatore, Tamil Nadu",
        price: 8000,
        roomType: "Shared Room, Bachelors Only",
        roomTypes: ["Shared Room", "Bachelors Only"],
        listingDurationMonths: 3,
        listingPlanLabel: "3 Months (Launching Offer)",
        featureDuration: "None",
        paidAt: new Date(Date.now() - 80 * 86400000).toISOString(),
        expiresAt: new Date(Date.now() + 10 * 86400000).toISOString(),
        ownerId: "owner2@pghub.com",
        ownerContact: {
          name: "Suresh Kumar",
          phone: "+91 98422 33445",
          email: "owner2@pghub.com"
        },
        facilities: ["Biometric Access", "High-speed Wi-Fi", "Washing Machines", "Parking", "RO Drinking Water"],
        rules: "Main gate closes at 10:30 PM sharp. Prior intimation required for late check-in.",
        rating: 4,
        reviews: "Quiet place for working professionals.",
        imgs: [
          "https://images.unsplash.com/photo-1595526114035-0d45ed16cfbf?auto=format&fit=crop&w=600&q=80",
          "https://images.unsplash.com/photo-1522771739844-6a9f6d5f14af?auto=format&fit=crop&w=600&q=80"
        ],
        attributes: {
          target: "Working Professionals",
          gender: "Boys Only",
          sharing: "Double",
          food: "Included",
          roomTypes: ["Shared Room", "Bachelors Only"],
          roomFeatures: ["High-Speed Wi-Fi", "Wardrobe", "Study Table", "Balcony"],
          facilities: ["Biometric Access", "Washing Machines", "Parking", "RO Drinking Water"],
          discountPercent: 0,
          ownerContact: { name: "Suresh Kumar", phone: "+91 98422 33445", email: "owner2@pghub.com" },
          reviews: "Quiet place for working professionals."
        },
        discountPercent: 0,
        isFeatured: false,
        status: 'published',
        visibleOnPortal: true,
        listingPlan: 'month_3',
        mapUrl: "https://maps.google.com/maps?q=Saravanampatti,Coimbatore,Tamil+Nadu&t=&z=13&ie=UTF8&iwloc=&output=embed"
      }
    ];

    function loadStoredValue(key, fallback) {
      try {
        const storedValue = localStorage.getItem(key);
        return storedValue === null ? fallback : JSON.parse(storedValue);
      } catch (error) {
        console.warn(`Unable to read ${key} from local storage:`, error.message);
        return fallback;
      }
    }

    function getAccountIdentity(user) {
      const raw = String(user?.email || user?.phone || '').trim().toLowerCase();
      return raw || 'resident@pghub.com';
    }

    function isDefaultGuestIdentity(identity) {
      return !identity || String(identity).trim().toLowerCase() === 'resident@pghub.com';
    }

    function getAccountStorageKey(user, collection) {
      const identity = getAccountIdentity(user);
      return `pghub_account_${encodeURIComponent(identity)}_${collection}_v1`;
    }

    function saveAccountData() {
      const identity = getAccountIdentity(state.currentUser);
      localStorage.setItem(getAccountStorageKey(state.currentUser, 'favourites'), JSON.stringify(state.favs));
      if (isUserLoggedIn() && !isDefaultGuestIdentity(identity)) {
        localStorage.setItem(getAccountStorageKey(state.currentUser, 'booking'), JSON.stringify(state.activeBooking));
      } else {
        localStorage.removeItem('pghub_booking_v1');
        localStorage.removeItem('pghub_account_resident%40pghub.com_booking_v1');
      }
    }

    function loadAccountData(user) {
      const targetUser = user || state.currentUser || { email: 'resident@pghub.com', role: 'user' };
      const identity = getAccountIdentity(targetUser);
      const isGuest = isDefaultGuestIdentity(identity);
      const isAuthenticatedAccount = !isGuest && (
        Boolean(targetUser?.localSession) ||
        Boolean(state.localSession) ||
        Boolean(state.supabaseSession?.access_token) ||
        Boolean(targetUser?.role)
      );

      const favouritesKey = getAccountStorageKey(targetUser, 'favourites');
      const bookingKey = getAccountStorageKey(targetUser, 'booking');
      state.favs = isGuest ? [] : loadStoredValue(favouritesKey, []);

      if (!isAuthenticatedAccount || isGuest) {
        state.activeBooking = null;
        return;
      }

      let restoredBooking = loadStoredValue(bookingKey, null);
      if (!restoredBooking && Array.isArray(state.allBookings)) {
        restoredBooking = state.allBookings.find(item => {
          const itemOwner = String(item?.accountEmail || item?.resident?.email || '').trim().toLowerCase();
          return item && item.pg && itemOwner === identity;
        }) || null;
      }

      const restoredOwner = String(restoredBooking?.accountEmail || restoredBooking?.resident?.email || '').trim().toLowerCase();
      state.activeBooking = (restoredBooking && restoredBooking.pg && restoredOwner === identity) ? restoredBooking : null;
      saveAccountData();
    }

    function renderBookingBillBanner() {
      const billBanner = document.getElementById('user-active-booking-bill');
      const billTitle = document.getElementById('bill-pg-title');
      if (!billBanner) return;

      const identity = getAccountIdentity(state.currentUser);
      const loggedIn = isUserLoggedIn() && !isDefaultGuestIdentity(identity);
      const b = state.activeBooking;
      const bookingOwner = String(b?.accountEmail || b?.resident?.email || '').trim().toLowerCase();

      if (loggedIn && b && b.pg && bookingOwner && bookingOwner === identity) {
        const rentAmt = Number(b.rentAmount || b.pg.price || 0);
        const platformFee = Number(b.platformFee ?? 0);
        const totalPaid = Number(b.amountPaid || (rentAmt + platformFee));
        if (billTitle) {
          const feeDesc = platformFee > 0 ? `+ ₹${platformFee} Platform Fee included` : 'No Brokerage · ₹0 Platform Fee';
          billTitle.innerText = `${b.pg.title} (${b.pg.roomType || 'Single Room'}) | Total Paid: ₹${totalPaid.toLocaleString('en-IN')} (${feeDesc})`;
        }
        billBanner.classList.remove('hidden');
      } else {
        if (billTitle) billTitle.innerText = '';
        billBanner.classList.add('hidden');
      }
      updateUserThankYouBanner();
    }

    function isAdminAccountEmail(email) {
      const normalized = String(email || '').trim().toLowerCase();
      return normalized === 'darkgenisisapex@gmail.com' ||
             normalized === 'darkgenesisapex@gmail.com' ||
             normalized === 'admin@pghub.com';
    }

    function persistCurrentSession() {
      if (!state.currentUser) {
        localStorage.removeItem('pghub_session_v1');
        return;
      }
      const { email, phone, name, role, localSession, adminToken, isAdminSession } = state.currentUser;
      const keepAdmin = Boolean(adminToken && isAdminAccountEmail(email) && (role === 'admin' || isAdminSession));
      localStorage.setItem('pghub_session_v1', JSON.stringify({
        email,
        phone: phone || null,
        name: name || null,
        role,
        localSession: Boolean(localSession || state.localSession),
        ...(keepAdmin ? { adminToken, isAdminSession: true } : {})
      }));
    }

    function isUserLoggedIn() {
      const user = state.currentUser;
      if (!user || !user.email) return false;
      const email = String(user.email).toLowerCase().trim();
      if (email !== 'resident@pghub.com') return true;
      if (state.localSession || user.localSession || state.supabaseSession) return true;
      const stored = loadStoredValue('pghub_session_v1', null);
      if (stored && stored.email && String(stored.email).toLowerCase().trim() !== 'resident@pghub.com') return true;
      if (stored && (stored.localSession || stored.loggedIn)) return true;
      return false;
    }

    function hasResidentBookedParticularPgThroughPlatform(item) {
      const identity = getAccountIdentity(state.currentUser);
      const loggedIn = isUserLoggedIn() && !isDefaultGuestIdentity(identity);
      if (!loggedIn || !item) return false;

      const targetId = String(item.id || '').trim();
      const targetTitle = String(item.title || '').trim().toLowerCase();
      const matchesPgAndAccount = (bk) => {
        if (!bk || !bk.pg) return false;
        const bkOwner = String(bk?.accountEmail || bk?.resident?.email || '').trim().toLowerCase();
        if (!bkOwner || bkOwner !== identity) return false;
        const bkPgId = String(bk.pg?.id || '').trim();
        const bkTitle = String(bk.pg?.title || '').trim().toLowerCase();
        if (targetId && bkPgId && bkPgId === targetId) return true;
        if (targetTitle && bkTitle && bkTitle === targetTitle) return true;
        return false;
      };

      if (matchesPgAndAccount(state.activeBooking)) return true;
      if (Array.isArray(state.allBookings) && state.allBookings.some(matchesPgAndAccount)) return true;
      return false;
    }

    function hasResidentBookedPg() {
      const identity = getAccountIdentity(state.currentUser);
      const loggedIn = isUserLoggedIn() && !isDefaultGuestIdentity(identity);
      if (!loggedIn || state.currentUser?.role === 'admin') return false;
      const b = state.activeBooking;
      const activeOwner = String(b?.accountEmail || b?.resident?.email || '').trim().toLowerCase();
      if (b && b.pg && activeOwner === identity) return true;
      if (Array.isArray(state.allBookings) && state.allBookings.some(item => {
        const itemOwner = String(item?.accountEmail || item?.resident?.email || '').trim().toLowerCase();
        return item && itemOwner === identity;
      })) return true;
      return false;
    }

    function updateUserThankYouBanner() {
      const banner = document.getElementById('user-thankyou-banner');
      const titleEl = document.getElementById('user-thankyou-title');
      const bodyEl = document.getElementById('user-thankyou-body');
      if (!banner) return;

      const hasBooked = hasResidentBookedPg();
      banner.classList.toggle('hidden', !hasBooked);
      if (!hasBooked) return;

      const rawName = state.currentUser?.name || (state.currentUser?.email || '').split('@')[0] || 'Resident';
      const bookedTitle = state.activeBooking?.pg?.title || '';
      if (titleEl) {
        titleEl.innerText = `Thank You for Using PgHub & Booking With Us, ${rawName}!`;
      }
      if (bodyEl) {
        bodyEl.innerText = bookedTitle
          ? `Thank you for choosing PgHub for your stay at "${bookedTitle}". Your booking is confirmed and your official PDF booking proof is ready anytime.`
          : 'Thank you for choosing PgHub and booking your stay through our platform. Your official PDF booking proof and updates are always available in your account.';
      }
    }

    function updateAuthUI() {
      const loggedIn = isUserLoggedIn();
      const authBtn = document.getElementById('header-auth-btn');
      const userTag = document.getElementById('header-user-tag');
      const ownerBtn = document.getElementById('header-owner-btn');
      const notifBtn = document.getElementById('header-notif-btn');

      if (authBtn) {
        if (loggedIn) {
          authBtn.innerHTML = `<i data-lucide="log-out" style="width:13px;height:13px;display:inline-block;vertical-align:middle;margin-right:4px;"></i> Sign out`;
          authBtn.style.borderColor = '#ef4444';
          authBtn.style.color = '#ef4444';
          authBtn.className = 'btn btn-outline btn-sm';
          authBtn.title = `Signed in as ${state.currentUser.email}. Click to sign out.`;
        } else {
          authBtn.innerHTML = 'Sign in';
          authBtn.className = 'btn btn-primary btn-sm';
          authBtn.style.borderColor = '';
          authBtn.style.color = '';
          authBtn.title = 'Sign in or create account';
        }
      }

      if (ownerBtn) {
        if (loggedIn && state.currentUser?.role === 'owner') {
          ownerBtn.innerHTML = '<i data-lucide="building-2" style="width:13px;height:13px;display:inline-block;vertical-align:middle;margin-right:2px;"></i> Owner Dashboard';
        } else {
          ownerBtn.innerHTML = 'List your PG +';
        }
      }

      if (userTag) {
        if (loggedIn) {
          const isAdminSessionActive = Boolean(state.currentUser?.adminToken) && isAdminAccountEmail(state.currentUser?.email);
          const isAdminPreview = isAdminSessionActive && state.activePortal !== 'admin';
          const roleLabel = isAdminPreview
            ? (state.activePortal === 'owner' ? 'Admin (Owner View)' : 'Admin (User View)')
            : (state.currentUser.role === 'owner' ? 'Owner' : state.currentUser.role === 'admin' ? 'Admin' : 'Resident');
          userTag.innerText = `${roleLabel}: ${state.currentUser.email}`;
          userTag.classList.remove('hidden');
        } else {
          userTag.classList.add('hidden');
        }
      }

      const adminWsBar = document.getElementById('admin-workspace-bar');
      if (adminWsBar) {
        const showAdminWsBar = Boolean(state.currentUser?.adminToken) && isAdminAccountEmail(state.currentUser?.email) && state.activePortal !== 'admin';
        adminWsBar.classList.toggle('hidden', !showAdminWsBar);
        if (showAdminWsBar) {
          document.getElementById('adm-ws-user')?.classList.toggle('active', state.activePortal === 'user');
          document.getElementById('adm-ws-owner')?.classList.toggle('active', state.activePortal === 'owner');
          document.getElementById('adm-ws-admin')?.classList.toggle('active', state.activePortal === 'admin');
        }
      }

      if (notifBtn) {
        notifBtn.classList.toggle('hidden', !loggedIn || state.currentUser?.role === 'admin');
      }

      updateUserThankYouBanner();

      if (window.lucide) window.lucide.createIcons();
    }

    function handleHeaderAuthClick() {
      if (isUserLoggedIn()) {
        handleSignOut();
      } else {
        openAuthPage();
      }
    }

    function handleHeaderOwnerClick() {
      if (isUserLoggedIn() && !isDefaultGuestIdentity(state.currentUser?.email) && state.currentUser?.role === 'owner') {
        switchPortal('owner');
        navigateOwner('dash');
      } else {
        openOwnerLoginPage();
      }
    }

    async function handleSignOut() {
      if (isSupabaseConfigured() && typeof supabaseClient !== 'undefined' && supabaseClient?.auth) {
        try {
          await supabaseClient.auth.signOut();
        } catch (e) {
          console.warn('Supabase sign out warning:', e);
        }
      }

      state.currentUser = { email: "resident@pghub.com", role: "user" };
      state.localSession = false;
      state.supabaseSession = null;
      state.activeBooking = null;
      state.favs = [];
      state.ownerListings = null;
      state.ownerBookings = [];
      state.adminProfiles = [];
      state.pendingResidentDetails = null;
      state.pendingPayment = null;
      state.pendingAuthAction = null;
      state.selectedPg = null;

      localStorage.removeItem('pghub_session_v1');
      clearOAuthIntendedRole();
      localStorage.removeItem('pghub_booking_v1');
      localStorage.removeItem('pghub_account_resident%40pghub.com_booking_v1');
      sessionStorage.removeItem('pghub_session_v1');
      sessionStorage.removeItem('pghub_pending_booking');

      document.getElementById('booking-resident-form')?.reset();
      const ownerDisplayEl = document.getElementById('owner-email-display');
      if (ownerDisplayEl) ownerDisplayEl.innerText = '';

      updateAuthUI();
      updateNotificationsUI();
      renderBookingBillBanner();
      document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
      switchPortal('user');
      navigateUser('home');
      renderUserPortal();
    }

    function registerUserInStats(emailOrPhone) {
      const id = String(emailOrPhone || '').toLowerCase().trim();
      if (!id || id === 'resident@pghub.com' || id === 'admin@pghub.com' || id === 'darkgenisisapex@gmail.com' || id === 'darkgenesisapex@gmail.com') return;
      const list = loadStoredValue('pghub_users_registry_v1', []);
      if (!Array.isArray(list)) return;
      if (!list.includes(id)) {
        list.push(id);
        try {
          localStorage.setItem('pghub_users_registry_v1', JSON.stringify(list));
        } catch (_) {}
      }
    }

    function extractCityName(location) {
      if (!location) return '';
      const parts = String(location).split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length >= 2) {
        const last = parts[parts.length - 1].toLowerCase();
        if (last === 'tamil nadu' || last === 'india' || last === 'tn') {
          return parts[parts.length - 2];
        }
        return parts[parts.length - 1];
      }
      return parts[0] || '';
    }

    function updateHeroStats() {
      const visiblePgs = (state?.pgs || []).filter(p => p.visibleOnPortal !== false);
      const pgCount = visiblePgs.length;
      const cities = new Set(
        visiblePgs.map(p => extractCityName(p.location).toLowerCase()).filter(Boolean)
      );
      const cityCount = cities.size;

      const userSet = new Set(
        loadStoredValue('pghub_users_registry_v1', []).filter(id => !MOCK_OWNER_EMAILS.has(String(id).toLowerCase().trim()))
      );
      visiblePgs.forEach(p => { if (p.ownerId && !MOCK_OWNER_EMAILS.has(String(p.ownerId).toLowerCase().trim())) userSet.add(String(p.ownerId).toLowerCase().trim()); });
      (state?.allBookings || []).forEach(b => { if (b.userEmail || b.email) userSet.add(String(b.userEmail || b.email).toLowerCase().trim()); });
      (state?.payments || []).forEach(p => { if (p.payer && !MOCK_PAYMENT_IDS.has(String(p.id))) userSet.add(String(p.payer).toLowerCase().trim()); });
      if (state?.currentUser?.email && state.currentUser.email !== 'resident@pghub.com' && state.currentUser.role !== 'admin') {
        userSet.add(String(state.currentUser.email).toLowerCase().trim());
      }
      const userCount = Number(state?.supabaseUserCount || 0) > 0
        ? Math.max(Number(state.supabaseUserCount), userSet.size)
        : userSet.size;

      const pgEl = document.getElementById('hero-pg-count');
      const cityEl = document.getElementById('hero-city-count');
      const userEl = document.getElementById('hero-user-count');
      if (pgEl) pgEl.innerText = pgCount;
      if (cityEl) cityEl.innerText = cityCount;
      if (userEl) userEl.innerText = userCount;
    }

    function setCurrentUser(user) {
      saveAccountData();
      const nextUser = user ? { ...user } : { email: "resident@pghub.com", role: "user" };
      if (!isAdminAccountEmail(nextUser.email)) {
        delete nextUser.adminToken;
        delete nextUser.isAdminSession;
        if (nextUser.role === 'admin') nextUser.role = 'user';
      }
      state.currentUser = nextUser;
      state.localSession = Boolean(user?.localSession);
      state.ownerListings = null;
      state.ownerBookings = [];
      state.pendingResidentDetails = null;
      if (user?.email && user?.role !== 'admin') {
        registerUserInStats(user.email);
      } else if (user?.phone && user?.role !== 'admin') {
        registerUserInStats(user.phone);
      }
      persistCurrentSession();
      loadAccountData(state.currentUser);
      updateAuthUI();
      updateNotificationsUI();
      renderBookingBillBanner();
      updateHeroStats();
      if (!isDefaultGuestIdentity(getAccountIdentity(state.currentUser))) {
        if (state.currentUser.role === 'admin') {
          void loadAdminStateFromDb();
        } else {
          void syncAccountStateFromDb(state.currentUser);
        }
      }
    }

    const INITIAL_RESIDENT_REVIEWS = [
      { id: 'featured-fb-1', name: "Rahul M.", stay: "St. John's Executive Stay (T. Nagar)", rating: 5, msg: "Awesome platform! Found a room in 10 minutes.", date: "2026-09-16", status: "Published" }
    ];

    const INITIAL_OWNER_REVIEWS = [
      { id: "owner-fb-1", owner: "owner1@pghub.com", name: "Priya Sharma (Chennai)", rating: 5, msg: "Verified resident bookings started coming in within 24 hours of Admin review approval. Clean and transparent platform.", date: "2026-09-16", status: "Published" }
    ];

    function loadInitialPgs() {
      const storedV6 = loadStoredValue('pghub_pgs_v6', null);
      const customFromStorage = Array.isArray(storedV6)
        ? storedV6.filter(pg => !isRetiredListing(pg))
        : [];
      const existingIds = new Set(customFromStorage.map(p => String(p.id)));
      const existingTitles = new Set(customFromStorage.map(p => String(p.title || '').toLowerCase().trim()));
      const fallbackSamples = INITIAL_LISTINGS.filter(d =>
        !existingIds.has(String(d.id)) && !existingTitles.has(String(d.title || '').toLowerCase().trim())
      );
      return dedupeListings([...customFromStorage, ...fallbackSamples]);
    }

    function loadInitialResidentReviews() {
      const storedV6 = loadStoredValue('pghub_fbs_v6', []);
      const validStored = Array.isArray(storedV6) ? storedV6 : [];
      const hasFeatured = validStored.some(f => String(f?.id || '') === 'featured-fb-1');
      return hasFeatured ? validStored : [...validStored, ...INITIAL_RESIDENT_REVIEWS];
    }

    function loadInitialOwnerReviews() {
      const storedV2 = loadStoredValue('pghub_owner_fbs_v2', []);
      const validStored = Array.isArray(storedV2) ? storedV2 : [];
      const hasOwnerSample = validStored.some(f => String(f?.id || '') === 'owner-fb-1');
      return hasOwnerSample ? validStored : [...validStored, ...INITIAL_OWNER_REVIEWS];
    }

    function loadInitialNotifications() {
      const stored = loadStoredValue('pghub_notifs_v5', []);
      if (!Array.isArray(stored)) return [];
      return stored.filter(n => n && !(String(n.id) === '1' && String(n.recipient || '').toLowerCase() === 'owner1@pghub.com'));
    }

    function loadInitialPayments() {
      const stored = loadStoredValue('pghub_pmts_v7', []);
      if (!Array.isArray(stored)) return [];
      return stored.filter(p => p && !MOCK_PAYMENT_IDS.has(String(p.id || '')));
    }

    let state = {
      currentUser: loadStoredValue('pghub_session_v1', { email: "resident@pghub.com", role: "user" }),
      activePortal: 'user',
      supabaseSession: null,
      localSession: false,
      pgs: loadInitialPgs(),
      favs: [],
      notifications: loadInitialNotifications(),
      payments: loadInitialPayments(),
      feedbacks: loadInitialResidentReviews(),
      ownerFeedbacks: loadInitialOwnerReviews(),
      selectedPg: null,
      ownerListings: null,
      ownerBookings: [],
      adminProfiles: [],
      supabaseUserCount: 0,
      uploadedImagesBase64: [],
      selectedRating: 5,
      ownerSelectedRating: 5,
      detailImageIndex: 0,
      activeBooking: null,
      allBookings: loadStoredValue('pghub_all_bookings_v1', []),
      pendingResidentDetails: null,
      uploadingImages: false,
      pendingPayment: null,
      pendingAuthAction: null,
      targetHidePgId: null
    };
    window.state = state;

    state.pgs = dedupeListings(state.pgs);
    state.feedbacks.forEach((feedback, index) => {
      feedback.id = feedback.id || `user-feedback-${index}-${feedback.date}`;
      // Ensure resident reviews are visible by default
      if (!feedback.status || feedback.status === 'Pending') feedback.status = 'Published';
    });
    state.ownerFeedbacks.forEach((feedback, index) => {
      feedback.id = feedback.id || `owner-feedback-${index}-${feedback.date}`;
      feedback.status = feedback.status || 'Pending';
    });

    function toggleCustomReasonInput() {
      const select = document.getElementById('adm-hide-select-reason');
      const textarea = document.getElementById('adm-hide-detail-reason');
      if (select && textarea) {
        if (select.value !== 'Other / Specific Violation') {
          textarea.value = select.value;
        }
      }
    }

    let initialLocationChecked = false;
    async function requestInitialUserLocation() {
      if (initialLocationChecked || state.userLocation || state.currentUser?.role !== 'user') return;
      if (typeof navigator === 'undefined' || !navigator.geolocation) return;
      initialLocationChecked = true;

      let permState = 'prompt';
      try {
        if (navigator.permissions && typeof navigator.permissions.query === 'function') {
          const res = await navigator.permissions.query({ name: 'geolocation' });
          permState = res?.state || 'prompt';
        }
      } catch (_) {}

      if (permState === 'denied') return;
      if (permState === 'prompt' && sessionStorage.getItem('pghub_geo_prompted_v1')) return;
      sessionStorage.setItem('pghub_geo_prompted_v1', '1');

      try {
        const position = await new Promise((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, {
            enableHighAccuracy: true,
            timeout: 8000,
            maximumAge: 120000
          });
        });
        state.userLocation = {
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          label: 'Your Current Location'
        };
        if (state.currentUser?.role === 'user') {
          renderUserPortal();
          applyListingFilters();
        }
      } catch (_geoErr) {
        // User declined/dismissed initial location prompt; manual Near Me button remains available.
      }
    }

    async function initApp() {
      const googleAuthReturnError = getGoogleAuthReturnError();
      const errorReturnRole = googleAuthReturnError ? readOAuthIntendedRole() : null;
      localStorage.removeItem('pghub_booking_v1');
      localStorage.removeItem('pghub_account_resident%40pghub.com_booking_v1');
      await restoreSupabaseSession();
      state.currentUser.role = normalizePortalRole(state.currentUser?.role);
      loadAccountData(state.currentUser);
      saveState();
      switchPortal(state.currentUser.role);
      renderBookingBillBanner();
      if (googleAuthReturnError) {
        clearGoogleAuthReturnError();
        clearOAuthIntendedRole();
        const errMode = errorReturnRole === 'owner' ? 'owner' : 'resident';
        openAuthPage(errMode);
        const errMsg = googleAuthReturnError === 'access_denied'
          ? 'Google sign-in was cancelled. You can try again or use email or phone.'
          : 'Google sign-in could not be completed. Please try again or use email or phone.';
        if (errMode === 'owner') {
          const statusEl = document.getElementById('owner-auth-status');
          if (statusEl) {
            statusEl.innerText = errMsg;
            statusEl.classList.remove('hidden');
            statusEl.classList.add('auth-error');
          }
        } else {
          setAuthStatus(errMsg, true);
        }
      }
      updateNotificationsUI();
      updateAuthUI();
      setRating(5);
      initPlanCards();
      lucide.createIcons();
      void loadAuthProviderAvailability();

      try {
        await loadListingsFromApi();
      } catch (err) {
        console.info('Listings load completed with fallback:', err);
      }
      if (state.currentUser.role === 'user') {
        renderUserPortal();
        renderPublicFeedbacks();
        void requestInitialUserLocation();
      }
      updateHeroStats();
      if (state.supabaseSession?.access_token) {
        const oauthIntent = readOAuthIntendedRole();
        if (state.currentUser?.role !== 'owner' && state.currentUser?.role !== 'admin') {
          state.currentUser.role = normalizePortalRole(await resolveAuthenticatedRole('user'));
        }
        persistCurrentSession();
        updateAuthUI();
        const targetLanding = oauthIntent === 'user'
          ? 'user'
          : (oauthIntent === 'owner' ? 'owner' : (state.currentUser.role === 'owner' ? 'owner' : state.currentUser.role));
        switchPortal(targetLanding);
        if (targetLanding === 'owner') {
          document.getElementById('auth-page')?.classList.add('hidden');
          navigateOwner('dash');
        }
        clearOAuthIntendedRole();
        await loadBookingsFromApi();
      }
      isInitAppComplete = true;
      if (!isDefaultGuestIdentity(getAccountIdentity(state.currentUser))) {
        if (state.currentUser?.role === 'admin') {
          await loadAdminStateFromDb();
        } else {
          await syncAccountStateFromDb(state.currentUser);
        }
      }

      if (window.location.hash === '#admin') {
        openAdminAccessModal();
      }
      window.addEventListener('hashchange', () => {
        if (window.location.hash === '#admin') {
          openAdminAccessModal();
        }
      });

      // Completely purge any Netlify badge, drawer or feedback elements
      const purgeNetlifyArtifacts = () => {
        document.querySelectorAll('[id*="netlify" i], [class*="netlify" i], #netlify-drawer, [data-netlify-drawer], .netlify-badge, #netlify-feedback, netlify-drawer, iframe[src*="netlify" i], script[src*="netlify" i], a[href*="netlify.com" i], div[class*="netlify-drawer"], [data-netlify-deploy-id]').forEach(el => el.remove());
      };
      purgeNetlifyArtifacts();
      if (typeof MutationObserver !== 'undefined') {
        new MutationObserver(purgeNetlifyArtifacts).observe(document.documentElement, { childList: true, subtree: true });
      }
      renderBookingBillBanner();
      const pendingBookingId = sessionStorage.getItem('pghub_pending_booking');
      if (pendingBookingId && state.supabaseSession?.access_token) {
        sessionStorage.removeItem('pghub_pending_booking');
        state.pendingAuthAction = null;
        openPgDetailModal(pendingBookingId);
        initiateUserBookingPayment();
      }

      // Backdrop click: close the topmost visible modal (except alerts)
      document.addEventListener('click', e => {
        if (e.target.classList.contains('modal-backdrop') && e.target.id !== 'modal-custom-alert') {
          e.target.classList.add('hidden');
        }
      });

      // Escape key: close topmost open modal
      document.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        const openModals = Array.from(document.querySelectorAll('.modal-backdrop:not(.hidden)')).filter(m => m.id !== 'modal-custom-alert');
        if (openModals.length > 0) {
          openModals[openModals.length - 1].classList.add('hidden');
        }
      });
    }

    function saveState() {
      try {
        saveAccountData();
        persistCurrentSession();
        localStorage.setItem('pghub_pgs_v6', JSON.stringify(state.pgs));
        localStorage.setItem('pghub_notifs_v5', JSON.stringify(state.notifications));
        localStorage.setItem('pghub_pmts_v7', JSON.stringify(state.payments));
        localStorage.setItem('pghub_fbs_v6', JSON.stringify(state.feedbacks));
        localStorage.setItem('pghub_owner_fbs_v2', JSON.stringify(state.ownerFeedbacks));
        localStorage.setItem('pghub_all_bookings_v1', JSON.stringify(state.allBookings || []));
        updateHeroStats();
      } catch (error) {
        console.error('PgHub data could not be saved to local storage:', error.message);
        showAlert('Storage Limit Reached', 'PgHub could not save all data in this browser. Remove some listings or images and try again.');
      }
    }

    function showAlert(title, msg) {
      document.getElementById('custom-alert-title').innerText = title;
      document.getElementById('custom-alert-msg').innerText = msg;
      openModal('modal-custom-alert');
    }

    function isAuthenticated(role) {
      const user = state.currentUser;
      if (!user?.email && !user?.phone) return false;
      const isGuest = isDefaultGuestIdentity(user.email);
      const hasAdminPrivileges = Boolean(user.adminToken) && isAdminAccountEmail(user.email);
      if (role === 'admin') {
        return hasAdminPrivileges && (user.role === 'admin' || Boolean(user.isAdminSession));
      }
      if (role === 'owner') {
        return (!isGuest && isUserLoggedIn() && user.role === 'owner') || hasAdminPrivileges;
      }
      if (role === 'user') {
        return !role || user.role === 'user' || user.role === 'owner' || user.role === 'admin';
      }
      return true;
    }

    function requireLogin(role, action) {
      if (isAuthenticated(role)) return true;
      state.pendingAuthAction = action;
      if (role === 'user') {
        if (state.selectedPg?.id != null) {
          sessionStorage.setItem('pghub_pending_booking', String(state.selectedPg.id));
        }
        openAuthPage('resident');
        setAuthStatus('Sign in to your PgHub account to continue booking.');
        return false;
      }
      if (role === 'owner') {
        openOwnerLoginPage();
        showAlert('PG Owner Sign In Required', 'Please sign in or register on the PG Owner Portal before listing or managing your property.');
        return false;
      }
      document.getElementById('login-role').value = role;
      openLoginModal();
      showAlert('Login Required', 'Please log in before continuing.');
      return false;
    }

    function openModal(id) {
      if (id === 'modal-privacy') {
        openPrivacyModal();
        return;
      }
      if (id === 'modal-terms') {
        openTermsModal();
        return;
      }

      const modal = document.getElementById(id);
      if (!modal) return;

      if (id === 'modal-owner-add-pg' && !requireLogin('owner', () => openModal(id))) return;
      if (id === 'modal-owner-add-pg') { setTimeout(() => { initPlanCards(); updateListingTotal(); }, 50); }

      // For high-priority overlays (alert, terms, privacy), preserve the backdrop behind it
      if (id !== 'modal-custom-alert' && id !== 'modal-terms' && id !== 'modal-privacy') {
        document.querySelectorAll('.modal-backdrop').forEach(el => {
          if (el.id !== id && el.id !== 'modal-custom-alert' && el.id !== 'modal-terms' && el.id !== 'modal-privacy') {
            el.classList.add('hidden');
          }
        });
      }

      modal.classList.remove('hidden');
    }

    function closeModal(id) {
      const modal = document.getElementById(id);
      if (modal) modal.classList.add('hidden');
      if ((id === 'modal-terms' || id === 'modal-privacy') && termsReturnModalId) {
        const returnModal = document.getElementById(termsReturnModalId);
        if (returnModal) returnModal.classList.remove('hidden');
        termsReturnModalId = '';
      }
    }

    // RENDER STAR RATING GRAPHIC HTML
    function getStarsGraphicHtml(ratingVal) {
      let html = '<div class="display-stars">';
      for (let i = 1; i <= 5; i++) {
        if (i <= ratingVal) html += '★';
        else html += '<span style="color:#cbd5e1;">☆</span>';
      }
      html += ` <span style="font-size:0.8rem; color:var(--muted); font-weight:normal;">(${ratingVal}.0)</span></div>`;
      return html;
    }

    function getCheckedValues(name) {
      return Array.from(document.querySelectorAll(`input[name="${name}"]:checked`)).map(input => input.value);
    }

    function asList(value) {
      if (Array.isArray(value)) return value;
      if (typeof value !== 'string' || !value.trim()) return [];
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [value];
      } catch {
        return value.split(',').map(item => item.trim()).filter(Boolean);
      }
    }

    function escapeHtml(value) {
      return String(value ?? '').replace(/[&<>"']/g, character => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      })[character]);
    }

    function getListingAttributes(item) {
      const attributes = item.attributes || item.listingAttributes || item.listing_attributes || {};
      return {
        gender: attributes.gender || item.gender || '',
        sharing: attributes.sharing || item.sharing || '',
        food: attributes.food || item.food || '',
        roomFeatures: asList(attributes.roomFeatures || attributes.room_features || item.roomFeatures || item.room_features),
        roomTypes: asList(attributes.roomTypes || item.roomTypes),
        target: attributes.target || item.target || '',
        facilities: asList(attributes.facilities || item.facilityOptions),
        discountPercent: Number(item.discountPercent ?? attributes.discountPercent ?? 0)
      };
    }

    function getItemRoomTypes(item) {
      if (!item) return ['Single Room'];
      const attrTypes = Array.isArray(item.roomTypes) && item.roomTypes.length > 0
        ? item.roomTypes
        : Array.isArray(item.attributes?.roomTypes) && item.attributes.roomTypes.length > 0
          ? item.attributes.roomTypes
          : String(item.roomType || 'Single Room').split(',').map(s => s.trim()).filter(Boolean);
      const unique = [...new Set(attrTypes.map(s => String(s).trim()).filter(Boolean))];
      return unique.length > 0 ? unique : ['Single Room'];
    }

    function getMinRentForListings(listings) {
      const prices = (Array.isArray(listings) ? listings : [])
        .map(item => Number(item?.price))
        .filter(p => Number.isFinite(p) && p > 0);
      return prices.length > 0 ? Math.min(...prices) : null;
    }

    function getPreferredByLabel(item) {
      const raw = String(getListingAttributes(item).target || '').trim();
      const lower = raw.toLowerCase();
      if (!raw || lower === 'both' || lower.includes('both')) {
        return 'Working Professionals & Students';
      }
      if (lower.includes('working') && lower.includes('student')) return 'Working Professionals & Students';
      if (lower.includes('working')) return 'Working Professionals';
      if (lower.includes('student')) return 'Students';
      return raw;
    }

    function getDiscountPricing(item) {
      const basePrice = Number(item?.price || 0);
      const attrs = getListingAttributes(item || {});
      const percent = [2, 5, 10, 20].includes(Number(attrs.discountPercent)) ? Number(attrs.discountPercent) : 0;
      const discountedPrice = percent > 0 ? Math.max(0, Math.round(basePrice * (1 - percent / 100))) : basePrice;
      return { basePrice, percent, discountedPrice };
    }

    function getDiscountBadgeHtml(item) {
      const { percent } = getDiscountPricing(item);
      if (!percent) return '';
      return `<div style="margin-top:4px; display:inline-flex; align-items:center; gap:4px; background:#ecfdf5; border:1px solid #a7f3d0; color:#047857; padding:2px 7px; border-radius:6px; font-size:0.7rem; font-weight:700;"><i data-lucide="tag" style="width:11px;height:11px;"></i> ${percent}% OFF &bull; Valid Only for First-Time Booking</div>`;
    }

    function getClearSpecItems(item) {
      const attributes = getListingAttributes(item);
      const specs = [];
      if (attributes.gender) {
        const gLower = attributes.gender.toLowerCase();
        specs.push(gLower.includes('stay') ? attributes.gender : `Stay: ${attributes.gender}`);
      }
      if (attributes.sharing) {
        const sLower = attributes.sharing.toLowerCase();
        specs.push(sLower.includes('sharing') || sLower.includes('room') ? attributes.sharing : `${attributes.sharing} Sharing`);
      }
      if (attributes.food) {
        const fLower = attributes.food.toLowerCase();
        specs.push(fLower.startsWith('food') ? attributes.food : `Food: ${attributes.food}`);
      }
      return specs;
    }

    function getListingTagsHtml(item, maxTags = 0) {
      const attributes = getListingAttributes(item);
      const tags = [...getClearSpecItems(item), ...attributes.roomFeatures].filter(Boolean);
      const sliced = maxTags > 0 ? tags.slice(0, maxTags) : tags;
      return sliced.map(tag => `<span class="listing-tag">${escapeHtml(tag)}</span>`).join('');
    }

    function buildPgCardHtml(item, { isFav } = {}) {
      const imgs = item.imgs && item.imgs.length > 0 ? item.imgs : ['https://images.unsplash.com/photo-1555854877-bab0e564b8d5?auto=format&fit=crop&w=600&q=80'];
      const sliderImgs = imgs.map(src => `<img src="${escapeHtml(src)}" alt="${escapeHtml(item.title)}">`).join('');
      const { basePrice, percent, discountedPrice } = getDiscountPricing(item);
      const priceHtml = percent > 0
        ? `₹${discountedPrice.toLocaleString('en-IN')} <s style="font-size:0.78rem; color:var(--muted); font-weight:500;">₹${basePrice.toLocaleString('en-IN')}</s> <span style="font-size:0.72rem; font-weight:normal; color:var(--muted);">/ 1st mo</span>`
        : `₹${basePrice.toLocaleString('en-IN')} <span style="font-size:0.72rem; font-weight:normal; color:var(--muted);">/ month</span>`;
      const roomTypes = getItemRoomTypes(item);
      const roomBadges = roomTypes.slice(0, 2).map(rt => `<span class="badge badge-info" style="font-size:0.65rem;padding:2px 7px;">${escapeHtml(rt)}</span>`).join('')
        + (roomTypes.length > 2 ? `<span class="badge badge-info" style="font-size:0.65rem;padding:2px 6px;">+${roomTypes.length - 2}</span>` : '');
      const clearSpecs = getClearSpecItems(item);
      const specPillsHtml = clearSpecs.map(s => `<span class="card-spec-pill">${escapeHtml(s)}</span>`).join('');
      const discountRibbon = percent > 0
        ? `<div class="card-discount-ribbon">${percent}% OFF<br><span style="font-size:0.55rem;opacity:0.95;">1st Stay Only</span></div>`
        : '';
      const safeId = String(item.id).replace(/'/g, "\\'");
      const favActive = typeof isFav === 'boolean' ? isFav : state.favs.some(f => String(f) === String(item.id));

      return `
        <div class="card ${item.isFeatured ? 'card-featured' : ''}">
          <div class="card-top-header">
            <div class="card-top-row">
              <h3>${escapeHtml(item.title)}</h3>
              ${item.isFeatured ? '<span class="badge badge-featured" style="font-size:0.64rem;padding:2px 6px;flex-shrink:0;"><i data-lucide="zap" style="width:11px;"></i> Featured</span>' : ''}
            </div>
            <div class="card-top-loc">
              <span class="card-top-loc-text"><i data-lucide="map-pin" style="width:12px;height:12px;flex-shrink:0;"></i><span>${escapeHtml(item.location)}</span></span>${getDistanceBadgeHtml(item)}
            </div>
          </div>
          <div class="card-img-wrap">
            ${discountRibbon}
            <div class="card-img-slider">${sliderImgs}</div>
            <button class="gallery-nav prev" aria-label="Previous image" onclick="moveCardImage(this, -1)"><i data-lucide="chevron-left"></i></button>
            <button class="gallery-nav next" aria-label="Next image" onclick="moveCardImage(this, 1)"><i data-lucide="chevron-right"></i></button>
            <span class="gallery-count">1 / ${imgs.length}</span>
            <button class="card-like-btn ${favActive ? 'active' : ''}" onclick="toggleFav('${safeId}')">
              <i data-lucide="heart" style="width: 16px;"></i>
            </button>
          </div>
          <div class="card-body">
            <div style="display:flex; flex-wrap:wrap; gap:4px; align-items:center; margin-bottom:4px;">
              ${roomBadges}
            </div>
            <div style="font-size:0.74rem; color:#0f766e; font-weight:700; margin-top:2px; display:flex; align-items:center; gap:4px;">
              <i data-lucide="users" style="width:11px;height:11px;"></i> Preferred by: ${escapeHtml(getPreferredByLabel(item))}
            </div>
            ${specPillsHtml ? `<div class="card-spec-row">${specPillsHtml}</div>` : ''}
            <div style="margin-top:6px;">${getStarsGraphicHtml(item.rating || 5)}</div>
            <div class="card-review">"${escapeHtml(item.reviews || 'Verified accommodation listing.')}"</div>
            <div class="card-price">${priceHtml}</div>
            <button class="btn btn-primary btn-sm" style="margin-top:8px; width:100%;" onclick="openPgDetailModal('${safeId}')">View Details &amp; Book</button>
          </div>
        </div>
      `;
    }

    // WORKSPACE ROUTER
    function switchAdminWorkspace(targetPortal) {
      if (!isAuthenticated('admin')) {
        openAdminAccessModal();
        return;
      }
      const nextPortal = normalizePortalRole(targetPortal);
      if (state.currentUser) {
        state.currentUser.isAdminSession = true;
      }
      switchPortal(nextPortal);
    }

    function exitAdminWorkspace() {
      if (state.currentUser) {
        delete state.currentUser.adminToken;
        delete state.currentUser.isAdminSession;
        state.currentUser.role = 'user';
      }
      switchPortal('user');
    }

    function switchPortal(portal) {
      portal = normalizePortalRole(portal);
      if (portal === 'owner' && !isAuthenticated('owner')) {
        openAuthPage('owner');
        return;
      }
      if (portal === 'admin' && !isAuthenticated('admin')) {
        openAdminAccessModal();
        return;
      }
      state.activePortal = portal;
      if (state.currentUser?.adminToken) {
        state.currentUser.isAdminSession = true;
      }
      if (portal === 'user' && state.currentUser?.role === 'admin' && !state.currentUser?.adminToken) {
        state.currentUser.role = 'user';
      }

      document.getElementById('auth-page')?.classList.add('hidden');
      document.querySelector('main')?.classList.remove('hidden');
      document.getElementById('portal-user')?.classList.add('hidden');
      document.getElementById('portal-owner')?.classList.add('hidden');
      document.getElementById('portal-admin')?.classList.add('hidden');
      
      document.getElementById('app-header')?.classList.remove('hidden');
      document.getElementById('app-footer')?.classList.remove('hidden');
      document.getElementById('admin-header')?.classList.add('hidden');

      // Update dev header buttons
      document.getElementById('dev-btn-user')?.classList.toggle('active', portal === 'user');
      document.getElementById('dev-btn-owner')?.classList.toggle('active', portal === 'owner');
      document.getElementById('dev-btn-admin')?.classList.toggle('active', portal === 'admin');

      if (portal === 'owner') {
        state.currentUser.role = 'owner';
        document.getElementById('footer-user-links')?.classList.add('hidden');
        document.getElementById('footer-owner-links')?.classList.remove('hidden');
        document.getElementById('local-advertisement')?.classList.remove('hidden');
        document.getElementById('user-nav')?.classList.add('hidden');
        document.getElementById('owner-nav')?.classList.remove('hidden');
        const ownerEmailEl = document.getElementById('owner-email-display');
        if (ownerEmailEl) ownerEmailEl.innerText = state.currentUser.email;
        document.getElementById('portal-owner')?.classList.remove('hidden');
        navigateOwner('dash');
        void loadOwnerListings();
        void loadNotificationsFromApi();
      } else if (portal === 'admin') {
        state.currentUser.role = 'admin';
        document.getElementById('local-advertisement')?.classList.add('hidden');
        document.getElementById('app-header')?.classList.add('hidden');
        document.getElementById('app-footer')?.classList.add('hidden');
        document.getElementById('admin-header')?.classList.remove('hidden');
        document.getElementById('portal-admin')?.classList.remove('hidden');
        switchAdminTab('pgs');
        void loadAdminListings();
      } else {
        // Preserve owner role if a verified PG owner browses the Resident portal; allow admin preview in User mode
        if (state.currentUser?.adminToken) {
          state.currentUser.role = 'user';
        }
        if (state.currentUser?.role !== 'owner') {
          state.currentUser.role = 'user';
        }
        document.getElementById('footer-user-links')?.classList.remove('hidden');
        document.getElementById('footer-owner-links')?.classList.add('hidden');
        document.getElementById('local-advertisement')?.classList.remove('hidden');
        document.getElementById('user-nav')?.classList.remove('hidden');
        document.getElementById('owner-nav')?.classList.add('hidden');
        document.getElementById('portal-user')?.classList.remove('hidden');
        const activeNavId = document.querySelector('#user-nav a.active')?.id?.replace('nav-', '');
        const validUserTabs = ['home', 'listings', 'favourites', 'feedback', 'privacy', 'terms'];
        navigateUser(validUserTabs.includes(activeNavId) ? activeNavId : 'home');
        renderUserPortal();
        renderPublicFeedbacks();
        void loadNotificationsFromApi();
      }
      updateNotificationsUI();
      persistCurrentSession();
      updateAuthUI();
    }

    // USER NAVIGATION
    function navigateUser(sec) {
      if (sec === 'profile') {
        if (isUserLoggedIn()) openNotificationsModal();
        else openAuthPage('resident');
        return;
      }
      const validSections = ['home', 'listings', 'favourites', 'feedback', 'privacy', 'terms'];
      const targetSec = validSections.includes(sec) ? sec : 'home';
      validSections.forEach(s => {
        const section = document.getElementById(`sec-user-${s}`);
        if (section) section.classList.add('hidden');
      });
      document.querySelectorAll('#user-nav a').forEach(a => a.classList.remove('active'));

      const targetSection = document.getElementById(`sec-user-${targetSec}`);
      if (targetSection) targetSection.classList.remove('hidden');
      const activeNav = document.getElementById(`nav-${targetSec}`);
      if (activeNav) activeNav.classList.add('active');

      if (targetSec === 'home') {
        renderUserPortal();
        renderPublicFeedbacks();
      }
      if (targetSec === 'favourites') renderFavourites();
      if (targetSec === 'feedback') renderUserFeedbackPage();
      if (targetSec === 'listings') {
        renderUserPortal();
        applyListingFilters();
      }
    }

    function navigateOwner(sec) {
      if (sec === 'profile') {
        openNotificationsModal();
        return;
      }
      document.getElementById('sec-owner-dash')?.classList.add('hidden');
      document.getElementById('sec-owner-feedback')?.classList.add('hidden');
      document.querySelectorAll('#owner-nav a').forEach(a => a.classList.remove('active'));

      if (sec === 'feedback') {
        document.getElementById('sec-owner-feedback')?.classList.remove('hidden');
        document.getElementById('nav-owner-feedback')?.classList.add('active');
        renderOwnerFeedbacks();
      } else {
        document.getElementById('sec-owner-dash')?.classList.remove('hidden');
        document.getElementById('nav-owner-dash')?.classList.add('active');
        renderOwnerDashboard();
      }
    }

    const PG_LOCALITY_COORDS = {
      't. nagar': [13.0418, 80.2341],
      't nagar': [13.0418, 80.2341],
      'thyagaraya nagar': [13.0418, 80.2341],
      'velachery': [12.9815, 80.2180],
      'adyar': [13.0012, 80.2565],
      'anna nagar': [13.0850, 80.2101],
      'guindy': [13.0067, 80.2206],
      'tambaram': [12.9249, 80.1000],
      'omr': [12.9010, 80.2279],
      'thoraipakkam': [12.9389, 80.2312],
      'sholinganallur': [12.9010, 80.2279],
      'perungudi': [12.9654, 80.2461],
      'porur': [13.0382, 80.1565],
      'vadapalani': [13.0500, 80.2121],
      'chromepet': [12.9516, 80.1462],
      'ambattur': [13.1143, 80.1548],
      'mylapore': [13.0368, 80.2676],
      'nungambakkam': [13.0569, 80.2425],
      'egmore': [13.0732, 80.2609],
      'kodambakkam': [13.0521, 80.2255],
      'madipakkam': [12.9647, 80.1961],
      'navalur': [12.8459, 80.2265],
      'kelambakkam': [12.7872, 80.2207],
      'saravanampatti': [11.0797, 76.9997],
      'gandhipuram': [11.0168, 76.9558],
      'peelamedu': [11.0283, 77.0029],
      'rs puram': [11.0102, 76.9499],
      'ukkadam': [10.9905, 76.9616],
      'singanallur': [10.9997, 77.0282],
      'chennai': [13.0827, 80.2707],
      'coimbatore': [11.0168, 76.9558],
      'madurai': [9.9252, 78.1198],
      'tiruchirappalli': [10.7905, 78.7047],
      'trichy': [10.7905, 78.7047],
      'salem': [11.6643, 78.1460],
      'tirunelveli': [8.7139, 77.7567],
      'erode': [11.3410, 77.7172],
      'tiruppur': [11.1085, 77.3411],
      'vellore': [12.9165, 79.1325],
      'thoothukudi': [8.7642, 78.1348],
      'tuticorin': [8.7642, 78.1348],
      'thanjavur': [10.7870, 79.1378],
      'kanchipuram': [12.8342, 79.7036],
      'hosur': [12.7409, 77.8253],
      'nagercoil': [8.1833, 77.4119],
      'dindigul': [10.3673, 77.9803],
      'karur': [10.9601, 78.0766],
      'cuddalore': [11.7480, 79.7714],
      'kanyakumari': [8.0883, 77.5385],
      'pondicherry': [11.9416, 79.8083],
      'puducherry': [11.9416, 79.8083],
      'bengaluru': [12.9716, 77.5946],
      'bangalore': [12.9716, 77.5946],
      'tamil nadu': [11.1271, 78.6569]
    };
    const SORTED_LOCALITY_KEYS = Object.keys(PG_LOCALITY_COORDS).sort((a, b) => {
      const aBroad = a === 'tamil nadu' ? 1 : 0;
      const bBroad = b === 'tamil nadu' ? 1 : 0;
      if (aBroad !== bBroad) return aBroad - bBroad;
      return b.length - a.length;
    });

    let nearMeRequestInFlight = false;
    let nearMeDeniedOnce = false;

    function resolvePgCoords(pg) {
      const directLat = Number(pg?.lat ?? pg?.attributes?.lat);
      const directLng = Number(pg?.lng ?? pg?.attributes?.lng);
      if (Number.isFinite(directLat) && Number.isFinite(directLng) && directLat !== 0 && directLng !== 0) {
        return [directLat, directLng];
      }
      const segments = String(pg?.location || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      for (const seg of segments) {
        for (const key of SORTED_LOCALITY_KEYS) {
          if (seg.includes(key)) {
            return PG_LOCALITY_COORDS[key];
          }
        }
      }
      const text = `${pg?.location || ''} ${pg?.title || ''}`.toLowerCase();
      for (const key of SORTED_LOCALITY_KEYS) {
        if (text.includes(key)) {
          return PG_LOCALITY_COORDS[key];
        }
      }
      return null;
    }

    function computeDistanceKm(lat1, lng1, lat2, lng2) {
      const toRad = deg => (deg * Math.PI) / 180;
      const dLat = toRad(lat2 - lat1);
      const dLng = toRad(lng2 - lng1);
      const a = Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      return Math.round(6371 * c * 10) / 10;
    }

    function getPgDistanceKm(pg) {
      if (!state.userLocation || !Number.isFinite(state.userLocation.lat) || !Number.isFinite(state.userLocation.lng)) {
        return null;
      }
      const coords = resolvePgCoords(pg);
      if (!coords) return null;
      return computeDistanceKm(state.userLocation.lat, state.userLocation.lng, coords[0], coords[1]);
    }

    function getDistanceBadgeHtml(pg) {
      const distKm = getPgDistanceKm(pg);
      if (distKm === null || distKm > NEARBY_RADIUS_KM) return '';
      const label = distKm < 1 ? `${Math.round(distKm * 1000)} m away` : `${distKm.toFixed(1)} km away`;
      return `<span class="badge card-top-dist" style="background:#eef2ff; color:#4338ca; border:1px solid #c7d2fe; font-size:0.7rem;">${label}</span>`;
    }

    const NEARBY_RADIUS_KM = 10;

    async function findNearMePgs() {
      if (nearMeRequestInFlight) return;
      nearMeDeniedOnce = false;
      if (state.activePortal !== 'user') {
        switchPortal('user');
      }
      navigateUser('listings');

      const locInput = document.getElementById('listing-filter-location');
      const sortSelect = document.getElementById('listing-filter-sort');
      const nearBtn = document.getElementById('btn-near-me-pg');
      setTimeout(() => {
        locInput?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 60);

      if (!navigator.geolocation) {
        nearMeDeniedOnce = true;
        if (locInput) locInput.value = 'Near Me';
        applyListingFilters();
        showAlert('Location Unavailable', 'Your browser does not support GPS location. Please type your city or area (e.g. T. Nagar, Chennai, Coimbatore) in the Location box.');
        return;
      }

      nearMeRequestInFlight = true;
      const prevBtnHtml = nearBtn ? nearBtn.innerHTML : '';
      if (nearBtn) {
        nearBtn.disabled = true;
        nearBtn.innerText = 'Locating...';
      }

      try {
        const position = await new Promise((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, {
            enableHighAccuracy: true,
            timeout: 10000,
            maximumAge: 60000
          });
        });
        state.userLocation = {
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          label: 'Your Current Location'
        };
        nearMeDeniedOnce = false;
        if (locInput) locInput.value = 'Near Me';
        if (sortSelect) sortSelect.value = 'nearest';
        if (nearBtn) {
          nearBtn.style.background = 'var(--primary)';
          nearBtn.style.color = '#fff';
        }
        renderUserPortal();
        applyListingFilters();
      } catch (err) {
        nearMeDeniedOnce = true;
        if (locInput) locInput.value = state.userLocation ? 'Near Me' : 'Near Me';
        if (sortSelect && !state.userLocation && sortSelect.value === 'nearest') {
          sortSelect.value = 'featured';
        }
        const reason = err?.code === 1
          ? 'Location access was blocked. Allow location permission in your browser address bar, or type any city/area name (e.g., Chennai, Coimbatore, T. Nagar).'
          : 'Unable to detect your GPS location right now. You can type your city or neighborhood in the Location box instead.';
        applyListingFilters();
        showAlert('Near Me Location', reason);
      } finally {
        nearMeRequestInFlight = false;
        if (nearBtn) {
          nearBtn.disabled = false;
          nearBtn.innerHTML = prevBtnHtml || '<i data-lucide="locate-fixed" style="width:14px; height:14px;"></i> Near Me';
          if (window.lucide) window.lucide.createIcons();
        }
      }
    }

    function getFilteredListings() {
      const type = document.getElementById('listing-filter-type')?.value || 'all';
      const rawLocation = (document.getElementById('listing-filter-location')?.value || '').trim();
      const locationLower = rawLocation.toLowerCase();
      const isNearMe = locationLower === 'near me';
      const isAllLocation = !locationLower || locationLower === 'all';
      const minPrice = Number(document.getElementById('listing-filter-min-price')?.value || 0);
      const sortBy = document.getElementById('listing-filter-sort')?.value || 'featured';

      let filtered = state.pgs.filter(item => {
        if (!item.visibleOnPortal) return false;
        const standardTypes = ['Single Room', 'Shared Room', "Women's Only", 'Bachelors Only'];
        const itemTypes = getItemRoomTypes(item);
        if (type === 'Other') {
          if (itemTypes.every(t => standardTypes.includes(t))) return false;
        } else if (type !== 'all' && !itemTypes.includes(type)) {
          return false;
        }
        if (isNearMe) {
          const distKm = getPgDistanceKm(item);
          if (distKm === null || distKm > NEARBY_RADIUS_KM) return false;
        } else if (!isAllLocation && !String(item.location || '').toLowerCase().includes(locationLower)) {
          return false;
        }
        if (Number(item.price) < minPrice) return false;
        return true;
      });

      const sortMap = {
        featured: (a, b) => Number(b.isFeatured) - Number(a.isFeatured) || Number(b.rating || 0) - Number(a.rating || 0),
        nearest: (a, b) => {
          const da = getPgDistanceKm(a);
          const db = getPgDistanceKm(b);
          if (da !== null && db !== null) return da - db;
          if (da !== null) return -1;
          if (db !== null) return 1;
          return Number(b.isFeatured) - Number(a.isFeatured) || Number(b.rating || 0) - Number(a.rating || 0);
        },
        'price-low': (a, b) => Number(a.price) - Number(b.price),
        'price-high': (a, b) => Number(b.price) - Number(a.price),
        rating: (a, b) => Number(b.rating || 0) - Number(a.rating || 0) || Number(b.price) - Number(a.price),
      };

      return filtered.sort(sortMap[sortBy] || sortMap.featured);
    }

    function applyListingFilters() {
      const grid = document.getElementById('user-all-listings-grid');
      if (!grid) return;

      const rawLocationOriginal = (document.getElementById('listing-filter-location')?.value || '').trim();
      const rawLoc = rawLocationOriginal.toLowerCase();
      const sortBy = document.getElementById('listing-filter-sort')?.value || 'featured';
      if ((rawLoc === 'near me' || sortBy === 'nearest') && !state.userLocation && !nearMeRequestInFlight && !nearMeDeniedOnce) {
        void findNearMePgs();
        return;
      }

      const filtered = getFilteredListings();
      grid.innerHTML = '';

      if (filtered.length === 0) {
        const isNearMeMode = rawLoc === 'near me';
        let emptyTitle = 'No Matching PG Accommodations Found';
        let emptyBody = 'No verified PG accommodations match your current filters. Try clearing or adjusting your search filters.';
        if (isNearMeMode && state.userLocation) {
          emptyTitle = 'No PG Accommodations Found Nearby';
          emptyBody = `We couldn't find any verified PG stays within ${NEARBY_RADIUS_KM} km of your current location. Click "Show All PGs" to browse all available stays across Tamil Nadu or search by city name.`;
        } else if (isNearMeMode && !state.userLocation) {
          emptyTitle = 'Location Access Needed for PGs Near Me';
          emptyBody = 'Allow location access in your browser or enter your city / neighborhood (e.g., Chennai, Coimbatore, Velachery) in the Location box to find stays.';
        } else if (rawLoc) {
          emptyTitle = `No PGs Found in "${escapeHtml(rawLocationOriginal)}"`;
          emptyBody = `We couldn't find any verified PG accommodations matching "${escapeHtml(rawLocationOriginal)}" right now. Try searching another Tamil Nadu city or show all stays.`;
        }

        grid.innerHTML = `
          <div style="grid-column: 1 / -1; background: var(--surface); border: 1px dashed var(--border); border-radius: var(--radius); padding: 36px 24px; text-align: center; box-shadow: var(--shadow);">
            <div style="width: 48px; height: 48px; border-radius: 50%; background: #eef2ff; color: var(--primary); display: inline-flex; align-items: center; justify-content: center; margin-bottom: 12px;">
              <i data-lucide="map-pin-off" style="width: 24px; height: 24px;"></i>
            </div>
            <h3 style="margin: 0 0 8px; color: var(--text); font-size: 1.15rem;">${emptyTitle}</h3>
            <p style="color: var(--muted); font-size: 0.9rem; max-width: 520px; margin: 0 auto 18px; line-height: 1.55;">${emptyBody}</p>
            <div style="display: flex; gap: 10px; justify-content: center; flex-wrap: wrap;">
              ${isNearMeMode && !state.userLocation ? '<button type="button" class="btn btn-outline btn-sm" onclick="findNearMePgs()">Retry Near Me</button>' : ''}
              <button type="button" class="btn btn-primary btn-sm" onclick="resetListingFilters()">Show All PGs</button>
            </div>
          </div>
        `;
      } else {
        filtered.forEach(item => {
          grid.innerHTML += buildPgCardHtml(item);
        });
      }

      const visiblePgs = state.pgs.filter(p => p.visibleOnPortal);
      const filteredMinRent = getMinRentForListings(filtered);
      const overallMinRent = getMinRentForListings(visiblePgs);
      const displayMinRent = filteredMinRent !== null ? filteredMinRent : overallMinRent;

      const minRentHint = document.getElementById('listing-min-rent-hint');
      if (minRentHint) {
        minRentHint.innerText = displayMinRent !== null
          ? `(Min: ₹${displayMinRent.toLocaleString('en-IN')})`
          : '';
      }
      const minRentInput = document.getElementById('listing-filter-min-price');
      if (minRentInput) {
        minRentInput.placeholder = displayMinRent !== null
          ? `₹ ${displayMinRent.toLocaleString('en-IN')}`
          : '₹ 0';
      }

      const summary = document.getElementById('listing-results-summary');
      if (summary) {
        const nearTag = state.userLocation ? ' Sorted by distance from your location.' : '';
        if (filtered.length > 0) {
          const minRentTag = filteredMinRent !== null ? ` · Min rent: ₹${filteredMinRent.toLocaleString('en-IN')}/mo` : '';
          summary.innerText = `Showing ${filtered.length} PG accommodation${filtered.length === 1 ? '' : 's'} matching your criteria${minRentTag}.${nearTag}`;
        } else if (rawLoc === 'near me' && state.userLocation) {
          summary.innerText = `No PG accommodations found within ${NEARBY_RADIUS_KM} km of your current location.`;
        } else if (rawLoc === 'near me' && !state.userLocation) {
          summary.innerText = 'Location access is needed to search PGs near you.';
        } else {
          summary.innerText = 'No PGs match the current filters.';
        }
      }

      lucide.createIcons();
    }

    function resetListingFilters() {
      state.userLocation = null;
      nearMeDeniedOnce = false;
      const nearBtn = document.getElementById('btn-near-me-pg');
      if (nearBtn) {
        nearBtn.style.background = '';
        nearBtn.style.color = 'var(--primary)';
      }
      const ids = ['listing-filter-type', 'listing-filter-location', 'listing-filter-min-price', 'listing-filter-sort'];
      ids.forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        if (id === 'listing-filter-type') {
          el.value = 'all';
        } else if (id === 'listing-filter-location') {
          el.value = '';
        } else if (id === 'listing-filter-sort') {
          el.value = 'featured';
        } else {
          el.value = '';
        }
      });
      renderUserPortal();
      applyListingFilters();
    }

    // RENDER USER PORTAL
    function renderUserPortal() {
      const featuredGrid = document.getElementById('user-featured-grid');
      const allGrid = document.getElementById('user-all-listings-grid');
      featuredGrid.innerHTML = '';
      allGrid.innerHTML = '';

      document.getElementById('fav-count').innerText = state.favs.length;

      const visiblePgs = state.pgs.filter(p => p.visibleOnPortal);
      visiblePgs.forEach(item => {
        const isFav = state.favs.some(f => String(f) === String(item.id));
        const cardHtml = buildPgCardHtml(item, { isFav });
        allGrid.innerHTML += cardHtml;
        if (item.isFeatured) featuredGrid.innerHTML += cardHtml;
      });

      const minRent = getMinRentForListings(visiblePgs);
      const minRentHint = document.getElementById('listing-min-rent-hint');
      if (minRentHint) {
        minRentHint.innerText = minRent !== null ? `(Min: ₹${minRent.toLocaleString('en-IN')})` : '';
      }
      const minRentInput = document.getElementById('listing-filter-min-price');
      if (minRentInput) {
        minRentInput.placeholder = minRent !== null ? `₹ ${minRent.toLocaleString('en-IN')}` : '₹ 0';
      }

      if (!featuredGrid.innerHTML.trim()) {
        featuredGrid.innerHTML = '<p style="color:var(--muted); grid-column: 1 / -1;">No featured PG accommodations listed yet.</p>';
      }
      if (!allGrid.innerHTML.trim()) {
        allGrid.innerHTML = '<p style="color:var(--muted); grid-column: 1 / -1;">No PG accommodations listed yet.</p>';
      }
      renderBookingBillBanner();
      renderPublicFeedbacks();
      updateUserThankYouBanner();
      updateHeroStats();
      lucide.createIcons();
    }

    function renderFeaturedPgs() {
      renderUserPortal();
    }

    function renderListings() {
      renderUserPortal();
      applyListingFilters();
    }

    let currentResidentFilter = 'all';

    function filterResidentReviews(rating) {
      currentResidentFilter = rating;
      document.querySelectorAll('#btn-filter-rev-all, #btn-filter-rev-1, #btn-filter-rev-2, #btn-filter-rev-3, #btn-filter-rev-4, #btn-filter-rev-5').forEach(btn => btn.classList.remove('active'));
      const activeBtn = document.getElementById(rating === 'all' ? 'btn-filter-rev-all' : ('btn-filter-rev-' + rating));
      if (activeBtn) activeBtn.classList.add('active');
      renderUserFeedbackPage();
    }
    window.filterResidentReviews = filterResidentReviews;

    function renderUserFeedbackPage() {
      const displayContainer = document.getElementById('user-feedback-display-list');
      if (!displayContainer) return;

      const allPublished = state.feedbacks.filter(f => f.status === 'Published' || !f.status);
      
      let filtered = allPublished;
      if (currentResidentFilter !== 'all') {
        const targetRating = Number(currentResidentFilter);
        filtered = allPublished.filter(f => Number(f.rating) === targetRating);
      }

      const countEl = document.getElementById('resident-review-count');
      if (countEl) countEl.innerText = filtered.length;

      const avgEl = document.getElementById('resident-avg-rating');
      if (avgEl && allPublished.length > 0) {
        const sum = allPublished.reduce((acc, cur) => acc + (Number(cur.rating) || 5), 0);
        avgEl.innerText = (sum / allPublished.length).toFixed(1);
      }

      if (!filtered.length) {
        displayContainer.innerHTML = '<div class="review-card" style="padding:24px; text-align:center; color:var(--muted); border-left: 1.5px solid #cbd5e1;">No reviews found matching the selected star rating.</div>';
        return;
      }

      displayContainer.innerHTML = filtered.map(feedback => `
        <article class="review-card">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:12px; flex-wrap:wrap;">
            <div style="display:flex; align-items:center; gap:10px;">
              <div style="width:38px; height:38px; border-radius:50%; background:linear-gradient(135deg, #4f46e5, #818cf8); color:#fff; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:0.9rem;">
                ${escapeHtml((feedback.name || 'Resident').charAt(0).toUpperCase())}
              </div>
              <div>
                <strong style="color:var(--text); font-size:0.95rem;">${escapeHtml(feedback.name || 'Verified Resident')}</strong>
                ${feedback.stay ? `<div style="font-size:0.78rem; color:var(--muted);"><i data-lucide="map-pin" style="width:11px; height:11px; display:inline-block; vertical-align:middle;"></i> ${escapeHtml(feedback.stay)}</div>` : ''}
              </div>
            </div>
            <div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px;">
              <span class="badge badge-success" style="font-size:0.68rem; padding:2px 8px;"><i data-lucide="check-circle" style="width:11px; height:11px; display:inline-block; vertical-align:middle;"></i> Verified Resident</span>
              <small style="color:var(--muted); font-size:0.75rem;">${escapeHtml(feedback.date || 'Recent')}</small>
            </div>
          </div>
          <div style="margin-top:10px;">${getStarsGraphicHtml(feedback.rating || 5)}</div>
          <p style="color:var(--text); font-size:0.92rem; margin-top:10px; line-height:1.5;">"${escapeHtml(feedback.msg)}"</p>
        </article>
      `).join('');
      if (window.lucide) window.lucide.createIcons();
    }
    window.renderUserFeedbackPage = renderUserFeedbackPage;

    function renderPublicFeedbacks() {
      const container = document.getElementById('public-feedback-list');
      const allPublished = state.feedbacks.filter(feedback => feedback.status === 'Published' || !feedback.status)
        .map(feedback => ({ ...feedback, source: 'Resident' }));

      if (container) {
        container.innerHTML = allPublished.length ? allPublished.slice(0, 6).map(feedback => `
          <article class="card review-card">
            <div class="card-body" style="padding:0;">
              <div style="display:flex; justify-content:space-between; gap:8px; align-items:center;">
                <strong>${escapeHtml(feedback.name)}</strong>
                <span class="badge badge-success" style="font-size:0.7rem;"><i data-lucide="check" style="width:11px;"></i> Verified Stay</span>
              </div>
              ${feedback.stay ? `<small style="color:var(--muted); font-size:0.76rem; display:block; margin-top:2px;">${escapeHtml(feedback.stay)}</small>` : ''}
              <div style="margin-top:8px;">${getStarsGraphicHtml(feedback.rating || 5)}</div>
              <p style="color:var(--text); font-size:0.88rem; margin-top:8px; line-height:1.4;">"${escapeHtml(feedback.msg)}"</p>
              <small style="color:var(--muted); margin-top:auto; padding-top:10px;">Published ${feedback.date}</small>
            </div>
          </article>
        `).join('') : '<p style="color:var(--muted);">Reviews approved by admin will appear here.</p>';
      }

      renderUserFeedbackPage();
    }

    function moveCardImage(button, direction) {
      const wrap = button.closest('.card-img-wrap');
      const slider = wrap.querySelector('.card-img-slider');
      const images = slider.querySelectorAll('img');
      if (images.length < 2) return;
      const currentIndex = Number(slider.dataset.index || 0);
      const nextIndex = (currentIndex + direction + images.length) % images.length;
      slider.dataset.index = nextIndex;
      slider.scrollTo({ left: slider.clientWidth * nextIndex, behavior: 'smooth' });
      wrap.querySelector('.gallery-count').innerText = `${nextIndex + 1} / ${images.length}`;
    }

    function toggleFav(id) {
      const target = String(id);
      const exists = state.favs.some(f => String(f) === target);
      if (exists) {
        state.favs = state.favs.filter(f => String(f) !== target);
      } else {
        state.favs.push(target);
      }
      saveState();
      renderUserPortal();
      applyListingFilters();
      renderFavourites();
      const identity = getAccountIdentity(state.currentUser);
      if (isUserLoggedIn() && !isDefaultGuestIdentity(identity)) {
        void syncDb('toggle_favorite', { email: identity, listingId: target, active: !exists });
      }
    }

    function renderFavourites() {
      const grid = document.getElementById('user-fav-grid');
      if (!grid) return;
      grid.innerHTML = '';
      const favListings = state.pgs.filter(p => state.favs.some(f => String(f) === String(p.id)));
      if (!favListings.length) {
        grid.innerHTML = '<div style="grid-column:1/-1; background:var(--surface); padding:28px; border-radius:var(--radius); border:1px dashed var(--border); text-align:center; color:var(--muted);">No saved stays yet. Tap the heart icon on any PG card to shortlist it here.</div>';
        return;
      }
      
      favListings.forEach(item => {
        grid.innerHTML += buildPgCardHtml(item, { isFav: true });
      });
      lucide.createIcons();
    }

    function compressUploadedImage(file) {
      return new Promise((resolve, reject) => {
        const image = new Image();
        const objectUrl = URL.createObjectURL(file);
        image.onload = () => {
          const scale = Math.min(1, 1280 / Math.max(image.width, image.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(image.width * scale);
          canvas.height = Math.round(image.height * scale);
          canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
          URL.revokeObjectURL(objectUrl);
          resolve(canvas.toDataURL('image/jpeg', 0.78));
        };
        image.onerror = () => {
          URL.revokeObjectURL(objectUrl);
          reject(new Error('One of the selected images could not be opened.'));
        };
        image.src = objectUrl;
      });
    }

    async function handleMultiImageUpload(event) {
      const files = Array.from(event.target.files);
      if (files.length > 3) {
        showAlert("Limit Exceeded", "You can upload a maximum of 3 images per property.");
        event.target.value = "";
        state.uploadedImagesBase64 = [];
        return;
      }

      const container = document.getElementById('upload-thumb-container');
      container.innerHTML = '';
      state.uploadedImagesBase64 = [];
      state.uploadingImages = true;
      try {
        state.uploadedImagesBase64 = await Promise.all(files.map(compressUploadedImage));
        state.uploadedImagesBase64.forEach(imageData => {
          const thumbnail = document.createElement('img');
          thumbnail.src = imageData;
          thumbnail.className = 'upload-thumb';
          container.appendChild(thumbnail);
        });
      } catch (error) {
        event.target.value = '';
        state.uploadedImagesBase64 = [];
        showAlert('Image Upload Failed', error.message);
      } finally {
        state.uploadingImages = false;
      }
    }

    // OPEN DETAILED PG MODAL
    function openPgDetailModal(id) {
      const item = state.pgs.find(p => String(p.id) === String(id));
      if (!item) {
        showAlert("Listing Unavailable", "This property is no longer available. Please refresh the listings and try again.");
        return;
      }
      state.selectedPg = item;

      const detTitle = document.getElementById('det-title');
      if (detTitle) detTitle.innerText = item.title || 'Accommodation Details';
      const detName = document.getElementById('det-name');
      if (detName) detName.innerText = item.title || 'PG Accommodation';
      const detLoc = document.getElementById('det-loc');
      if (detLoc) detLoc.innerText = item.location || '';
      const detRules = document.getElementById('det-rules');
      if (detRules) detRules.innerText = item.rules || 'Standard rules apply. Contact owner for custom inquiries.';
      const detAttrs = document.getElementById('det-attributes');
      if (detAttrs) {
        const specHtml = getClearSpecItems(item).map(s => `<span class="listing-tag">${escapeHtml(s)}</span>`).join('');
        detAttrs.innerHTML = `<span class="listing-tag" style="background:#ecfdf5; color:#0f766e; border-color:#99f6e4;">Preferred by: ${escapeHtml(getPreferredByLabel(item))}</span>` + specHtml;
      }
      const detReviews = document.getElementById('det-reviews');
      if (detReviews) detReviews.innerHTML = `${getStarsGraphicHtml(item.rating || 5)} <p style="margin-top:4px;">"${escapeHtml(item.reviews || 'Well-maintained accommodation.')}"</p>`;
      
      const contact = getOwnerContact(item);
      const detOwnerContact = document.getElementById('det-owner-contact');
      if (detOwnerContact) {
        detOwnerContact.innerHTML = `
          <strong>${escapeHtml(contact.name || contact.email || 'Property Owner')}</strong>
          ${contact.phone ? `<a href="tel:${escapeHtml(String(contact.phone).replace(/[^+\d]/g, ''))}"><i data-lucide="phone" style="width:14px; vertical-align:middle;"></i> ${escapeHtml(contact.phone)}</a>` : ''}
          <a href="mailto:${escapeHtml(contact.email || 'DarkGenisisApex@gmail.com')}"><i data-lucide="mail" style="width:14px; vertical-align:middle;"></i> ${escapeHtml(contact.email || 'DarkGenisisApex@gmail.com')}</a>
          ${contact.website ? `<a href="${escapeHtml(contact.website)}" target="_blank" rel="noopener noreferrer"><i data-lucide="external-link" style="width:14px; vertical-align:middle;"></i> Visit website</a>` : ''}`;
      }

      let safeMapUrl = '';
      if (item.mapUrl) {
        try {
          const mapUrl = new URL(item.mapUrl);
          if (mapUrl.protocol === 'https:' && mapUrl.hostname === 'maps.google.com') safeMapUrl = mapUrl.toString();
        } catch {}
      }
      const detMap = document.getElementById('det-map');
      if (detMap) detMap.src = safeMapUrl;

      const roomBadge = document.getElementById('det-room-type-badge');
      if (roomBadge) roomBadge.innerText = item.roomType || 'Single Room';
      const { basePrice, percent, discountedPrice } = getDiscountPricing(item);
      const calcTotal = document.getElementById('det-calculated-total');
      if (calcTotal) {
        calcTotal.innerHTML = percent > 0
          ? `₹${discountedPrice.toLocaleString('en-IN')} <s style="font-size:0.8rem;color:var(--muted);font-weight:500;">₹${basePrice.toLocaleString('en-IN')}</s> / 1st mo`
          : `₹${basePrice.toLocaleString('en-IN')} / mo`;
      }
      const detDiscountBanner = document.getElementById('det-discount-banner');
      if (detDiscountBanner) {
        if (percent > 0) {
          detDiscountBanner.innerText = `🏷️ ${percent}% Discount Offer — Applicable ONLY when booking/registering through PgHub for this particular PG for the first time!`;
          detDiscountBanner.classList.remove('hidden');
        } else {
          detDiscountBanner.classList.add('hidden');
        }
      }

      state.detailImageIndex = 0;
      const slider = document.getElementById('det-img-slider');
      if (slider) {
        slider.innerHTML = '';
        const imgs = Array.isArray(item.imgs) && item.imgs.length > 0 ? item.imgs : ['https://images.unsplash.com/photo-1555854877-bab0e564b8d5?auto=format&fit=crop&w=600&q=80'];
        imgs.forEach(src => {
          slider.innerHTML += `<img src="${escapeHtml(src)}" alt="${escapeHtml(item.title)}">`;
        });
        updateDetailGallery();
      }

      const rfWrap = document.getElementById('det-room-features-wrap');
      const rfContainer = document.getElementById('det-room-features');
      const attributes = getListingAttributes(item);
      if (rfContainer && rfWrap) {
        const rfList = asList(attributes.roomFeatures);
        rfWrap.classList.toggle('hidden', rfList.length === 0);
        rfContainer.innerHTML = rfList.map(f => `<span class="listing-tag">${escapeHtml(f)}</span>`).join('');
      }

      const facContainer = document.getElementById('det-facilities');
      if (facContainer) {
        facContainer.innerHTML = '';
        const facilitiesList = Array.from(new Set([...asList(item.facilities), ...attributes.facilities])).filter(Boolean);
        if (!facilitiesList.length) facilitiesList.push('Wi-Fi', 'Power Backup', 'RO Water');
        facilitiesList.forEach(f => {
          facContainer.innerHTML += `<span class="badge badge-info" style="font-weight:normal;">${escapeHtml(f)}</span>`;
        });
      }

      openModal('modal-pg-details');
      if (window.lucide) window.lucide.createIcons();
    }

    function updateDetailGallery() {
      const slider = document.getElementById('det-img-slider');
      const images = slider.querySelectorAll('img');
      if (!images.length) return;
      slider.scrollTo({ left: slider.clientWidth * state.detailImageIndex, behavior: 'smooth' });
      document.getElementById('det-image-count').innerText = `${state.detailImageIndex + 1} / ${images.length}`;
    }

    function moveDetailImage(direction) {
      const imageCount = document.getElementById('det-img-slider').querySelectorAll('img').length;
      if (imageCount < 2) return;
      state.detailImageIndex = (state.detailImageIndex + direction + imageCount) % imageCount;
      updateDetailGallery();
    }

    async function initiateUserBookingPayment() {
      let item = state.selectedPg;
      if (!item) {
        const pendingId = sessionStorage.getItem('pghub_pending_booking');
        if (pendingId) item = state.pgs.find(p => String(p.id) === String(pendingId));
        if (!item && state.pgs.length > 0) item = state.pgs[0];
        state.selectedPg = item;
      }
      if (!item) {
        showAlert("Booking Unavailable", "Please select a property before starting a room booking.");
        return;
      }

      if (!isUserLoggedIn()) {
        sessionStorage.setItem('pghub_pending_booking', String(item.id));
        state.pendingAuthAction = () => {
          openPgDetailModal(item.id);
          initiateUserBookingPayment();
        };
        closeModal('modal-pg-details');
        openAuthPage('resident');
        setAuthStatus('Please sign in or create an account to proceed with room booking.');
        return;
      }

      // Populate booking resident details modal
      const titleEl = document.getElementById('booking-modal-pg-title');
      const subEl = document.getElementById('booking-modal-pg-sub');
      const rentEl = document.getElementById('booking-modal-pg-rent');
      const { basePrice, percent, discountedPrice } = getDiscountPricing(item);
      const isFirstTimeBooking = !hasResidentBookedParticularPgThroughPlatform(item);
      const effectivePrice = (percent > 0 && isFirstTimeBooking) ? discountedPrice : basePrice;
      if (titleEl) titleEl.innerText = item.title;
      if (subEl) subEl.innerText = `${item.roomType || 'Room'} · ${item.location}`;
      if (rentEl) {
        rentEl.innerHTML = (percent > 0 && isFirstTimeBooking)
          ? `₹${effectivePrice.toLocaleString('en-IN')}/mo <small style="color:#047857;">(${percent}% 1st-time PGHub booking off)</small>`
          : `₹${(Number(effectivePrice) || 8000).toLocaleString('en-IN')}/mo`;
      }

      // Pre-fill existing user info if available
      const nameInput = document.getElementById('booking-resident-name');
      if (nameInput && !nameInput.value) {
        nameInput.value = state.currentUser?.name || (state.currentUser?.email?.split('@')[0] || '');
      }

      closeModal('modal-pg-details');
      openModal('modal-booking-details');
    }

    function submitBookingResidentDetails(e) {
      if (e?.preventDefault) e.preventDefault();
      let item = state.selectedPg;
      if (!item) {
        const pendingId = sessionStorage.getItem('pghub_pending_booking');
        if (pendingId) item = state.pgs.find(p => String(p.id) === String(pendingId));
        if (!item && state.pgs.length > 0) item = state.pgs[0];
        state.selectedPg = item;
      }
      if (!item) {
        showAlert("Booking Unavailable", "Please select a property before proceeding.");
        return;
      }

      const name = document.getElementById('booking-resident-name')?.value.trim();
      const phone = document.getElementById('booking-resident-phone')?.value.trim();
      const nativePlace = document.getElementById('booking-resident-native')?.value.trim();
      const purpose = document.getElementById('booking-resident-purpose')?.value;
      const reason = document.getElementById('booking-resident-reason')?.value.trim();

      if (!name) {
        showAlert("Name Required", "Please enter your full name as per Government ID proof.");
        return;
      }
      if (!phone || !/^[0-9]{10}$/.test(phone)) {
        showAlert("Valid Phone Required", "Please enter a valid 10-digit mobile number.");
        return;
      }
      if (!nativePlace) {
        showAlert("Native Place Required", "Please enter your native city or hometown.");
        return;
      }
      if (!reason || reason.length < 5) {
        showAlert("Reason Required", "Please provide a brief reason or requirement for your stay.");
        return;
      }

      const accountEmail = getAccountIdentity(state.currentUser);
      const residentDetails = {
        name,
        phone,
        nativePlace,
        purpose,
        reason,
        email: accountEmail
      };

      state.pendingResidentDetails = residentDetails;
      closeModal('modal-booking-details');
      proceedToBookingPayment(item, residentDetails);
    }

    async function proceedToBookingPayment(item, residentDetails) {
      const { basePrice, percent, discountedPrice } = getDiscountPricing(item);
      const isFirstTimeBooking = !hasResidentBookedParticularPgThroughPlatform(item);
      const discountAppliedPercent = (percent > 0 && isFirstTimeBooking) ? percent : 0;
      const rentAmount = discountAppliedPercent > 0 ? discountedPrice : (Number(basePrice) || 8000);
      const platformFee = 0; // Zero Brokerage & ₹0 Platform Fee
      const totalAmount = rentAmount + platformFee;
      const ownerRecipient = String(item.ownerId || 'DarkGenisisApex@gmail.com').trim().toLowerCase();
      const booking = {
        id: `BK-${Date.now()}`,
        listingId: String(item.id),
        months: 1,
        rentAmount,
        platformFee,
        discountPercent: discountAppliedPercent,
        originalRentAmount: basePrice || rentAmount,
        ownerPayoutAmount: rentAmount,
        totalAmount
      };

      const accountEmail = getAccountIdentity(state.currentUser);
      openPaymentGateway({
        purpose: `Room Booking - ${item.title} (${item.roomType || 'Single Room'})`,
        property: item.title,
        roomType: item.roomType || 'Single Room',
        ownerId: ownerRecipient,
        category: 'resident',
        bookingId: booking.id,
        baseAmount: booking.rentAmount,
        discountPercent: discountAppliedPercent,
        originalRentAmount: booking.originalRentAmount,
        platformFee: booking.platformFee,
        feeLabel: 'No Brokerage · ₹0 Platform Fee',
        amount: booking.totalAmount,
        residentDetails: residentDetails,
        onSuccess: async (paymentMeta) => {
          const totalPaid = booking.totalAmount;
          const paymentId = paymentMeta?.txId || state.payments[0]?.id || `pay_${Date.now()}`;
          const todayStr = new Date().toISOString().split('T')[0];
          const confirmedBooking = {
            pg: item,
            months: booking.months,
            rentAmount: booking.rentAmount,
            platformFee: booking.platformFee,
            discountPercent: discountAppliedPercent,
            ownerPayoutAmount: booking.rentAmount,
            feeLabel: 'No Brokerage · ₹0 Platform Fee',
            amountPaid: totalPaid,
            bookingId: booking.id,
            paymentId: paymentId,
            razorpayOrderId: paymentMeta?.orderId || null,
            date: todayStr,
            accountEmail: accountEmail,
            ownerId: ownerRecipient,
            status: 'confirmed',
            payoutStatus: 'Room Fee -> Owner (Zero Brokerage · ₹0 Platform Fee)',
            resident: { ...residentDetails, email: accountEmail }
          };

          state.activeBooking = confirmedBooking;
          if (!Array.isArray(state.allBookings)) state.allBookings = [];
          state.allBookings.unshift(confirmedBooking);

          // 1. NOTIFY THE RESPECTIVE PG OWNER ONLY
          const ownerNotif = {
            id: Date.now(),
            recipient: ownerRecipient,
            title: `🏠 New Online Room Booking: ${item.title}`,
            msg: `New resident ${residentDetails.name} (Phone: +91 ${residentDetails.phone}, Native: ${residentDetails.nativePlace}) booked a room online in "${item.title}" (${item.roomType || 'Single Room'}). Room Rent: ₹${booking.rentAmount.toLocaleString('en-IN')}${discountAppliedPercent > 0 ? ` (${discountAppliedPercent}% first-time discount applied)` : ''} (No Brokerage · ₹0 Platform Fee). Booking ID: ${booking.id}.`,
            date: todayStr,
            read: false,
            isWarning: false
          };
          state.notifications.unshift(ownerNotif);

          // 2. ALSO NOTIFY THE RESIDENT
          const residentNotif = {
            id: Date.now() + 1,
            recipient: accountEmail,
            title: `🎉 Room Booking Confirmed: ${item.title}`,
            msg: `Your online booking for "${item.title}" (${item.roomType || 'Single Room'}) is confirmed (Room Rent: ₹${booking.rentAmount.toLocaleString('en-IN')} + ₹${booking.platformFee} Platform Fee, Total Paid: ₹${totalPaid.toLocaleString('en-IN')}). Download your PgHub Online Booking Proof (PDF) from Home to present to the PG Owner.`,
            date: todayStr,
            read: false,
            isWarning: false
          };
          state.notifications.unshift(residentNotif);

          saveState();
          updateNotificationsUI();
          renderBookingBillBanner();

          await syncDb('save_booking_and_payment', {
            booking: confirmedBooking,
            payment: paymentMeta?.paymentRecord || null,
            residentUuid: state.supabaseSession?.user?.id || null,
            notifications: [ownerNotif, residentNotif]
          });

          showAlert("Booking Confirmed!", `Thank you for using PgHub! Payment of ₹${totalPaid.toLocaleString('en-IN')} is complete (including ₹${booking.platformFee} Platform Fee). Your official PgHub Online Room Booking Proof (PDF) is ready to download.`);
          navigateUser('home');
        }
      });
    }

    function embedPdfImageAsset(doc, selectors, x, y, w, h) {
      let el = null;
      for (const selector of selectors) {
        const candidate = document.querySelector(selector);
        if (candidate && candidate.complete && candidate.naturalWidth > 0) {
          el = candidate;
          break;
        }
      }
      if (!el) {
        for (const selector of selectors) {
          const candidate = document.querySelector(selector);
          if (candidate) {
            el = candidate;
            break;
          }
        }
      }
      if (!el) return false;
      try {
        doc.addImage(el, 'JPEG', x, y, w, h);
        return true;
      } catch {
        try {
          const c = document.createElement('canvas');
          c.width = el.naturalWidth || 120;
          c.height = el.naturalHeight || 120;
          const ctx = c.getContext('2d');
          ctx.drawImage(el, 0, 0, c.width, c.height);
          doc.addImage(c.toDataURL('image/jpeg', 0.95), 'JPEG', x, y, w, h);
          return true;
        } catch (err) {
          console.warn('PDF image embed skipped:', err);
          return false;
        }
      }
    }

    // OFFICIAL ONLINE ROOM BOOKING PROOF & CHECK-IN PASS PDF GENERATOR
    function downloadPdfInvoice() {
      if (!window.jspdf || !window.jspdf.jsPDF) {
        showAlert("PDF Tool Loading", "Document generator is initializing. Please try again in a moment.");
        return;
      }
      const { jsPDF } = window.jspdf;
      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

      const b = state.activeBooking;
      const currentIdentity = getAccountIdentity(state.currentUser);
      const bookingOwner = String(b?.accountEmail || b?.resident?.email || '').trim().toLowerCase();
      if (!b || !b.pg || !isUserLoggedIn() || (bookingOwner && bookingOwner !== currentIdentity)) {
        showAlert("No Active Booking", "No confirmed booking was found for your logged-in account.");
        return;
      }

      const pg = b.pg;
      const res = b.resident || {
        name: state.currentUser?.name || 'Resident Member',
        phone: 'Not provided',
        email: currentIdentity,
        nativePlace: 'Not specified',
        purpose: 'Accommodation Booking',
        reason: 'Resident Stay'
      };

      const contact = getOwnerContact(pg);
      const invoiceNo = `PGHUB-BK-${new Date().getFullYear()}-${String(b.bookingId || Date.now()).replace(/\D/g, '').slice(-6) || String(Date.now()).slice(-6)}`;
      const issueDate = b.date || new Date().toISOString().split('T')[0];
      const roomRent = Number(b.rentAmount || pg.price) || 8000;
      const paymentId = b.paymentId || `rzp_pay_${Date.now().toString().slice(-8)}`;

      // Calculate stay tenure (1 month initial tenure)
      const startDate = new Date();
      const endDate = new Date(startDate);
      endDate.setMonth(endDate.getMonth() + 1);
      const dateOpts = { day: '2-digit', month: 'short', year: 'numeric' };
      const stayPeriod = `${startDate.toLocaleDateString('en-GB', dateOpts)} to ${endDate.toLocaleDateString('en-GB', dateOpts)}`;

      // -------------------------------------------------------------
      // 1. BRAND HEADER (Dark Indigo #1e1b4b)
      // -------------------------------------------------------------
      doc.setFillColor(30, 27, 75);
      doc.rect(0, 0, 210, 32, 'F');

      // Accent gold line
      doc.setFillColor(234, 179, 8);
      doc.rect(0, 32, 210, 1.5, 'F');

      const headerLogoDrawn = embedPdfImageAsset(
        doc,
        ['header img.brand-logo', 'img.brand-logo', 'img[src*="pghub-logo"]', 'img[src*="imgg"]'],
        14,
        6,
        20,
        20
      );

      const brandX = headerLogoDrawn ? 38 : 14;
      doc.setTextColor(255, 255, 255);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(20);
      doc.text("PgHub", brandX, 14.5);

      doc.setFontSize(8.5);
      doc.setFont("helvetica", "normal");
      doc.setTextColor(226, 232, 240);
      doc.text("Official Online Room Booking Proof & Check-in Pass", brandX, 21);
      doc.setFontSize(7);
      doc.setTextColor(203, 213, 225);
      doc.text("PgHub Verified Accommodations Network  ·  Tamil Nadu, India", brandX, 26.5);

      // Top-right Booking Metadata
      doc.setFontSize(8);
      doc.setTextColor(255, 255, 255);
      doc.setFont("helvetica", "bold");
      doc.text(`BOOKING REF: ${invoiceNo}`, 196, 12, { align: "right" });
      doc.setFont("helvetica", "normal");
      doc.setTextColor(203, 213, 225);
      doc.text(`Booked On: ${issueDate}`, 196, 17.5, { align: "right" });

      // Verified Online Badge
      doc.setFillColor(16, 185, 129);
      doc.roundedRect(142, 20.5, 54, 7, 1.5, 1.5, 'F');
      doc.setTextColor(255, 255, 255);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(7.8);
      doc.text("BOOKED ONLINE", 169, 25.3, { align: "center" });

      // -------------------------------------------------------------
      // 2. OWNER & RESIDENT PROOF DIRECTIVE
      // -------------------------------------------------------------
      doc.setFillColor(238, 242, 255);
      doc.roundedRect(14, 37, 182, 15, 1.5, 1.5, 'F');
      doc.setDrawColor(199, 210, 254);
      doc.setLineWidth(0.3);
      doc.roundedRect(14, 37, 182, 15, 1.5, 1.5, 'D');

      doc.setTextColor(67, 56, 202);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(7.8);
      doc.text("ONLINE ROOM BOOKING PROOF (FOR PG OWNER & RESIDENT CHECK-IN):", 18, 42.2);
      doc.setTextColor(30, 41, 59);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7.3);
      const directiveLines = doc.splitTextToSize(
        "Present this official PgHub Online Booking Proof alongside valid Government Photo ID (Aadhaar / Voter ID / Passport) to verify online room reservation at the PG property reception.",
        174
      ).slice(0, 2);
      doc.text(directiveLines, 18, 46.8);

      // -------------------------------------------------------------
      // 3. DUAL DETAILS CARDS: RESIDENT (LEFT) & OWNER/PROPERTY (RIGHT)
      // -------------------------------------------------------------
      const cardTop = 56;
      const cardHeight = 90;

      // Left Card: Resident Information
      doc.setFillColor(248, 250, 252);
      doc.roundedRect(14, cardTop, 89, cardHeight, 2, 2, 'F');
      doc.setDrawColor(226, 232, 240);
      doc.roundedRect(14, cardTop, 89, cardHeight, 2, 2, 'D');

      doc.setFillColor(79, 70, 229);
      doc.rect(14, cardTop, 89, 7.5, 'F');
      doc.setTextColor(255, 255, 255);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(7.5);
      doc.text("RESIDENT / OCCUPANT DETAILS", 18, cardTop + 5);

      let leftY = cardTop + 13;
      const renderLeftField = (label, val, isBold = false) => {
        doc.setFont("helvetica", "normal");
        doc.setFontSize(7.2);
        doc.setTextColor(100, 116, 139);
        doc.text(label, 18, leftY);
        doc.setTextColor(15, 23, 42);
        doc.setFont("helvetica", isBold ? "bold" : "normal");
        const wrapped = doc.splitTextToSize(String(val || 'N/A'), 55).slice(0, 2);
        doc.text(wrapped, 44, leftY);
        leftY += Math.max(6.8, wrapped.length * 3.8 + 2.8);
      };

      renderLeftField("Full Name:", res.name || 'Resident', true);
      renderLeftField("Contact No:", `+91 ${res.phone || 'N/A'}`, true);
      renderLeftField("Email ID:", String(res.email || currentIdentity));
      renderLeftField("Origin City:", String(res.nativePlace || 'Tamil Nadu'), true);
      renderLeftField("Purpose:", String(res.purpose || 'Working Professional'));

      if (leftY <= cardTop + 70) {
        doc.setFont("helvetica", "normal");
        doc.setFontSize(7.2);
        doc.setTextColor(100, 116, 139);
        doc.text("Stay Note:", 18, leftY);
        doc.setTextColor(51, 65, 85);
        const splitRes = doc.splitTextToSize(String(res.reason || 'Online PG room reservation'), 80).slice(0, 2);
        doc.text(splitRes, 18, leftY + 4);
      }

      doc.setFillColor(220, 252, 231);
      doc.roundedRect(18, cardTop + cardHeight - 10, 81, 6.5, 1, 1, 'F');
      doc.setTextColor(22, 101, 52);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(6.8);
      doc.text("ID & ONLINE ROOM BOOKING VERIFIED", 58.5, cardTop + cardHeight - 5.6, { align: "center" });

      // Right Card: PG Property & Owner Information
      doc.setFillColor(248, 250, 252);
      doc.roundedRect(107, cardTop, 89, cardHeight, 2, 2, 'F');
      doc.setDrawColor(226, 232, 240);
      doc.roundedRect(107, cardTop, 89, cardHeight, 2, 2, 'D');

      doc.setFillColor(30, 41, 59);
      doc.rect(107, cardTop, 89, 7.5, 'F');
      doc.setTextColor(255, 255, 255);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(7.5);
      doc.text("PG PROPERTY & OWNER DETAILS", 111, cardTop + 5);

      let rightY = cardTop + 13;
      const renderRightField = (label, val, isBold = false) => {
        if (rightY > cardTop + cardHeight - 5) return;
        doc.setFont("helvetica", "normal");
        doc.setFontSize(7.2);
        doc.setTextColor(100, 116, 139);
        doc.text(label, 111, rightY);
        doc.setTextColor(15, 23, 42);
        doc.setFont("helvetica", isBold ? "bold" : "normal");
        const wrapped = doc.splitTextToSize(String(val || 'N/A'), 55).slice(0, 2);
        doc.text(wrapped, 137, rightY);
        rightY += Math.max(6.8, wrapped.length * 3.8 + 2.8);
      };

      renderRightField("Property:", pg.title || 'PG Accommodation', true);
      renderRightField("Room Type:", pg.roomType || 'Single Room', true);
      renderRightField("Location:", pg.location || 'Tamil Nadu');
      renderRightField("PG Owner:", contact.name || contact.email || 'Verified Owner', true);
      renderRightField("Owner Phone:", contact.phone || 'Not provided');
      renderRightField("Owner Email:", contact.email || 'DarkGenisisApex@gmail.com');
      renderRightField("Stay Tenure:", `${stayPeriod} (1 Mo)`);
      renderRightField("House Rules:", pg.rules || 'Standard house rules apply.');

      // -------------------------------------------------------------
      // 4. ONLINE ROOM BOOKING SUMMARY TABLE (NO PLATFORM FEE SHOWN)
      // -------------------------------------------------------------
      const tableTop = 151;
      doc.setFillColor(30, 41, 59);
      doc.rect(14, tableTop, 182, 8, 'F');
      doc.setTextColor(255, 255, 255);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(7.5);
      doc.text("ACCOMMODATION / ROOM BOOKING ITEM", 18, tableTop + 5.3);
      doc.text("TENURE", 108, tableTop + 5.3);
      doc.text("STATUS", 150, tableTop + 5.3, { align: "right" });
      doc.text("ROOM RENT", 192, tableTop + 5.3, { align: "right" });

      // Row 1: Booked PG Room
      doc.setFillColor(255, 255, 255);
      doc.rect(14, tableTop + 8, 182, 11, 'F');
      doc.setDrawColor(226, 232, 240);
      doc.line(14, tableTop + 19, 196, tableTop + 19);
      doc.setTextColor(15, 23, 42);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(8);
      const roomLine = doc.splitTextToSize(`${pg.title || 'PG Room'} (${pg.roomType || 'Single Room'})`, 84).slice(0, 2);
      doc.text(roomLine, 18, tableTop + (roomLine.length > 1 ? 12.2 : 14.8));
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7.5);
      doc.text("1 Month", 108, tableTop + 14.8);
      doc.setTextColor(16, 185, 129);
      doc.setFont("helvetica", "bold");
      doc.text("Booked Online", 150, tableTop + 14.8, { align: "right" });
      doc.setTextColor(15, 23, 42);
      doc.text(`Rs. ${roomRent.toLocaleString('en-IN')}`, 192, tableTop + 14.8, { align: "right" });

      // Row 2: Online Verification Proof
      doc.setFillColor(248, 250, 252);
      doc.rect(14, tableTop + 19, 182, 8, 'F');
      doc.line(14, tableTop + 27, 196, tableTop + 27);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7.5);
      doc.setTextColor(71, 85, 105);
      doc.text("PgHub Online Room Reservation & Owner Verification Proof", 18, tableTop + 24.3);
      doc.text("Check-in", 108, tableTop + 24.3);
      doc.text("Confirmed", 150, tableTop + 24.3, { align: "right" });
      doc.text("Verified", 192, tableTop + 24.3, { align: "right" });

      // Total Paid Room Rent Block
      doc.setFillColor(238, 242, 255);
      doc.rect(14, tableTop + 27, 182, 11.5, 'F');
      doc.setDrawColor(199, 210, 254);
      doc.rect(14, tableTop + 27, 182, 11.5, 'D');

      doc.setFont("helvetica", "bold");
      doc.setFontSize(9);
      doc.setTextColor(30, 27, 75);
      doc.text("ONLINE ROOM BOOKING AMOUNT SETTLED:", 18, tableTop + 34.3);
      doc.setFontSize(11);
      doc.setTextColor(79, 70, 229);
      doc.text(`Rs. ${roomRent.toLocaleString('en-IN')}`, 192, tableTop + 34.5, { align: "right" });

      // -------------------------------------------------------------
      // 5. PAYMENT SETTLEMENT & OWNER VERIFICATION AUDIT CARD
      // -------------------------------------------------------------
      const auditTop = 196;
      doc.setFillColor(248, 250, 252);
      doc.roundedRect(14, auditTop, 182, 34, 2, 2, 'F');
      doc.setDrawColor(226, 232, 240);
      doc.roundedRect(14, auditTop, 182, 34, 2, 2, 'D');

      doc.setFont("helvetica", "bold");
      doc.setFontSize(8);
      doc.setTextColor(15, 23, 42);
      doc.text("ONLINE PAYMENT & OWNER VERIFICATION LOG", 18, auditTop + 6.5);

      doc.setFont("helvetica", "normal");
      doc.setFontSize(7.5);
      doc.setTextColor(100, 116, 139);
      doc.text("Payment Gateway:", 18, auditTop + 13);
      doc.setTextColor(15, 23, 42);
      doc.text("Razorpay Standard Secured Gateway", 52, auditTop + 13);

      doc.setTextColor(100, 116, 139);
      doc.text("Payment / Txn ID:", 18, auditTop + 19.5);
      doc.setTextColor(15, 23, 42);
      doc.setFont("helvetica", "bold");
      doc.text(String(paymentId).slice(0, 36), 52, auditTop + 19.5);

      doc.setFont("helvetica", "normal");
      doc.setTextColor(100, 116, 139);
      doc.text("Booking Order ID:", 18, auditTop + 26);
      doc.setTextColor(15, 23, 42);
      doc.text(String(b.bookingId || invoiceNo).slice(0, 36), 52, auditTop + 26);

      // Digital Seal Stamp (Right)
      doc.setFillColor(236, 253, 245);
      doc.setDrawColor(16, 185, 129);
      doc.roundedRect(138, auditTop + 5, 54, 24, 2, 2, 'FD');
      doc.setTextColor(16, 185, 129);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(7.6);
      doc.text("ONLINE PROOF", 165, auditTop + 12.5, { align: "center" });
      doc.setFontSize(6.8);
      doc.setTextColor(22, 101, 52);
      doc.text("Verified for PG Owner", 165, auditTop + 18, { align: "center" });
      doc.text("Room Booking Confirmed", 165, auditTop + 23.2, { align: "center" });

      // -------------------------------------------------------------
      // 6. OFFICIAL COMPANY FOOTER WITH DGA LOGO
      // -------------------------------------------------------------
      doc.setFillColor(217, 119, 6);
      doc.rect(0, 263, 210, 1, 'F');
      doc.setFillColor(241, 245, 249);
      doc.rect(0, 264, 210, 33, 'F');

      doc.setFillColor(255, 255, 255);
      doc.setDrawColor(217, 119, 6);
      doc.roundedRect(14, 268.5, 18, 18, 2, 2, 'FD');
      const footerLogoDrawn = embedPdfImageAsset(
        doc,
        ['.dga-tech-brand-banner img', 'img[src*="dga-logo"]', '.dga-header-badge img'],
        14.6,
        269.1,
        16.8,
        16.8
      );

      const footerTextX = footerLogoDrawn ? 36 : 14;
      doc.setFont("helvetica", "bold");
      doc.setFontSize(8.8);
      doc.setTextColor(30, 27, 75);
      doc.text("Product of Dark Genesis Apex (DGA Tech)", footerTextX, 273.5);

      doc.setFont("helvetica", "italic");
      doc.setFontSize(7.2);
      doc.setTextColor(146, 64, 14);
      doc.text("\"A powerful new beginning that rises to the highest level.\"", footerTextX, 278.5);

      doc.setFont("helvetica", "normal");
      doc.setFontSize(6.8);
      doc.setTextColor(71, 85, 105);
      doc.text("Support: DarkGenisisApex@gmail.com  ·  +91 9176287736  ·  Tamil Nadu, India", footerTextX, 284);

      doc.setFont("helvetica", "normal");
      doc.setFontSize(6.4);
      doc.setTextColor(100, 116, 139);
      doc.text("Official PgHub online room booking proof for PG Owner & Resident verification.  ·  DarkGenisisApex@gmail.com", footerTextX, 289.5);

      // Download file
      doc.save(`${invoiceNo}_${String(pg.title || 'PG').replace(/\s+/g, '_')}.pdf`);
      showAlert("Booking Proof Downloaded", `Official Online Room Booking Proof (${invoiceNo}.pdf) has been downloaded.`);
    }

    function toggleOwnerOtherFields() {
      const selectFields = [
        ['add-gender', 'add-gender-other'],
        ['add-sharing', 'add-sharing-other'],
        ['add-food', 'add-food-other'],
        ['add-target', 'add-target-other']
      ];

      selectFields.forEach(([selectId, inputId, wrapperId = inputId]) => {
        const select = document.getElementById(selectId);
        const input = document.getElementById(inputId);
        const wrapper = document.getElementById(wrapperId);
        if (!select || !input || !wrapper) return;
        const show = select.value === 'Other';
        wrapper.classList.toggle('hidden', !show);
        input.required = show;
        if (!show) input.value = '';
      });

      const isOtherRoomType = Boolean(document.querySelector('input[name="add-room-type"][value="Other"]:checked'));
      const roomTypeInput = document.getElementById('add-room-type-other');
      const roomTypeWrap = document.getElementById('add-room-type-other-wrap');
      if (roomTypeWrap) roomTypeWrap.classList.toggle('hidden', !isOtherRoomType);
      if (roomTypeInput) {
        roomTypeInput.required = isOtherRoomType;
        if (!isOtherRoomType) roomTypeInput.value = '';
      }

      const featureInput = document.getElementById('add-feature-other');
      const featureToggle = document.getElementById('add-feature-other-toggle');
      const hasOtherFeature = Boolean(featureToggle?.checked);
      if (featureInput) {
        featureInput.classList.toggle('hidden', !hasOtherFeature);
        featureInput.required = hasOtherFeature;
        if (!hasOtherFeature) featureInput.value = '';
      }
    }

    // Plan card interaction for listing plan and featuring
    function selectListingPlan(planId) {
      const planSelect = document.getElementById('listing-plan-select');
      if (planSelect) planSelect.value = planId;
      document.querySelectorAll('#listing-plan-cards .plan-card').forEach(c => {
        const isMatch = c.getAttribute('data-plan') === planId;
        c.style.borderColor = isMatch ? 'var(--primary)' : 'var(--border)';
        c.style.background = isMatch ? '#eef2ff' : '';
        c.classList.toggle('selected-plan', isMatch);
        c.style.background = isMatch ? '#eef2ff' : '#ffffff';
        c.style.boxShadow = isMatch ? '0 0 0 3px rgba(79,70,229,0.18)' : 'none';
        const radio = c.querySelector('input[type=radio]');
        if (radio) radio.checked = isMatch;
      });
      updateListingTotal();
    }

    function selectFeaturingPlan(featId) {
      const featSelect = document.getElementById('featuring-plan-select');
      if (featSelect) featSelect.value = featId;
      document.querySelectorAll('.plan-card[data-feat]').forEach(c => {
        const isMatch = c.getAttribute('data-feat') === featId;
        c.style.borderColor = isMatch ? '#f59e0b' : 'var(--border)';
        c.style.background = isMatch ? '#fffbeb' : '';
        c.classList.toggle('selected-feat', isMatch);
        c.style.background = isMatch ? '#fffbeb' : '#ffffff';
        c.style.boxShadow = isMatch ? '0 0 0 3px rgba(245,158,11,0.18)' : 'none';
        const radio = c.querySelector('input[type=radio]');
        if (radio) radio.checked = isMatch;
      });
      updateListingTotal();
    }

    function updateOwnerDiscountPreview() {
      const previewEl = document.getElementById('owner-discounted-rent-preview');
      if (!previewEl) return;
      const rent = Number(document.getElementById('add-price')?.value || 0);
      const pct = Number(document.getElementById('add-discount')?.value || 0);
      if (!Number.isFinite(rent) || rent <= 0) {
        previewEl.innerHTML = pct > 0
          ? `<div style="font-size:0.7rem; font-weight:700; color:var(--muted); text-transform:uppercase;">After ${pct}% 1st-Stay Discount</div><div style="font-size:0.86rem; font-weight:700; color:var(--primary);">Enter monthly rent to calculate</div>`
          : `<div style="font-size:0.7rem; font-weight:700; color:var(--muted); text-transform:uppercase;">Discounted 1st-Stay Rent</div><div style="font-size:0.86rem; font-weight:700; color:var(--muted);">No discount (0%)</div>`;
        return;
      }
      if (pct > 0) {
        const discounted = Math.max(0, Math.round(rent * (1 - pct / 100)));
        const savings = rent - discounted;
        previewEl.style.background = '#ecfdf5';
        previewEl.style.borderColor = '#6ee7b7';
        previewEl.innerHTML = `<div style="font-size:0.7rem; font-weight:700; color:#047857; text-transform:uppercase; letter-spacing:0.03em;">After ${pct}% 1st-Stay Discount</div><div style="display:flex; align-items:baseline; gap:6px; flex-wrap:wrap;"><strong style="font-size:1rem; font-weight:900; color:#047857;">₹${discounted.toLocaleString('en-IN')}</strong><s style="font-size:0.76rem; color:var(--muted);">₹${rent.toLocaleString('en-IN')}</s><span style="font-size:0.7rem; color:#065f46; font-weight:700;">(-₹${savings.toLocaleString('en-IN')})</span></div>`;
      } else {
        previewEl.style.background = '#f8fafc';
        previewEl.style.borderColor = '#cbd5e1';
        previewEl.innerHTML = `<div style="font-size:0.7rem; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:0.03em;">Discounted 1st-Stay Rent</div><div style="font-size:0.92rem; font-weight:800; color:var(--text);">₹${rent.toLocaleString('en-IN')} <span style="font-size:0.72rem; font-weight:600; color:var(--muted);">(No discount)</span></div>`;
      }
    }

    function selectDiscountOffer(percentVal) {
      const valStr = String(Number(percentVal || 0));
      const hiddenInput = document.getElementById('add-discount');
      if (hiddenInput) hiddenInput.value = valStr;
      document.querySelectorAll('#discount-offer-cards .plan-card[data-discount]').forEach(c => {
        const isMatch = c.getAttribute('data-discount') === valStr;
        c.classList.toggle('selected-discount', isMatch);
        c.style.borderColor = isMatch ? '#059669' : 'var(--border)';
        c.style.background = isMatch ? '#ecfdf5' : '#ffffff';
        c.style.boxShadow = isMatch ? '0 0 0 2px rgba(5,150,105,0.18)' : 'none';
      });
      updateOwnerDiscountPreview();
    }

    function setPgListingRating(val) {
      const ratingVal = Math.min(5, Math.max(1, Number(val || 5)));
      const inputEl = document.getElementById('add-rating');
      if (inputEl) inputEl.value = String(ratingVal);
      document.querySelectorAll('#pg-listing-star-picker .rating-choice-btn').forEach(btn => {
        const btnVal = Number(btn.getAttribute('data-val'));
        btn.classList.toggle('active', btnVal === ratingVal);
      });
    }
    window.setPgListingRating = setPgListingRating;

    function initPlanCards() {
      const currentPlan = document.getElementById('listing-plan-select')?.value || 'month_3';
      const currentFeat = document.getElementById('featuring-plan-select')?.value || '';
      const currentDisc = document.getElementById('add-discount')?.value || '0';
      selectListingPlan(currentPlan);
      selectFeaturingPlan(currentFeat);
      selectDiscountOffer(currentDisc);
      document.querySelectorAll('#listing-plan-cards .plan-card').forEach(card => {
        card.onclick = () => selectListingPlan(card.getAttribute('data-plan'));
      });
      document.querySelectorAll('#featuring-plan-cards .plan-card, .plan-card[data-feat]').forEach(card => {
        card.onclick = () => selectFeaturingPlan(card.getAttribute('data-feat') || '');
      });
      document.querySelectorAll('#discount-offer-cards .plan-card[data-discount]').forEach(card => {
        card.onclick = () => selectDiscountOffer(card.getAttribute('data-discount') || '0');
      });
    }

    function updateListingTotal() {
      const planPrices = { month_1: 9, month_3: 29, month_6: 59, month_12: 99 };
      const featPrices = { '': 0, feat_1m: 49, feat_2m: 89, feat_3m: 129, feat_week: 49, feat_month: 49, feat_3month: 129 };
      const planId = document.getElementById('listing-plan-select')?.value || 'month_3';
      const featId = document.getElementById('featuring-plan-select')?.value || '';
      const total = (planPrices[planId] ?? 9) + (featPrices[featId] ?? 0);
      const el = document.getElementById('listing-total-display');
      if (el) el.innerText = '₹' + total.toLocaleString('en-IN');
      const btn = document.getElementById('owner-add-submit-btn');
      if (btn) btn.innerHTML = `<i data-lucide="credit-card" style="width:18px;height:18px;display:inline-block;vertical-align:middle;margin-right:6px;"></i> Pay ₹${total.toLocaleString('en-IN')} (Launching Offer) &amp; Submit for Admin Review`;
      if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
    }

    window.selectListingPlan = selectListingPlan;
    window.selectFeaturingPlan = selectFeaturingPlan;
    window.selectDiscountOffer = selectDiscountOffer;
    window.updateOwnerDiscountPreview = updateOwnerDiscountPreview;
    window.updateListingTotal = updateListingTotal;
    window.initPlanCards = initPlanCards;

    // OWNER ADD PG FLOW WITH TERMS AGREEMENT
    function openOwnerAddPgFlow() {
      if (!isUserLoggedIn() || state.currentUser?.role !== 'owner') {
        state.pendingAuthAction = () => {
          switchPortal('owner');
          openOwnerAddPgFlow();
        };
        openOwnerLoginPage();
        return;
      }
      // Reset edit mode
      const editIdEl = document.getElementById('add-listing-edit-id');
      if (editIdEl) editIdEl.value = '';
      const modalTitle = document.getElementById('owner-add-modal-title');
      if (modalTitle) modalTitle.innerText = 'Submit Property for Review';
      const planSection = document.getElementById('owner-add-plan-section');
      if (planSection) planSection.classList.remove('hidden');
      const submitBtn = document.getElementById('owner-add-submit-btn');
      if (submitBtn) {
        submitBtn.innerHTML = '<i data-lucide="credit-card" style="width: 18px; height: 18px; display: inline-block; vertical-align: middle; margin-right: 6px;"></i> Proceed to Payment &amp; Submit for Admin Review';
      }
      const form = document.getElementById('add-pg-form');
      if (form) form.reset();
      selectDiscountOffer(0);
      setPgListingRating(5);
      updateOwnerDiscountPreview();
      const imgFileEl = document.getElementById('add-img-files');
      if (imgFileEl) imgFileEl.required = true;
      state.uploadedImagesBase64 = [];
      const thumbContainer = document.getElementById('upload-thumb-container');
      if (thumbContainer) thumbContainer.innerHTML = '';

      const checkbox = document.getElementById('owner-pre-add-terms-agree');
      if (checkbox) checkbox.checked = false;
      const proceedBtn = document.getElementById('btn-proceed-add-pg');
      if (proceedBtn) proceedBtn.disabled = true;
      openModal('modal-owner-terms-agreement');
    }

    function toggleProceedAddPgBtn() {
      const checkbox = document.getElementById('owner-pre-add-terms-agree');
      const proceedBtn = document.getElementById('btn-proceed-add-pg');
      if (proceedBtn) proceedBtn.disabled = !checkbox?.checked;
    }

    function confirmTermsAndOpenAddPg() {
      closeModal('modal-owner-terms-agreement');
      const editIdEl = document.getElementById('add-listing-edit-id');
      if (editIdEl) editIdEl.value = '';
      const modalTitle = document.getElementById('owner-add-modal-title');
      if (modalTitle) modalTitle.innerText = 'Submit Property for Review';
      const planSection = document.getElementById('owner-add-plan-section');
      if (planSection) planSection.classList.remove('hidden');
      const submitBtn = document.getElementById('owner-add-submit-btn');
      if (submitBtn) {
        submitBtn.innerHTML = '<i data-lucide="credit-card" style="width: 18px; height: 18px; display: inline-block; vertical-align: middle; margin-right: 6px;"></i> Proceed to Payment &amp; Submit for Admin Review';
      }
      const imgFileEl = document.getElementById('add-img-files');
      if (imgFileEl) imgFileEl.required = true;
      openModal('modal-owner-add-pg');
      setTimeout(() => { initPlanCards(); updateListingTotal(); }, 100);
      if (window.lucide) window.lucide.createIcons();
    }

    // OWNER EDIT PG MODAL (FREE OF CHARGE - PENDING ADMIN REVIEW)
    function openOwnerEditPgModal(pgId) {
      if (!isUserLoggedIn() || state.currentUser?.role !== 'owner') {
        showAlert('Owner Login Required', 'Please log in as a PG owner to edit your listing details.');
        return;
      }
      const listing = (state.ownerListings || []).find(l => String(l.id) === String(pgId)) ||
                      state.pgs.find(l => String(l.id) === String(pgId));
      if (!listing) {
        showAlert('Listing Not Found', 'Could not locate listing details to edit.');
        return;
      }

      const form = document.getElementById('add-pg-form');
      if (form) form.reset();
      selectDiscountOffer(0);
      setPgListingRating(5);
      updateOwnerDiscountPreview();

      const editIdEl = document.getElementById('add-listing-edit-id');
      if (editIdEl) editIdEl.value = listing.id;

      const titleEl = document.getElementById('add-title');
      if (titleEl) titleEl.value = listing.title || '';
      const priceEl = document.getElementById('add-price');
      if (priceEl) priceEl.value = listing.price || '';
      const discountVal = Number(listing.discountPercent ?? listing.attributes?.discountPercent ?? 0);
      selectDiscountOffer(discountVal);
      updateOwnerDiscountPreview();
      const rulesEl = document.getElementById('add-rules');
      if (rulesEl) rulesEl.value = listing.rules || '';

      const locStr = String(listing.location || '');
      const parts = locStr.split(',').map(s => s.trim());
      const areaEl = document.getElementById('add-area');
      const cityEl = document.getElementById('add-city');
      if (parts.length >= 2) {
        if (areaEl) areaEl.value = parts[0];
        if (cityEl) cityEl.value = parts[1];
      } else {
        if (areaEl) areaEl.value = locStr;
      }
      const imgFileEl = document.getElementById('add-img-files');
      if (imgFileEl) imgFileEl.required = false;

      const existingTypes = getItemRoomTypes(listing);
      const rTypeBoxes = document.querySelectorAll('input[name="add-room-type"]');
      const standardRoomValues = Array.from(rTypeBoxes).map(cb => cb.value).filter(v => v !== 'Other');
      rTypeBoxes.forEach(cb => {
        cb.checked = cb.value !== 'Other' && existingTypes.includes(cb.value);
      });
      const customRoomTypes = existingTypes.filter(t => !standardRoomValues.includes(t));
      const otherCb = document.querySelector('input[name="add-room-type"][value="Other"]');
      const otherInput = document.getElementById('add-room-type-other');
      if (customRoomTypes.length > 0) {
        if (otherCb) otherCb.checked = true;
        if (otherInput) otherInput.value = customRoomTypes.join(', ');
      } else {
        if (otherCb) otherCb.checked = false;
        if (otherInput) otherInput.value = '';
      }

      const attr = listing.attributes || {};
      const setSelectOrOther = (selectId, otherId, val) => {
        const sel = document.getElementById(selectId);
        const oth = document.getElementById(otherId);
        if (!sel || !val) return;
        const options = Array.from(sel.options).map(o => o.value);
        if (options.includes(val)) {
          sel.value = val;
        } else {
          sel.value = 'Other';
          if (oth) oth.value = val;
        }
      };
      setSelectOrOther('add-gender', 'add-gender-other', attr.gender);
      setSelectOrOther('add-sharing', 'add-sharing-other', attr.sharing);
      setSelectOrOther('add-food', 'add-food-other', attr.food);
      setSelectOrOther('add-target', 'add-target-other', attr.target);

      toggleOwnerOtherFields();

      const roomFeatures = attr.roomFeatures || [];
      document.querySelectorAll('input[name="room-feature"]').forEach(cb => {
        cb.checked = roomFeatures.includes(cb.value);
      });
      const customFeatures = roomFeatures.filter(f => !Array.from(document.querySelectorAll('input[name="room-feature"]')).some(cb => cb.value === f));
      if (customFeatures.length > 0) {
        const otherCb = document.querySelector('input[name="room-feature"][value="Other"]');
        if (otherCb) otherCb.checked = true;
        const otherFeatInput = document.getElementById('add-feature-other');
        if (otherFeatInput) otherFeatInput.value = customFeatures.join(', ');
      }

      const facilities = attr.facilities || [];
      document.querySelectorAll('input[name="facility"]').forEach(cb => {
        cb.checked = facilities.includes(cb.value);
      });
      const extraFacilities = facilities.filter(f => !Array.from(document.querySelectorAll('input[name="facility"]')).some(cb => cb.value === f));
      const extraFacInput = document.getElementById('add-facilities');
      if (extraFacInput) extraFacInput.value = extraFacilities.join(', ');

      const contact = getOwnerContact(listing);
      const cName = document.getElementById('add-contact-name');
      if (cName) cName.value = contact.name || '';
      const cPhone = document.getElementById('add-contact-phone');
      if (cPhone) cPhone.value = contact.phone || '';
      const cEmail = document.getElementById('add-contact-email');
      if (cEmail) cEmail.value = contact.email || '';
      const cWeb = document.getElementById('add-contact-website');
      if (cWeb) cWeb.value = contact.website || '';

      const revInput = document.getElementById('add-reviews');
      if (revInput) revInput.value = attr.reviews || listing.reviews || '';
      setPgListingRating(listing.rating || attr.rating || 5);

      state.uploadedImagesBase64 = [...(listing.images || listing.imgs || [])];
      const thumbContainer = document.getElementById('upload-thumb-container');
      if (thumbContainer) {
        thumbContainer.innerHTML = '';
        state.uploadedImagesBase64.forEach(imgData => {
          const thumbnail = document.createElement('img');
          thumbnail.src = imgData;
          thumbnail.className = 'upload-thumb';
          thumbContainer.appendChild(thumbnail);
        });
      }

      const modalTitle = document.getElementById('owner-add-modal-title');
      if (modalTitle) modalTitle.innerText = 'Edit Property Details';
      const planSection = document.getElementById('owner-add-plan-section');
      if (planSection) planSection.classList.add('hidden');
      const submitBtn = document.getElementById('owner-add-submit-btn');
      if (submitBtn) {
        submitBtn.innerHTML = '<i data-lucide="check-circle" style="width: 18px; height: 18px; display: inline-block; vertical-align: middle; margin-right: 6px;"></i> Save Changes &amp; Submit for Admin Review';
      }

      openModal('modal-owner-add-pg');
      if (window.lucide) window.lucide.createIcons();
    }

    // OWNER ADD PG SUBMISSION
    async function handleOwnerAddPgSubmit(e) {
      e.preventDefault();
      if (!requireLogin('owner', () => document.getElementById('add-pg-form').requestSubmit())) return;
      if (state.uploadingImages) {
        showAlert("Images Still Processing", "Wait for the selected images to finish processing before submitting.");
        return;
      }
      if (state.uploadedImagesBase64.length === 0) {
        showAlert("Images Required", "Please upload at least 1 image (up to 3 images max).");
        return;
      }
      const selectedRoomFeatures = getCheckedValues('room-feature');
      const roomFeatures = selectedRoomFeatures.filter(feature => feature !== 'Other');
      if (selectedRoomFeatures.includes('Other')) {
        const customFeature = document.getElementById('add-feature-other')?.value?.trim();
        if (customFeature) roomFeatures.push(customFeature);
      }
      if (roomFeatures.length === 0) {
        showAlert("Room Feature Required", "Select at least one room feature or enter a custom feature.");
        return;
      }

      const selectedRoomTypes = getCheckedValues('add-room-type');
      const roomTypes = selectedRoomTypes.filter(rt => rt !== 'Other');
      if (selectedRoomTypes.includes('Other')) {
        const customRoomText = document.getElementById('add-room-type-other')?.value?.trim();
        if (customRoomText) {
          customRoomText.split(',').map(s => s.trim()).filter(Boolean).forEach(s => roomTypes.push(s));
        }
      }
      if (roomTypes.length === 0) {
        showAlert("Room Category Required", "Select at least one available room category for your listing.");
        return;
      }
      const uniqueRoomTypes = [...new Set(roomTypes)];
      const roomType = uniqueRoomTypes.join(', ');
      const selectedCity = document.getElementById('add-city')?.value?.trim() || 'Chennai';
      const city = selectedCity || 'Chennai';
      const area = document.getElementById('add-area')?.value?.trim() || '';
      const location = `${area}, ${city}, Tamil Nadu`;
      const selectedFacilities = getCheckedValues('facility');
      const otherFacilities = (document.getElementById('add-facilities')?.value || '').split(',').map(value => value.trim()).filter(Boolean);
      const contact = {
        name: document.getElementById('add-contact-name')?.value?.trim() || '',
        phone: document.getElementById('add-contact-phone')?.value?.trim() || '',
        email: document.getElementById('add-contact-email')?.value?.trim() || '',
        website: document.getElementById('add-contact-website')?.value?.trim() || ''
      };
      const mapUrl = `https://maps.google.com/maps?q=${encodeURIComponent(location)}&t=&z=13&ie=UTF8&iwloc=&output=embed`;
      const discountPercent = Number(document.getElementById('add-discount')?.value || 0);
      const listingAttributes = {
        gender: document.getElementById('add-gender')?.value === 'Other' ? document.getElementById('add-gender-other')?.value?.trim() : document.getElementById('add-gender')?.value,
        sharing: document.getElementById('add-sharing')?.value === 'Other' ? document.getElementById('add-sharing-other')?.value?.trim() : document.getElementById('add-sharing')?.value,
        food: document.getElementById('add-food')?.value === 'Other' ? document.getElementById('add-food-other')?.value?.trim() : document.getElementById('add-food')?.value,
        roomTypes: uniqueRoomTypes,
        roomFeatures,
        target: document.getElementById('add-target')?.value === 'Other' ? document.getElementById('add-target-other')?.value?.trim() : document.getElementById('add-target')?.value,
        facilities: [...selectedFacilities, ...otherFacilities],
        ownerContact: contact,
        discountPercent,
        mapUrl,
        rating: Math.min(5, Math.max(1, Number(document.getElementById('add-rating')?.value || 5))),
        reviews: document.getElementById('add-reviews')?.value?.trim() || ''
      };

      const newPgData = {
        title: document.getElementById('add-title')?.value?.trim() || 'PG Accommodation',
        location,
        price: Number(document.getElementById('add-price')?.value || 0),
        discountPercent,
        rating: listingAttributes.rating,
        roomType,
        roomTypes: uniqueRoomTypes,
        rules: document.getElementById('add-rules')?.value?.trim() || '',
        images: [...state.uploadedImagesBase64],
        attributes: listingAttributes
      };

      const editId = document.getElementById('add-listing-edit-id')?.value?.trim();
      if (editId) {
        // FREE EDIT FLOW - No payment required, directly update and submit for admin review!
        closeModal('modal-owner-add-pg');
        await finalizeOwnerListingUpdate(editId, newPgData);
        return;
      }

      // Determine selected listing plan and featuring add-on
      const selectedPlanId = document.getElementById('listing-plan-select')?.value || 'month_1';
      const selectedFeaturingId = document.getElementById('featuring-plan-select')?.value || '';
      const plan = LISTING_PLANS.find(p => p.id === selectedPlanId) || LISTING_PLANS[0];
      const featurePlan = FEATURING_PLANS.find(p => p.id === selectedFeaturingId) || null;
      const totalAmount = plan.price + (featurePlan ? featurePlan.price : 0);

      newPgData.listingPlan = selectedPlanId;
      newPgData.listingPlanLabel = plan.label;
      newPgData.isFeatured = Boolean(featurePlan);
      newPgData.featureDuration = featurePlan ? featurePlan.label : 'None';
      newPgData.listingDurationMonths = plan.months || 1;
      newPgData.totalPaid = totalAmount;
      newPgData.listingFeeLabel = `₹${totalAmount.toLocaleString('en-IN')} Paid (Launching Offer)`;
      newPgData.listingFeePaise = totalAmount * 100;

      closeModal('modal-owner-add-pg');
      openPaymentGateway({
        amount: totalAmount,
        baseAmount: plan.price,
        addonAmount: featurePlan ? featurePlan.price : 0,
        category: 'owner',
        property: newPgData.title,
        purpose: `PG Listing (${plan.label})${featurePlan ? ' + ' + featurePlan.label : ''} - ${newPgData.title}`,
        bookingId: null,
        onSuccess: async () => {
          await finalizeOwnerListingRegistration(newPgData);
        }
      });
    }

    async function finalizeOwnerListingRegistration(newPgData) {
      let createdListing = null;
      const feeLabel = newPgData.listingFeeLabel || '₹9 Paid (Launching Offer)';
      const feePaise = Number(newPgData.listingFeePaise) || 900;
      const ownerEmail = getAccountIdentity(state.currentUser);
      newPgData.ownerId = ownerEmail;

      // Primary server-side Supabase sync so Owner listings persist even with local or email sessions
      const syncRes = await syncDb('save_listing', {
        listing: {
          ...newPgData,
          imgs: newPgData.images,
          ownerId: ownerEmail,
          ownerContact: newPgData.attributes?.ownerContact || {},
          facilities: newPgData.attributes?.facilities || [],
          reviews: newPgData.attributes?.reviews || '',
          rating: newPgData.attributes?.rating || 5,
          listingFee: feeLabel,
          listingFeePaise: feePaise,
          visibleOnPortal: false,
          status: 'pending_review'
        },
        ownerEmail,
        ownerUuid: state.supabaseSession?.user?.id || null
      });
      if (syncRes?.ok && syncRes.listing) {
        createdListing = mapSupabaseListing(syncRes.listing);
        createdListing.listingFee = feeLabel;
        createdListing.status = 'pending_review';
        createdListing.visibleOnPortal = false;
      }

      // Direct Supabase client fallback if server function unavailable
      if (!createdListing && isSupabaseConfigured() && state.supabaseSession?.user?.id) {
        try {
          const { data: dbListing, error: dbError } = await supabaseClient
            .from('listings')
            .insert({
              owner_id: state.supabaseSession.user.id,
              owner_email: ownerEmail,
              title: newPgData.title,
              location: newPgData.location,
              room_type: newPgData.roomType,
              price: newPgData.price,
              rules: newPgData.rules,
              attributes: newPgData.attributes,
              status: 'pending_review',
              listing_fee_paise: feePaise,
              paid_at: new Date().toISOString()
            })
            .select()
            .single();

          if (!dbError && dbListing) {
            createdListing = {
              id: dbListing.id,
              title: dbListing.title,
              location: dbListing.location,
              price: Number(dbListing.price),
              roomType: dbListing.room_type,
              rules: dbListing.rules,
              images: newPgData.images,
              imgs: newPgData.images,
              ownerId: ownerEmail,
              attributes: dbListing.attributes,
              listingDurationMonths: newPgData.listingDurationMonths || 1,
              listingPlan: newPgData.listingPlan || 'month_1',
              featureDuration: newPgData.featureDuration || 'None',
              status: 'pending_review',
              visibleOnPortal: false,
              listingFee: feeLabel,
              createdAt: dbListing.created_at
            };
          }
        } catch (sbErr) {
          console.warn('Direct Supabase listing insert skipped:', sbErr);
        }
      }

      if (!createdListing) {
        createdListing = {
          id: `pg-owner-${Date.now()}`,
          title: newPgData.title,
          location: newPgData.location,
          price: newPgData.price,
          roomType: newPgData.roomType,
          rules: newPgData.rules,
          images: newPgData.images,
          imgs: newPgData.images,
          ownerId: ownerEmail || 'DarkGenisisApex@gmail.com',
          attributes: newPgData.attributes,
          listingDurationMonths: newPgData.listingDurationMonths || 1,
          listingPlan: newPgData.listingPlan || 'month_1',
          featureDuration: newPgData.featureDuration || 'None',
          isFeatured: Boolean(newPgData.isFeatured),
          status: 'pending_review',
          visibleOnPortal: false,
          listingFee: feeLabel,
          createdAt: new Date().toISOString()
        };
      } else {
        createdListing.listingFee = feeLabel;
        createdListing.status = 'pending_review';
        createdListing.visibleOnPortal = false;
      }
 
      state.pgs = [...state.pgs.filter(item => item.id !== createdListing.id), createdListing];
      state.ownerListings = [...(state.ownerListings || []).filter(item => item.id !== createdListing.id), createdListing];
      saveState();
      renderOwnerDashboard();

      document.getElementById('add-pg-form')?.reset();
      toggleOwnerOtherFields();
      const thumbContainer = document.getElementById('upload-thumb-container');
      if (thumbContainer) thumbContainer.innerHTML = '';
      const planLabel = newPgData.listingPlanLabel || '1 Month';
      const featLabel = newPgData.featureDuration && newPgData.featureDuration !== 'None' ? ` + ${newPgData.featureDuration}` : '';
      showAlert('Listing Submitted for Review!', `Your PG listing "${newPgData.title}" has been submitted successfully (${planLabel}${featLabel} · ${feeLabel}). It is now pending Admin review and will go live on the resident portal once approved.`);
    }

    // FREE PG LISTING UPDATE HANDLER (NO PAYMENT REQUIRED)
    async function finalizeOwnerListingUpdate(editId, updatedPgData) {
      const ownerEmail = getAccountIdentity(state.currentUser);
      const existing = (state.ownerListings || []).find(l => String(l.id) === String(editId)) ||
                       state.pgs.find(l => String(l.id) === String(editId)) || {};

      const mergedAttributes = {
        ...(existing.attributes || {}),
        ...(updatedPgData.attributes || {}),
        images: updatedPgData.images,
        ownerContact: updatedPgData.attributes?.ownerContact || existing.attributes?.ownerContact || {}
      };

      const payload = {
        ...existing,
        ...updatedPgData,
        id: editId,
        ownerId: ownerEmail,
        imgs: updatedPgData.images,
        images: updatedPgData.images,
        attributes: mergedAttributes,
        status: 'pending_review',
        visibleOnPortal: false,
        isEdit: true
      };

      const syncRes = await syncDb('save_listing', {
        listing: payload,
        ownerEmail,
        ownerUuid: state.supabaseSession?.user?.id || null
      });

      let savedListing = null;
      if (syncRes?.ok && syncRes.listing) {
        savedListing = mapSupabaseListing(syncRes.listing);
        savedListing.status = 'pending_review';
        savedListing.visibleOnPortal = false;
      } else {
        savedListing = {
          ...payload,
          status: 'pending_review',
          visibleOnPortal: false
        };
      }

      state.pgs = state.pgs.map(item => String(item.id) === String(editId) ? { ...item, ...savedListing } : item);
      state.ownerListings = (state.ownerListings || []).map(item => String(item.id) === String(editId) ? { ...item, ...savedListing } : item);
      saveState();
      renderOwnerDashboard();

      document.getElementById('add-pg-form')?.reset();
      const editIdEl = document.getElementById('add-listing-edit-id');
      if (editIdEl) editIdEl.value = '';
      toggleOwnerOtherFields();
      const thumbContainer = document.getElementById('upload-thumb-container');
      if (thumbContainer) thumbContainer.innerHTML = '';

      showAlert(
        'Listing Changes Submitted for Review!',
        `Your updates for "${updatedPgData.title}" have been saved without any additional fee. The changes are now pending Admin review and will go live on the portal once approved.`
      );
    }

    // OWNER DASHBOARD RENDERER
    function getOwnerPropertiesList() {
      const currentOwnerEmail = (state.currentUser?.email || '').toLowerCase().trim();
      const currentOwnerId = state.supabaseSession?.user?.id ? String(state.supabaseSession.user.id).toLowerCase().trim() : null;

      const isOwnedByCurrent = (item) => {
        const emailVal = String(item.ownerId || item.owner_email || '').toLowerCase().trim();
        const uuidVal = String(item.ownerUuid || item.owner_id || '').toLowerCase().trim();
        if (currentOwnerEmail && emailVal === currentOwnerEmail) return true;
        if (currentOwnerId && (emailVal === currentOwnerId || uuidVal === currentOwnerId)) return true;
        return false;
      };

      const candidateListings = [
        ...(Array.isArray(state.ownerListings) ? state.ownerListings : []),
        ...(Array.isArray(state.pgs) ? state.pgs : [])
      ];

      const seenIds = new Set();
      const ownerProperties = [];
      for (const item of candidateListings) {
        if (!item || !seenIds.has(String(item.id)) && isOwnedByCurrent(item)) {
          seenIds.add(String(item.id));
          ownerProperties.push(item);
        }
      }
      return ownerProperties;
    }

    function renderOwnerDashboard() {
      const tbody = document.getElementById('owner-pg-table');
      if (!tbody) return;
      tbody.innerHTML = '';

      const currentOwnerEmail = (state.currentUser?.email || '').toLowerCase().trim();
      const ownerDisplayName = state.currentUser?.name || (currentOwnerEmail ? currentOwnerEmail.split('@')[0] : 'PG Partner');
      const welcomeNameEl = document.getElementById('owner-welcome-name');
      if (welcomeNameEl) welcomeNameEl.innerText = ownerDisplayName;

      const ownerProperties = getOwnerPropertiesList();

      let liveCount = 0;
      let pendingOrHiddenCount = 0;
      let needsRenewalCount = 0;
      ownerProperties.forEach(item => {
        if (item.status === 'published') liveCount += 1;
        else pendingOrHiddenCount += 1;
        const expiryInfo = getListingExpiryInfo(item);
        if (expiryInfo.isExpired || expiryInfo.isExpiringSoon) needsRenewalCount += 1;
      });

      const statTotalEl = document.getElementById('owner-stat-total');
      const statLiveEl = document.getElementById('owner-stat-live');
      const statPendingEl = document.getElementById('owner-stat-pending');
      const statRenewalEl = document.getElementById('owner-stat-renewal');
      if (statTotalEl) statTotalEl.innerText = String(ownerProperties.length);
      if (statLiveEl) statLiveEl.innerText = String(liveCount);
      if (statPendingEl) statPendingEl.innerText = String(pendingOrHiddenCount);
      if (statRenewalEl) statRenewalEl.innerText = String(needsRenewalCount);

      if (ownerProperties.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding: 28px 16px; color:var(--muted);">No properties listed by <strong>${escapeHtml(currentOwnerEmail || 'this owner account')}</strong> yet.<br><span style="font-size:0.85rem; color:var(--muted); margin-top:4px; display:inline-block;">Click <strong>"+ Add Property"</strong> above to register your first PG accommodation.</span></td></tr>`;
      } else {
        ownerProperties.forEach(item => {
          const contact = getOwnerContact(item);
          const statusLabel = item.status === 'published' ? 'Live' : (item.status === 'hidden' ? 'Hidden' : 'Pending Review');
          const statusCls = item.status === 'published' ? 'badge-success' : (item.status === 'hidden' ? 'badge-danger' : 'badge-featured');
          const portalStatusDesc = item.status === 'published' ? 'Live & Bookable' : (item.status === 'hidden' ? 'Hidden' : 'Pending Admin Review');
          const exp = getListingExpiryInfo(item);
          const renewalBadgeCls = exp.isExpired ? 'badge-danger' : (exp.isExpiringSoon ? 'badge-featured' : 'badge-success');
          const safeId = String(item.id).replace(/'/g, "\\'");
          const boostLabel = item.isFeatured ? escapeHtml(item.featureDuration || 'Featured Active') : 'Standard Listing';
          tbody.innerHTML += `
            <tr>
              <td>
                <strong style="font-size:0.94rem; color:var(--text);">${escapeHtml(item.title)}</strong>
              </td>
              <td>
                <span class="badge badge-info">${escapeHtml(item.roomType || 'Single Room')}</span>
                <div style="font-size:0.75rem; color:var(--muted); margin-top:6px;">${boostLabel}</div>
              </td>
              <td>
                <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
                  <span class="badge ${statusCls}" style="font-size:0.68rem;">${statusLabel}</span>
                </div>
                <div style="font-size:0.82rem; font-weight:700; color:var(--text);">${escapeHtml(item.listingPlanLabel || `${exp.months} Month(s)`)}</div>
                <div style="font-size:0.75rem; color:var(--muted); margin-top:2px;">Valid: <strong>${escapeHtml(exp.fromStr)} → ${escapeHtml(exp.toStr)}</strong></div>
                <span class="badge ${renewalBadgeCls}" style="font-size:0.68rem; margin-top:4px;">${escapeHtml(exp.statusText)}</span>
              </td>
              <td>
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                  <button class="btn btn-outline btn-sm" onclick="openOwnerEditPgModal('${safeId}')"><i data-lucide="edit-2" style="width:12px; height:12px;"></i> Edit</button>
                  <button class="btn btn-outline btn-sm" onclick="openPgDetailModal('${safeId}')">View</button>
                  <button class="btn btn-primary btn-sm" onclick="openRenewListingModal('${safeId}')"><i data-lucide="refresh-cw" style="width:12px; height:12px;"></i> Renew</button>
                  <button class="btn btn-accent btn-sm" onclick="openFeatureListingModal('${safeId}')"><i data-lucide="zap" style="width:12px; height:12px;"></i> Feature On</button>
                </div>
              </td>
            </tr>
          `;
        });
      }

      const ownerThankYouBanner = document.getElementById('owner-thankyou-banner');
      if (ownerThankYouBanner) {
        ownerThankYouBanner.classList.toggle('hidden', ownerProperties.length === 0);
        if (ownerProperties.length > 0) {
          const tyTitle = document.getElementById('owner-thankyou-title');
          const tyBody = document.getElementById('owner-thankyou-body');
          if (tyTitle) {
            tyTitle.innerText = `Thank You for Listing With PgHub, ${ownerDisplayName}!`;
          }
          if (tyBody) {
            tyBody.innerText = 'Thank you for listing your accommodation with PgHub. Track your property approval status, stay on top of listing validity dates, and renew plans seamlessly to keep your stays visible to residents across Tamil Nadu.';
          }
        }
      }

      renderOwnerFeedbacks();
      if (window.lucide) window.lucide.createIcons();
    }

    function openRenewListingModal(pgId) {
      const ownerProperties = getOwnerPropertiesList();
      const target = ownerProperties.find(p => String(p.id) === String(pgId))
        || state.pgs.find(p => String(p.id) === String(pgId));
      if (!target) {
        showAlert('Property Not Found', 'Unable to load listing details for renewal.');
        return;
      }
      const idInput = document.getElementById('renew-pg-id');
      if (idInput) idInput.value = String(target.id);

      const exp = getListingExpiryInfo(target);
      const summaryEl = document.getElementById('renew-pg-summary');
      if (summaryEl) {
        summaryEl.innerHTML = `
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap;">
            <div>
              <strong style="font-size:0.98rem; color:var(--text);">${escapeHtml(target.title)}</strong>
              <div style="font-size:0.78rem; color:var(--muted);">${escapeHtml(target.location)} · ${escapeHtml(target.roomType || 'Single Room')}</div>
            </div>
            <span class="badge ${exp.isExpired ? 'badge-danger' : 'badge-info'}">${escapeHtml(exp.statusText)}</span>
          </div>
          <div style="font-size:0.8rem; color:#334155; margin-top:6px;">
            Current valid until: <strong>${escapeHtml(exp.toStr)}</strong> (${escapeHtml(target.listingPlanLabel || `${exp.months} Month(s)`)})
          </div>
        `;
      }

      selectRenewPlan('month_3');
      selectRenewFeaturing('');
      openModal('modal-renew-listing');
      if (window.lucide) window.lucide.createIcons();
    }

    function selectRenewPlan(planId) {
      const input = document.getElementById('renew-plan-select');
      if (input) input.value = planId;
      document.querySelectorAll('#renew-plan-cards .plan-card').forEach(card => {
        const isMatch = card.getAttribute('data-renew-plan') === planId;
        card.style.borderColor = isMatch ? 'var(--primary)' : 'var(--border)';
        card.style.background = isMatch ? '#eef2ff' : '#ffffff';
        card.classList.toggle('selected-plan', isMatch);
      });
      updateRenewalSummaryPreview();
    }

    function selectRenewFeaturing(featId) {
      const input = document.getElementById('renew-featuring-select');
      if (input) input.value = featId || '';
      document.querySelectorAll('#renew-featuring-cards .plan-card').forEach(card => {
        const isMatch = (card.getAttribute('data-renew-feat') || '') === (featId || '');
        card.style.borderColor = isMatch ? '#f59e0b' : 'var(--border)';
        card.style.background = isMatch ? '#fffbeb' : '#ffffff';
        card.classList.toggle('selected-plan', isMatch);
      });
      updateRenewalSummaryPreview();
    }

    function updateRenewalSummaryPreview() {
      const pgId = document.getElementById('renew-pg-id')?.value;
      const planId = document.getElementById('renew-plan-select')?.value || 'month_3';
      const featId = document.getElementById('renew-featuring-select')?.value || '';
      const plan = LISTING_PLANS.find(p => p.id === planId) || LISTING_PLANS[1];
      const feat = FEATURING_PLANS.find(f => f.id === featId) || null;

      const total = plan.price + (feat ? feat.price : 0);
      const totalEl = document.getElementById('renew-total-display');
      if (totalEl) totalEl.innerText = `₹${total.toLocaleString('en-IN')}`;

      const target = getOwnerPropertiesList().find(p => String(p.id) === String(pgId))
        || state.pgs.find(p => String(p.id) === String(pgId));
      const previewEl = document.getElementById('renew-new-expiry-preview');
      if (previewEl) {
        let baseDate = new Date();
        if (target) {
          const exp = getListingExpiryInfo(target);
          if (exp.endDate.getTime() > Date.now()) baseDate = new Date(exp.endDate);
        }
        const nextEnd = new Date(baseDate);
        nextEnd.setMonth(nextEnd.getMonth() + plan.months);
        previewEl.innerText = `${nextEnd.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })} (+${plan.months} mo)`;
      }
    }

    function submitOwnerRenewalPayment() {
      const pgId = document.getElementById('renew-pg-id')?.value;
      const target = getOwnerPropertiesList().find(p => String(p.id) === String(pgId))
        || state.pgs.find(p => String(p.id) === String(pgId));
      if (!target) {
        showAlert('Listing Not Found', 'Please select a valid listing to renew.');
        return;
      }

      const planId = document.getElementById('renew-plan-select')?.value || 'month_3';
      const featId = document.getElementById('renew-featuring-select')?.value || '';
      const plan = LISTING_PLANS.find(p => p.id === planId) || LISTING_PLANS[1];
      const feat = FEATURING_PLANS.find(f => f.id === featId) || null;
      const totalAmount = plan.price + (feat ? feat.price : 0);

      const exp = getListingExpiryInfo(target);
      const baseStart = exp.endDate.getTime() > Date.now() ? new Date(exp.endDate) : new Date();
      const newEndDate = new Date(baseStart);
      newEndDate.setMonth(newEndDate.getMonth() + plan.months);
      const nextExpiresAt = newEndDate.toISOString();
      const renewedAt = new Date().toISOString();
      const ownerEmail = getAccountIdentity(state.currentUser);
      const feeLabel = `₹${totalAmount} Renewed (Launch Offer)`;

      closeModal('modal-renew-listing');

      openPaymentGateway({
        amount: totalAmount,
        baseAmount: plan.price,
        addonAmount: feat ? feat.price : 0,
        category: 'owner',
        ownerId: ownerEmail,
        property: target.title,
        purpose: `Listing Renewal (${plan.label})${feat ? ' + ' + feat.label : ''} - ${target.title}`,
        bookingId: `REN-${Date.now()}`,
        onSuccess: async (paymentMeta) => {
          const updatedAttrs = {
            ...(target.attributes || {}),
            listingPlanLabel: plan.label,
            expiresAt: nextExpiresAt,
            renewedAt,
            isFeatured: feat ? true : Boolean(target.isFeatured),
            featureDuration: feat ? feat.label : (target.featureDuration || 'None'),
            lastRenewalTxId: paymentMeta?.txId || null
          };

          const applyLocalUpdate = (item) => {
            if (String(item.id) !== String(target.id)) return item;
            return {
              ...item,
              listingPlan: plan.id,
              listingDurationMonths: plan.months,
              listingPlanLabel: plan.label,
              isFeatured: updatedAttrs.isFeatured,
              featureDuration: updatedAttrs.featureDuration,
              listingFee: feeLabel,
              paidAt: renewedAt,
              expiresAt: nextExpiresAt,
              renewedAt,
              attributes: updatedAttrs
            };
          };

          state.pgs = (state.pgs || []).map(applyLocalUpdate);
          if (Array.isArray(state.ownerListings)) {
            state.ownerListings = state.ownerListings.map(applyLocalUpdate);
          }

          const renewNotif = {
            id: Date.now(),
            recipient: ownerEmail,
            title: `🔄 Listing Plan Renewed: ${target.title}`,
            msg: `Your listing "${target.title}" has been renewed with "${plan.label}"${feat ? ` + ${feat.label}` : ''}. New valid-until date: ${newEndDate.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}.`,
            date: new Date().toISOString().split('T')[0],
            isWarning: false,
            read: false
          };
          state.notifications.unshift(renewNotif);

          await syncDb('renew_listing', {
            listingId: String(target.id),
            ownerEmail,
            propertyTitle: target.title,
            listingPlan: plan.id,
            listingDurationMonths: plan.months,
            listingPlanLabel: plan.label,
            isFeatured: updatedAttrs.isFeatured,
            featureDuration: feat ? feat.label : 'Keep',
            listingFeePaise: totalAmount * 100,
            listingFee: feeLabel,
            expiresAt: nextExpiresAt,
            renewedAt,
            payment: paymentMeta?.paymentRecord || null,
            notification: renewNotif
          });

          saveState();
          renderOwnerDashboard();
          renderAdminPgs();
          updateNotificationsUI();
          showAlert(
            'Listing Plan Renewed!',
            `"${target.title}" is now extended until ${newEndDate.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}. Thank you for partnering with PgHub!`
          );
        }
      });
    }

    function openFeatureListingModal(pgId) {
      const ownerProperties = getOwnerPropertiesList();
      const target = ownerProperties.find(p => String(p.id) === String(pgId))
        || state.pgs.find(p => String(p.id) === String(pgId));
      if (!target) {
        showAlert('Property Not Found', 'Unable to load listing details to Feature On.');
        return;
      }
      const idInput = document.getElementById('feature-pg-id');
      if (idInput) idInput.value = String(target.id);

      const summaryEl = document.getElementById('feature-pg-summary');
      if (summaryEl) {
        summaryEl.innerHTML = `
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap;">
            <div>
              <strong style="font-size:0.98rem; color:var(--text);">${escapeHtml(target.title)}</strong>
              <div style="font-size:0.78rem; color:var(--muted);">${escapeHtml(target.location)} · ${escapeHtml(target.roomType || 'Single Room')}</div>
            </div>
            <span class="badge ${target.isFeatured ? 'badge-featured' : 'badge-info'}">${target.isFeatured ? escapeHtml(target.featureDuration || 'Featured Active') : 'Standard Listing'}</span>
          </div>
          <div style="font-size:0.8rem; color:#78350f; margin-top:6px;">
            Feature On highlights your PG in <strong>Featured Top Recommendations</strong> on the User page.
          </div>
        `;
      }

      selectStandaloneFeaturePlan('feat_1m');
      openModal('modal-feature-listing');
      if (window.lucide) window.lucide.createIcons();
    }

    function selectStandaloneFeaturePlan(featId) {
      const input = document.getElementById('standalone-feature-select');
      const selected = FEATURING_PLANS.find(f => f.id === featId) || FEATURING_PLANS[0];
      if (input) input.value = selected.id;
      document.querySelectorAll('#standalone-feature-cards .plan-card').forEach(card => {
        const isMatch = card.getAttribute('data-standalone-feat') === selected.id;
        card.style.borderColor = isMatch ? '#f59e0b' : 'var(--border)';
        card.style.background = isMatch ? '#fffbeb' : '#ffffff';
        card.classList.toggle('selected-feat', isMatch);
      });

      const totalEl = document.getElementById('standalone-feature-total-display');
      if (totalEl) totalEl.innerText = `₹${selected.price.toLocaleString('en-IN')}`;

      const pgId = document.getElementById('feature-pg-id')?.value;
      const target = getOwnerPropertiesList().find(p => String(p.id) === String(pgId))
        || state.pgs.find(p => String(p.id) === String(pgId));
      const previewEl = document.getElementById('standalone-feature-expiry-preview');
      if (previewEl) {
        const prevEnd = target?.featureExpiresAt ? new Date(target.featureExpiresAt) : null;
        const baseDate = prevEnd && !isNaN(prevEnd.getTime()) && prevEnd.getTime() > Date.now() ? prevEnd : new Date();
        const nextEnd = new Date(baseDate);
        nextEnd.setMonth(nextEnd.getMonth() + (selected.months || 1));
        previewEl.innerText = `${nextEnd.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })} (+${selected.months || 1} mo)`;
      }
    }

    function submitOwnerFeaturePayment() {
      const pgId = document.getElementById('feature-pg-id')?.value;
      const target = getOwnerPropertiesList().find(p => String(p.id) === String(pgId))
        || state.pgs.find(p => String(p.id) === String(pgId));
      if (!target) {
        showAlert('Listing Not Found', 'Please select a valid listing to Feature On.');
        return;
      }

      const featId = document.getElementById('standalone-feature-select')?.value || 'feat_1m';
      const feat = FEATURING_PLANS.find(f => f.id === featId) || FEATURING_PLANS[0];
      const totalAmount = feat.price;
      const featMonths = feat.months || 1;
      const prevEnd = target.featureExpiresAt ? new Date(target.featureExpiresAt) : null;
      const baseStart = prevEnd && !isNaN(prevEnd.getTime()) && prevEnd.getTime() > Date.now() ? prevEnd : new Date();
      const newFeatEnd = new Date(baseStart);
      newFeatEnd.setMonth(newFeatEnd.getMonth() + featMonths);
      const nextFeatureExpiresAt = newFeatEnd.toISOString();
      const featuredAt = new Date().toISOString();
      const ownerEmail = getAccountIdentity(state.currentUser);

      closeModal('modal-feature-listing');

      openPaymentGateway({
        amount: totalAmount,
        baseAmount: totalAmount,
        addonAmount: 0,
        category: 'owner',
        ownerId: ownerEmail,
        property: target.title,
        purpose: `Feature On (${feat.label}) - ${target.title}`,
        bookingId: `FEAT-${Date.now()}`,
        onSuccess: async (paymentMeta) => {
          const updatedAttrs = {
            ...(target.attributes || {}),
            isFeatured: true,
            featureDuration: feat.label,
            featureExpiresAt: nextFeatureExpiresAt,
            featuredAt,
            lastFeatureTxId: paymentMeta?.txId || null
          };

          const applyLocalFeature = (item) => {
            if (String(item.id) !== String(target.id)) return item;
            return {
              ...item,
              isFeatured: true,
              featureDuration: feat.label,
              featureExpiresAt: nextFeatureExpiresAt,
              attributes: updatedAttrs
            };
          };

          state.pgs = (state.pgs || []).map(applyLocalFeature);
          if (Array.isArray(state.ownerListings)) {
            state.ownerListings = state.ownerListings.map(applyLocalFeature);
          }

          const featNotif = {
            id: Date.now(),
            recipient: ownerEmail,
            title: `⚡ Featured Boost Activated: ${target.title}`,
            msg: `Your listing "${target.title}" is now Featured (${feat.label}) until ${newFeatEnd.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}.`,
            date: new Date().toISOString().split('T')[0],
            isWarning: false,
            read: false
          };
          state.notifications.unshift(featNotif);

          await syncDb('feature_listing', {
            listingId: String(target.id),
            ownerEmail,
            propertyTitle: target.title,
            featureMonths: featMonths,
            featureDuration: feat.label,
            featureFeePaise: totalAmount * 100,
            featureExpiresAt: nextFeatureExpiresAt,
            featuredAt,
            payment: paymentMeta?.paymentRecord || null,
            notification: featNotif
          });

          saveState();
          renderOwnerDashboard();
          renderUserPortal();
          renderAdminPgs();
          updateNotificationsUI();
          showAlert(
            'Feature On Activated!',
            `"${target.title}" is now featured (${feat.label}) until ${newFeatEnd.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}.`
          );
        }
      });
    }

    // STAR RATING INTERACTION LOGIC
    function setRating(val) {
      state.selectedRating = Number(val) || 5;
      const btns = document.querySelectorAll('#star-picker .rating-choice-btn');
      btns.forEach(btn => {
        const isSelected = Number(btn.dataset.val) === state.selectedRating;
        btn.classList.toggle('active', isSelected);
        btn.setAttribute('aria-checked', isSelected ? 'true' : 'false');
      });
    }

    function handleFeedbackSubmit(e) {
      e.preventDefault();
      const name = document.getElementById('fb-name').value;
      const msg = document.getElementById('fb-msg').value;

      const stayInput = document.getElementById('fb-stay');
      const stayVal = stayInput ? stayInput.value.trim() : '';

      const feedback = {
        id: `user-feedback-${Date.now()}`,
        name: name,
        email: getAccountIdentity(state.currentUser),
        stay: stayVal || 'Verified Resident Stay',
        rating: state.selectedRating,
        msg: msg,
        date: new Date().toISOString().split('T')[0],
        status: 'Published'
      };
      state.feedbacks.unshift(feedback);

      saveState();
      renderPublicFeedbacks();
      renderUserFeedbackPage();
      void syncDb('save_feedback', { feedbackType: 'resident', feedback });
      showAlert("Review Published!", "Thank you! Your resident rating and review are now visible on PgHub.");
      e.target.reset();
      setRating(5);
    }

    function setOwnerRating(val) {
      state.ownerSelectedRating = Number(val) || 5;
      document.querySelectorAll('#owner-star-picker .rating-choice-btn').forEach(btn => {
        const isSelected = Number(btn.dataset.val) === state.ownerSelectedRating;
        btn.classList.toggle('active', isSelected);
        btn.setAttribute('aria-checked', isSelected ? 'true' : 'false');
      });
    }

    function handleOwnerFeedbackSubmit(e) {
      e.preventDefault();
      const ownerFeedback = {
        id: `owner-feedback-${Date.now()}`,
        owner: getAccountIdentity(state.currentUser),
        name: state.currentUser?.name || getAccountIdentity(state.currentUser),
        rating: state.ownerSelectedRating,
        msg: document.getElementById('owner-fb-msg').value,
        date: new Date().toISOString().split('T')[0],
        status: 'Pending'
      };
      state.ownerFeedbacks.unshift(ownerFeedback);
      saveState();
      renderOwnerFeedbacks();
      void syncDb('save_feedback', { feedbackType: 'owner', feedback: ownerFeedback });
      showAlert("Owner Feedback Logged", "Thank you. Your feedback has been submitted for admin review.");
      e.target.reset();
      setOwnerRating(5);
    }

    function renderOwnerFeedbacks() {
      const container = document.getElementById('owner-feedback-list');
      const dashContainer = document.getElementById('owner-dash-community-feedbacks');
      if (!container && !dashContainer) return;

      // Display community reviews from ALL owners that are not hidden
      const allOwnerFeedbacks = (state.ownerFeedbacks || []).filter(f => f.status !== 'Hidden');

      const html = allOwnerFeedbacks.length === 0
        ? '<p style="color:var(--muted); font-size:0.85rem;">No owner community reviews yet. Be the first to share your experience!</p>'
        : allOwnerFeedbacks.map(f => `
          <div class="notif-card review-card" style="margin-bottom:10px;">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
              <strong>${escapeHtml(f.name || f.owner)}</strong>
              <span class="badge badge-info" style="font-size:0.7rem;">Verified PG Owner</span>
            </div>
            <div style="margin-top:6px;">${getStarsGraphicHtml(f.rating || 5)}</div>
            <p style="font-size:0.88rem; margin-top:6px; color:#334155;">"${escapeHtml(f.msg)}"</p>
            <div style="display:flex; justify-content:space-between; align-items:center; margin-top:8px; flex-wrap:wrap; gap:6px;">
              <small style="color:var(--muted); font-size:0.75rem;">Submitted: ${escapeHtml(f.date)}</small>
              <span style="font-size:0.72rem; color:var(--success); font-weight:600;"><i data-lucide="check-circle" style="width:12px; height:12px; display:inline-block; vertical-align:middle;"></i> Community Review</span>
            </div>
          </div>
        `).join('');

      if (container) container.innerHTML = html;
      if (dashContainer) dashContainer.innerHTML = html;
      if (window.lucide) window.lucide.createIcons();
    }

    // ADMIN MODERATION: HIDE REASON WORKFLOW
    function triggerAdminHideReasonModal(pgId) {
      state.targetHidePgId = pgId;
      const item = state.pgs.find(p => String(p.id) === String(pgId));
      const titleEl = document.getElementById('adm-hide-property-title');
      if (titleEl && item) {
        titleEl.innerText = `Property: ${item.title} (Owner: ${item.ownerId || 'N/A'})`;
      }
      const detailInput = document.getElementById('adm-hide-detail-reason');
      if (detailInput) {
        detailInput.value = '';
        detailInput.placeholder = "Explain what changes or corrections the owner must make...";
      }
      openModal('modal-admin-hide-reason');
    }

    async function confirmAdminHideProperty() {
      const pgId = state.targetHidePgId;
      const item = state.pgs.find(p => String(p.id) === String(pgId));
      if (!item) {
        closeModal('modal-admin-hide-reason');
        showAlert("Error", "Listing not found.");
        return;
      }

      const reasonSelect = document.getElementById('adm-hide-select-reason');
      const reasonTitle = reasonSelect ? reasonSelect.value : 'Property details require correction';
      const reasonDetail = document.getElementById('adm-hide-detail-reason')?.value?.trim() || '';

      const fullReason = reasonDetail ? `${reasonTitle}: ${reasonDetail}` : reasonTitle;

      item.visibleOnPortal = false;
      item.status = 'hidden';

      let hideNotif = null;
      // Send moderation notification directly to respective owner
      if (item.ownerId) {
        hideNotif = {
          id: Date.now(),
          recipient: item.ownerId,
          title: `⚠️ Action Required: "${item.title}" Hidden by Admin`,
          msg: `Your property listing "${item.title}" has been hidden from live resident search. Reason: ${fullReason}. Please update the property details to request re-activation.`,
          date: new Date().toISOString().split('T')[0],
          isWarning: true
        };
        state.notifications.unshift(hideNotif);
      }

      if (isSupabaseConfigured()) {
        try {
          await supabaseClient.from('listings').update({ status: 'hidden' }).eq('id', pgId);
        } catch (_) {}
      }

      await syncDb('admin_moderate_listing', {
        adminEmail: getAccountIdentity(state.currentUser),
        listingId: pgId,
        status: 'hidden',
        visibleOnPortal: false,
        reason: fullReason,
        notification: hideNotif
      });

      closeModal('modal-admin-hide-reason');
      saveState();
      renderAdminPgs();
      updateNotificationsUI();
      showAlert("Listing Hidden & Owner Notified", `"${item.title}" is now hidden. An actionable notification with your feedback has been sent to ${item.ownerId}.`);
    }

    async function adminShowProperty(pgId) {
      const item = state.pgs.find(p => String(p.id) === String(pgId));
      if (!item) {
        showAlert("Listing Unavailable", "Refresh admin listings and try again.");
        return;
      }

      item.visibleOnPortal = true;
      item.status = 'published';

      let approveNotif = null;
      // Send approval notification directly to respective owner
      if (item.ownerId) {
        approveNotif = {
          id: Date.now(),
          recipient: item.ownerId,
          title: `✅ Listing Approved & Published: ${item.title}`,
          msg: `Great news! Your property "${item.title}" has been reviewed, approved, and is now published live on the PgHub resident search.`,
          date: new Date().toISOString().split('T')[0],
          isWarning: false
        };
        state.notifications.unshift(approveNotif);
      }

      if (isSupabaseConfigured()) {
        try {
          await supabaseClient.from('listings').update({ status: 'published' }).eq('id', pgId);
        } catch (_) {}
      }

      await syncDb('admin_moderate_listing', {
        adminEmail: getAccountIdentity(state.currentUser),
        listingId: pgId,
        status: 'published',
        visibleOnPortal: true,
        reason: null,
        notification: approveNotif
      });

      saveState();
      renderAdminPgs();
      updateNotificationsUI();
      showAlert("Listing Approved & Live", `"${item.title}" has been approved and published live. The owner (${item.ownerId}) has received an approval notification.`);
    }

    // ADMIN CONSOLE TAB SWITCHING
    function switchAdminTab(tab) {
      ['pgs', 'bookings', 'payments', 'feedbacks', 'profile'].forEach(t => {
        const sec = document.getElementById(`adm-sec-${t}`);
        const btn = document.getElementById(`adm-btn-${t}`);
        if (sec) sec.classList.add('hidden');
        if (btn) btn.classList.remove('active');
      });

      const activeSec = document.getElementById(`adm-sec-${tab}`);
      const activeBtn = document.getElementById(`adm-btn-${tab}`);
      if (activeSec) activeSec.classList.remove('hidden');
      if (activeBtn) activeBtn.classList.add('active');

      if (tab === 'pgs') renderAdminPgs();
      if (tab === 'bookings') renderAdminBookings();
      if (tab === 'payments') renderAdminPayments();
      if (tab === 'feedbacks') {
        renderAdminFeedbacks();
        switchFeedbackView('user');
      }
      if (tab === 'profile') renderAdminNotifications();
      void loadAdminStateFromDb();
    }

    function renderAdminBookings() {
      const tbody = document.getElementById('admin-bookings-table');
      if (!tbody) return;
      tbody.innerHTML = '';

      const bookings = (Array.isArray(state.allBookings) && state.allBookings.length > 0)
        ? state.allBookings
        : (state.activeBooking ? [state.activeBooking] : []);

      if (!bookings.length) {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; color:var(--muted); padding: 18px;">No resident room bookings recorded yet. When residents book a room, complete details will be logged here for Admin audit only.</td></tr>';
        return;
      }

      bookings.forEach(b => {
        const res = b.resident || {};
        const rentAmt = Number(b.rentAmount ?? b.pg?.price ?? 8000);
        const platformFee = Number(b.platformFee ?? 0);
        const totalPaid = Number(b.amountPaid ?? (rentAmt + platformFee));
        tbody.innerHTML += `
          <tr>
            <td><strong>${escapeHtml(b.bookingId || 'BK-' + Date.now().toString().slice(-6))}</strong></td>
            <td>
              <strong>${escapeHtml(res.name || 'Resident')}</strong><br>
              <small style="color:var(--muted);">${res.phone ? '📞 +91 ' + escapeHtml(res.phone) : '📞 Not provided'}</small><br>
              <small style="color:var(--muted);">Hometown: ${escapeHtml(res.nativePlace || '—')}</small>
            </td>
            <td>
              <strong>${escapeHtml(b.pg?.title || 'PG Accommodation')}</strong><br>
              <small style="color:var(--muted);">${escapeHtml(b.pg?.roomType || 'Room')} · ${escapeHtml(b.pg?.location || '')}</small>
            </td>
            <td><small style="color:var(--muted);">${escapeHtml(b.ownerId || b.pg?.ownerId || 'DarkGenisisApex@gmail.com')}</small></td>
            <td>
              <span class="badge badge-info" style="font-size:0.7rem;">${escapeHtml(res.purpose || 'Stay')}</span><br>
              <small style="color:var(--muted);">"${escapeHtml(res.reason || 'Study/Work accommodation')}"</small>
            </td>
            <td>
              <strong style="color:#047857;">₹${totalPaid.toLocaleString('en-IN')} Total</strong><br>
              <small style="color:var(--muted);">Room Rent: ₹${rentAmt.toLocaleString('en-IN')}</small><br>
              <small style="color:${platformFee > 0 ? '#b45309' : '#047857'}; font-weight:700;">${platformFee > 0 ? `+ ₹${platformFee} Platform Fee` : 'No Brokerage · ₹0 Platform Fee'}</small>
            </td>
            <td><span class="badge badge-success">Confirmed</span></td>
          </tr>
        `;
      });
    }

    function getListingExpiryInfo(item) {
      let startDate = new Date();
      const rawStart = item.paidAt || item.paid_at || item.created_at || item.createdAt;
      if (rawStart) {
        const d = new Date(rawStart);
        if (!isNaN(d.getTime())) startDate = d;
      }

      // Determine duration in months
      let months = 3;
      if (item.listingDurationMonths && Number(item.listingDurationMonths) > 0) {
        months = Number(item.listingDurationMonths);
      } else if (item.plan_type === 'year' || item.listingPlan === 'month_12') {
        months = 12;
      } else if (item.plan_type === 'month_6' || item.listingPlan === 'month_6') {
        months = 6;
      } else if (item.plan_type === 'month_3' || item.listingPlan === 'month_3') {
        months = 3;
      } else if (item.plan_type === 'month_1' || item.listingPlan === 'month_1') {
        months = 1;
      }

      let endDate = new Date(startDate);
      const rawExp = item.expiresAt || item.attributes?.expiresAt || item.expires_at;
      if (rawExp) {
        const expParsed = new Date(rawExp);
        if (!isNaN(expParsed.getTime())) endDate = expParsed;
      } else {
        endDate.setMonth(endDate.getMonth() + months);
      }

      const opts = { day: '2-digit', month: 'short', year: 'numeric' };
      const fromStr = startDate.toLocaleDateString('en-GB', opts);
      const toStr = endDate.toLocaleDateString('en-GB', opts);
      const daysLeft = Math.ceil((endDate.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
      const isExpired = daysLeft <= 0;
      const isExpiringSoon = !isExpired && daysLeft <= 15;
      const renewalStatus = isExpired ? 'expired' : (isExpiringSoon ? 'expiring_soon' : 'active');
      const statusText = isExpired
        ? `Expired ${Math.abs(daysLeft)}d ago`
        : (daysLeft <= 1 ? 'Expires today' : `${daysLeft} days left`);

      return { startDate, endDate, fromStr, toStr, months, daysLeft, isExpired, isExpiringSoon, renewalStatus, statusText };
    }

    function formatListingPeriodDates(item) {
      return getListingExpiryInfo(item);
    }

    function renderAdminPgs() {
      const tbody = document.getElementById('admin-pg-table');
      if (!tbody) return;
      tbody.innerHTML = '';

      state.pgs = dedupeListings(state.pgs);
      if (!Array.isArray(state.pgs) || !state.pgs.length) {
        const countBadge = document.getElementById('admin-pg-counts');
        if (countBadge) countBadge.innerText = 'Live: 0 · Pending: 0 · Hidden: 0';
        tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding: 24px; color:var(--muted);">No listings are available for review.</td></tr>';
        return;
      }

      let liveCount = 0;
      let pendingCount = 0;
      let hiddenCount = 0;

      state.pgs.forEach(item => {
        const safeId = String(item.id).replace(/'/g, "\\'");
        const isLiveOnPortal = Boolean(item.visibleOnPortal === true || item.status === 'published');
        if (isLiveOnPortal) liveCount++;
        else if (item.status === 'hidden') hiddenCount++;
        else pendingCount++;
        
        // Exact Listing Period from date - to date
        const { fromStr, toStr, months } = formatListingPeriodDates(item);
        const planName = months === 12 ? '1 Year' : `${months} Months`;
        const featDurLabel = item.featureDuration && item.featureDuration !== 'None'
          ? item.featureDuration
          : (item.isFeatured ? '1 Month Featuring' : '');
        let featHighlightHtml = '';
        if (item.isFeatured || (item.featureDuration && item.featureDuration !== 'None')) {
          let featUntilStr = '';
          let featDaysLeftText = '';
          let featExpiryDate = item.featureExpiresAt ? new Date(item.featureExpiresAt) : null;
          if (!featExpiryDate || Number.isNaN(featExpiryDate.getTime())) {
            const baseDate = item.paidAt || item.createdAt ? new Date(item.paidAt || item.createdAt) : new Date();
            const durLower = String(featDurLabel).toLowerCase();
            const fMonths = durLower.includes('3 month') ? 3 : (durLower.includes('2 month') ? 2 : 1);
            featExpiryDate = new Date(baseDate.getTime());
            featExpiryDate.setMonth(featExpiryDate.getMonth() + fMonths);
          }
          featUntilStr = featExpiryDate.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
          const daysLeft = Math.ceil((featExpiryDate.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
          featDaysLeftText = daysLeft > 0 ? `${daysLeft}d left` : 'Expired';
          featHighlightHtml = `<div style="margin-top:5px; display:inline-flex; align-items:center; gap:5px; padding:4px 8px; border-radius:6px; background:linear-gradient(135deg,#fef3c7,#fde68a); border:1.5px solid #f59e0b; color:#92400e; font-size:0.73rem; font-weight:800; box-shadow:0 1px 3px rgba(245,158,11,0.2);"><span>&#9733; Feature On: ${escapeHtml(featDurLabel)}</span><span style="color:#b45309;">&bull; Till ${escapeHtml(featUntilStr)} (${escapeHtml(featDaysLeftText)})</span></div>`;
        }

        const statusPill = isLiveOnPortal
          ? `<span class="badge badge-success" style="font-size:0.68rem; font-weight:700;">Live</span>`
          : item.status === 'hidden'
            ? `<span class="badge badge-danger" style="font-size:0.68rem; font-weight:700;">Hidden</span>`
            : `<span class="badge badge-featured" style="font-size:0.68rem; font-weight:700;">Pending Review</span>`;

        tbody.innerHTML += `
          <tr style="${item.isFeatured ? 'background:#fffbeb;' : ''}">
            <td><strong>${escapeHtml(item.title)}</strong><br><small style="color:var(--muted)">${escapeHtml(item.location || '')}</small></td>
            <td><small style="color:var(--muted); font-family: monospace;">${escapeHtml(item.ownerId || 'DarkGenisisApex@gmail.com')}</small></td>
            <td><span class="badge badge-info">${escapeHtml(item.roomType || 'Single Room')}</span></td>
            <td><span class="badge badge-info">₹${Number(item.price || 0).toLocaleString('en-IN')}/mo</span></td>
            <td>${escapeHtml(planName)}</td>
            <td>
              <div style="font-weight:700; font-size:0.82rem; color:var(--text); white-space:nowrap;">${fromStr} &ndash; ${toStr}</div>
              <div style="margin-top:2px;">${statusPill}</div>
              ${featHighlightHtml}
            </td>
            <td style="white-space: nowrap;">
              ${isLiveOnPortal ?
                `<button type="button" class="btn btn-danger btn-sm" onclick="triggerAdminHideReasonModal('${safeId}')" style="margin-right: 4px;">
                    <i data-lucide="eye-off" style="width:12px;height:12px;display:inline-block;vertical-align:middle;margin-right:2px;"></i> Hide &amp; Notify
                  </button>` :
                `<button type="button" class="btn btn-success btn-sm" onclick="adminShowProperty('${safeId}')" style="margin-right: 4px;">
                    <i data-lucide="check-circle" style="width:12px;height:12px;display:inline-block;vertical-align:middle;margin-right:2px;"></i> Approve &amp; Notify
                  </button>`}
              <button type="button" class="btn btn-outline btn-sm" onclick="openPgDetailModal('${safeId}')" style="margin-right: 4px;">
                <i data-lucide="search" style="width:12px;height:12px;display:inline-block;vertical-align:middle;margin-right:2px;"></i> Inspect
              </button>
              <button type="button" class="btn btn-outline btn-sm" style="border-color:#fca5a5; color:#b91c1c;" onclick="adminDeleteProperty('${safeId}')">
                <i data-lucide="trash-2" style="width:12px;height:12px;display:inline-block;vertical-align:middle;margin-right:2px;"></i> Delete
              </button>
            </td>
          </tr>
        `;
      });
      const countBadge = document.getElementById('admin-pg-counts');
      if (countBadge) countBadge.innerText = `Live on Users Page: ${liveCount} · Pending: ${pendingCount} · Hidden: ${hiddenCount}`;
      if (window.lucide) window.lucide.createIcons();
    }

    async function adminDeleteProperty(pgId) {
      const target = state.pgs.find(p => String(p.id) === String(pgId));
      state.pgs = state.pgs.filter(p => String(p.id) !== String(pgId));
      if (Array.isArray(state.ownerListings)) {
        state.ownerListings = state.ownerListings.filter(p => String(p.id) !== String(pgId));
      }
      saveState();
      renderAdminPgs();
      renderUserPortal();
      updateHeroStats();
      await syncDb('admin_delete_listing', {
        adminEmail: getAccountIdentity(state.currentUser),
        listingId: String(pgId)
      });
      if (target) {
        showAlert("Listing Removed", `"${target.title}" has been deleted from Admin & database.`);
      }
    }

    function renderAdminPayments() {
      const ownerTbody = document.getElementById('admin-owner-payments-table');
      const residentTbody = document.getElementById('admin-resident-payments-table');
      if (!ownerTbody && !residentTbody) return;

      if (ownerTbody) ownerTbody.innerHTML = '';
      if (residentTbody) residentTbody.innerHTML = '';

      let totalOwnerRev = 0;
      let totalResidentRev = 0;
      let totalPlatformBookingFees = 0;
      let totalOwnerRoomPayouts = 0;
      let ownerTxCount = 0;
      let residentTxCount = 0;

      // Extract all payments and sort newest first
      const allPayments = Array.isArray(state.payments) ? [...state.payments] : [];

      // Categorize payments
      const ownerPayments = [];
      const residentPayments = [];

      allPayments.forEach(p => {
        const typeStr = String(p.type || '').toLowerCase();
        const payerStr = String(p.payer || '').toLowerCase();
        const isOwner = p.category === 'owner' || typeStr.includes('listing') || (typeStr.includes('owner') && !typeStr.includes('room')) || payerStr.includes('owner');
        
        if (isOwner) {
          ownerPayments.push(p);
        } else {
          residentPayments.push(p);
        }
      });

      // Also merge any bookings from state.allBookings if not already in residentPayments
      if (Array.isArray(state.allBookings)) {
        state.allBookings.forEach(b => {
          const exists = residentPayments.some(rp => rp.id === b.bookingId || rp.bookingRef === b.bookingId || rp.rzpId === b.paymentId);
          if (!exists && b.pg) {
            const rentAmt = Number(b.rentAmount ?? b.pg.price ?? 0);
            const platformFee = Number(b.platformFee ?? 0);
            const totalAmt = Number(b.amountPaid ?? (rentAmt + platformFee));
            residentPayments.push({
              id: b.bookingId || `BK-${Date.now()}`,
              payer: (b.resident && b.resident.email) || b.accountEmail || 'resident@pghub.com',
              ownerEmail: b.ownerId || b.pg.ownerId || 'DarkGenisisApex@gmail.com',
              residentName: (b.resident && b.resident.name) || 'Resident Member',
              phone: (b.resident && b.resident.phone) || 'Not provided',
              property: b.pg.title || 'PG Accommodation',
              roomType: b.pg.roomType || 'Standard Room',
              type: platformFee > 0 ? 'Room Booking (Launch Offer Platform Fee)' : 'Room Booking (No Brokerage · ₹0 Platform Fee)',
              roomFee: rentAmt,
              platformFee,
              ownerPayout: rentAmt,
              amount: `₹${totalAmt.toLocaleString('en-IN')}`,
              amountNum: totalAmt,
              date: b.date || new Date().toISOString().split('T')[0],
              rzpId: b.paymentId || b.bookingId || 'N/A',
              status: 'Paid & Confirmed',
              category: 'resident'
            });
          }
        });
      }

      // Render 1: PG Owners Listing Payments
      if (ownerTbody) {
        if (!ownerPayments.length) {
          ownerTbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:24px; color:var(--muted);">No PG owner listing fee payments recorded yet.</td></tr>';
        } else {
          ownerPayments.forEach(p => {
            const rawAmt = Number(p.amountNum) || Number(String(p.amount || '0').replace(/[^0-9]/g, '')) || 49;
            totalOwnerRev += rawAmt;
            ownerTxCount++;

            ownerTbody.innerHTML += `
              <tr>
                <td><strong style="color:var(--text);">${escapeHtml(p.id)}</strong></td>
                <td><span style="color:var(--primary); font-weight:600;">${escapeHtml(p.payer)}</span></td>
                <td><strong style="color:var(--text);">${escapeHtml(p.property || 'PG Listing')}</strong></td>
                <td><span class="badge badge-info" style="font-size:0.75rem;">${escapeHtml(p.type || '1 Month Listing Plan (Launch Offer)')}</span></td>
                <td style="color:#047857; font-weight:800; font-size:0.95rem;">${escapeHtml(p.amount)}</td>
                <td><code style="background:#f1f5f9; border:1px solid var(--border); padding:2px 6px; border-radius:4px; font-size:0.75rem; color:#1e293b;">${escapeHtml(p.rzpId || p.id || 'N/A')}</code></td>
                <td style="color:var(--muted); font-size:0.82rem;">${escapeHtml(p.date || '—')}</td>
                <td><span class="badge badge-success" style="font-size:0.72rem;"><i data-lucide="check" style="width:11px;"></i> ${escapeHtml(p.status || 'Active')}</span></td>
              </tr>
            `;
          });
        }
      }

      // Render 2: End Users' Resident Room Payments (Split Settlement)
      if (residentTbody) {
        if (!residentPayments.length) {
          residentTbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:24px; color:var(--muted);">No resident room booking payments recorded yet.</td></tr>';
        } else {
          residentPayments.forEach(p => {
            const rawAmt = Number(p.amountNum) || Number(String(p.amount || '0').replace(/[^0-9]/g, '')) || 8000;
            const pFee = Number.isFinite(Number(p.platformFee)) ? Number(p.platformFee) : 0;
            const rFee = Number(p.roomFee) > 0 ? Number(p.roomFee) : Math.max(0, rawAmt - pFee);
            const totalAmt = rFee + pFee;
            totalResidentRev += totalAmt;
            totalPlatformBookingFees += pFee;
            totalOwnerRoomPayouts += rFee;
            residentTxCount++;

            residentTbody.innerHTML += `
              <tr>
                <td><strong style="color:var(--text);">${escapeHtml(p.id)}</strong></td>
                <td>
                  <strong style="color:var(--text);">${escapeHtml(p.residentName || 'Resident Member')}</strong><br>
                  <small style="color:var(--muted);">${escapeHtml(p.phone || 'Not provided')} &bull; ${escapeHtml(p.payer)}</small>
                </td>
                <td>
                  <strong style="color:var(--text);">${escapeHtml(p.property || 'Accommodation')}</strong><br>
                  <small style="color:var(--muted);">Owner: ${escapeHtml(p.ownerEmail || 'PG Owner')} · ${escapeHtml(p.roomType || 'Single Room')}</small>
                </td>
                <td>
                  <strong style="color:#047857;">₹${rFee.toLocaleString('en-IN')}</strong>
                </td>
                <td>
                  <strong style="color:#b45309;">₹${pFee.toLocaleString('en-IN')} Platform Fee</strong>
                </td>
                <td style="color:var(--text); font-weight:800; font-size:0.95rem;">₹${totalAmt.toLocaleString('en-IN')}</td>
                <td>
                  <code style="background:#f1f5f9; border:1px solid var(--border); padding:2px 6px; border-radius:4px; font-size:0.73rem; color:#1e293b;">${escapeHtml(p.rzpId || p.id || 'N/A')}</code><br>
                  <small style="color:var(--muted);">${escapeHtml(p.date || '—')}</small>
                </td>
                <td><span class="badge badge-success" style="font-size:0.72rem;"><i data-lucide="shield-check" style="width:11px;"></i> ${escapeHtml(p.status || 'Verified & Paid')}</span></td>
              </tr>
            `;
          });
        }
      }

      // Update Summary Metric Cards
      const platformEarnings = totalOwnerRev + totalPlatformBookingFees;
      const elPlatformEarnings = document.getElementById('admin-metric-platform-earnings');
      if (elPlatformEarnings) elPlatformEarnings.innerText = `₹${platformEarnings.toLocaleString('en-IN')}`;
      const elPlatformCnt = document.getElementById('admin-metric-platform-count');
      if (elPlatformCnt) elPlatformCnt.innerText = `₹${totalOwnerRev.toLocaleString('en-IN')} Owner Plans + ₹${totalPlatformBookingFees.toLocaleString('en-IN')} Platform Fees`;

      const elOwnerPayouts = document.getElementById('admin-metric-owner-payouts');
      if (elOwnerPayouts) elOwnerPayouts.innerText = `₹${totalOwnerRoomPayouts.toLocaleString('en-IN')}`;

      const elOwnerRev = document.getElementById('admin-metric-owner-revenue');
      if (elOwnerRev) elOwnerRev.innerText = `₹${totalOwnerRev.toLocaleString('en-IN')}`;
      const elOwnerCnt = document.getElementById('admin-metric-owner-count');
      if (elOwnerCnt) elOwnerCnt.innerText = `${ownerTxCount} Listing Plans Paid`;

      const elResRev = document.getElementById('admin-metric-resident-revenue');
      if (elResRev) elResRev.innerText = `Room Volume: ₹${totalResidentRev.toLocaleString('en-IN')}`;
      const elResCnt = document.getElementById('admin-metric-resident-count');
      if (elResCnt) elResCnt.innerText = `${residentTxCount} Completed Bookings`;

      const elTotRev = document.getElementById('admin-metric-total-revenue');
      if (elTotRev) elTotRev.innerText = `₹${(totalOwnerRev + totalResidentRev).toLocaleString('en-IN')}`;

      if (typeof switchPaymentView === 'function') {
        switchPaymentView(activePaymentView || 'user');
      }
      if (window.lucide) window.lucide.createIcons();
    }

    function renderAdminFeedbacks() {
      const tbody = document.getElementById('admin-feedback-table');
      const ownerTbody = document.getElementById('admin-owner-feedback-table');
      tbody.innerHTML = '';
      ownerTbody.innerHTML = '';

      state.feedbacks.forEach(f => {
        const badgeCls = (f.status === 'Published' || f.status === 'Reviewed') ? 'badge-success' : (f.status === 'Hidden' ? 'badge-danger' : 'badge-featured');
        const safeFbId = String(f.id).replace(/'/g, "\\'");
        tbody.innerHTML += `
          <tr>
            <td><strong>${escapeHtml(f.name)}</strong></td>
            <td>${getStarsGraphicHtml(f.rating || 5)}</td>
            <td>${escapeHtml(f.msg)}</td>
            <td>${escapeHtml(f.date)}</td>
            <td><span class="badge ${badgeCls}">${escapeHtml(f.status || 'Published')}</span></td>
            <td>
              <button class="btn ${f.status === 'Hidden' ? 'btn-success' : 'btn-danger'} btn-sm" onclick="updateFeedbackStatus('user', '${safeFbId}', '${f.status === 'Hidden' ? 'Published' : 'Hidden'}')">${f.status === 'Hidden' ? 'Show' : 'Hide'}</button>
            </td>
          </tr>
        `;
      });

      state.ownerFeedbacks.forEach(f => {
        const badgeCls = (f.status === 'Published' || f.status === 'Reviewed') ? 'badge-success' : (f.status === 'Hidden' ? 'badge-danger' : 'badge-featured');
        const safeFbId = String(f.id).replace(/'/g, "\\'");
        ownerTbody.innerHTML += `
          <tr>
            <td><strong>${escapeHtml(f.name || f.owner)}</strong></td>
            <td>${getStarsGraphicHtml(f.rating || 5)}</td>
            <td>${escapeHtml(f.msg)}</td>
            <td>${escapeHtml(f.date)}</td>
            <td><span class="badge ${badgeCls}">${escapeHtml(f.status || 'Published')}</span></td>
            <td>
              <button class="btn ${f.status === 'Hidden' ? 'btn-success' : 'btn-danger'} btn-sm" onclick="updateFeedbackStatus('owner', '${safeFbId}', '${f.status === 'Hidden' ? 'Published' : 'Hidden'}')">${f.status === 'Hidden' ? 'Show' : 'Hide'}</button>
            </td>
          </tr>
        `;
      });
    }

    function updateFeedbackStatus(type, id, status) {
      const feedbacks = type === 'user' ? state.feedbacks : state.ownerFeedbacks;
      const feedback = feedbacks.find(item => String(item.id) === String(id));
      if (!feedback) return;
      feedback.status = status;
      saveState();
      renderAdminFeedbacks();
      renderPublicFeedbacks();
      renderOwnerFeedbacks();
      void syncDb('admin_update_feedback', {
        adminEmail: getAccountIdentity(state.currentUser),
        feedbackKey: String(id),
        status
      });
    }

        let activePaymentView = 'user';

    function switchPaymentView(view) {
      activePaymentView = view;
      const showUsers = view === 'user';
      const userView = document.getElementById('admin-user-payments-view');
      const ownerView = document.getElementById('admin-owner-payments-view');
      const userBtn = document.getElementById('payment-view-user');
      const ownerBtn = document.getElementById('payment-view-owner');

      if (userView) userView.classList.toggle('hidden', !showUsers);
      if (ownerView) ownerView.classList.toggle('hidden', showUsers);
      if (userBtn) userBtn.classList.toggle('active', showUsers);
      if (ownerBtn) ownerBtn.classList.toggle('active', !showUsers);
      if (window.lucide) window.lucide.createIcons();
    }
    window.switchPaymentView = switchPaymentView;

    function switchFeedbackView(view) {
      const showUsers = view === 'user';
      document.getElementById('admin-user-feedback-view').classList.toggle('hidden', !showUsers);
      document.getElementById('admin-owner-feedback-view').classList.toggle('hidden', showUsers);
      document.getElementById('feedback-view-user').classList.toggle('active', showUsers);
      document.getElementById('feedback-view-owner').classList.toggle('active', !showUsers);
    }

    // NOTIFICATIONS ENGINE FOR ALL ROLES
    function getCurrentUserNotifications() {
      if (!isUserLoggedIn()) return [];
      const identity = getAccountIdentity(state.currentUser);
      if (!identity || isDefaultGuestIdentity(identity)) return [];
      const aliases = new Set([identity]);
      return (Array.isArray(state.notifications) ? state.notifications : []).filter(n => {
        const rec = String(n?.recipient || '').trim().toLowerCase();
        return rec && (aliases.has(rec) || rec === 'all');
      });
    }

    function updateNotificationsUI() {
      const headerBadge = document.getElementById('header-notif-count');
      const notifBtn = document.getElementById('header-notif-btn');
      const adminBadge = document.getElementById('admin-notif-count');
      const loggedIn = isUserLoggedIn();

      if (notifBtn) {
        notifBtn.classList.toggle('hidden', !loggedIn || state.currentUser?.role === 'admin');
      }

      const myNotifs = getCurrentUserNotifications();
      const unreadCount = myNotifs.filter(n => !n.read && !n.readAt).length;

      if (headerBadge) {
        if (loggedIn && unreadCount > 0) {
          headerBadge.innerText = unreadCount > 99 ? '99+' : String(unreadCount);
          headerBadge.classList.remove('hidden');
        } else {
          headerBadge.classList.add('hidden');
        }
      }

      if (adminBadge) {
        const unreadAdminNotifs = Array.isArray(state.notifications)
          ? state.notifications.filter(n => !n.read && !n.readAt).length
          : 0;
        if (unreadAdminNotifs > 0) {
          adminBadge.innerText = unreadAdminNotifs > 99 ? '99+' : String(unreadAdminNotifs);
          adminBadge.classList.remove('hidden');
        } else {
          adminBadge.classList.add('hidden');
        }
      }
    }

    function renderNotificationsModal() {
      const container = document.getElementById('notifications-modal-list');
      const emailEl = document.getElementById('notif-modal-email');
      const summaryEl = document.getElementById('notif-modal-summary');
      if (!container) return;

      const identity = getAccountIdentity(state.currentUser);
      if (emailEl) emailEl.innerText = identity;

      const notifs = getCurrentUserNotifications();
      const unread = notifs.filter(n => !n.read && !n.readAt).length;
      if (summaryEl) {
        summaryEl.innerText = notifs.length
          ? `${notifs.length} notification${notifs.length === 1 ? '' : 's'} (${unread} unread)`
          : 'You are all caught up.';
      }

      container.innerHTML = '';
      if (notifs.length === 0) {
        container.innerHTML = '<div style="padding:24px; text-align:center; color:var(--muted); background:#f8fafc; border:1px dashed var(--border); border-radius:10px;">No notifications for your account yet.</div>';
        return;
      }

      notifs.forEach(n => {
        const isUnread = !n.read && !n.readAt;
        container.innerHTML += `
          <div class="notif-card ${n.isWarning ? 'warning' : ''}" style="${isUnread ? 'border-left:4px solid var(--primary); background:#f8fafc;' : ''}">
            <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
              <strong style="display:block; font-size:0.9rem; color:${n.isWarning ? 'var(--danger)' : 'var(--text)'}">${escapeHtml(n.title)}</strong>
              ${isUnread ? '<span class="badge badge-info" style="font-size:0.65rem; padding:2px 6px;">New</span>' : ''}
            </div>
            <p style="font-size:0.84rem; margin-top:4px; color:#334155;">${escapeHtml(n.msg)}</p>
            <small style="color:var(--muted); font-size:0.74rem; display:block; margin-top:4px;">Received: ${escapeHtml(n.date)}</small>
          </div>
        `;
      });
    }

    function openNotificationsModal() {
      if (!isUserLoggedIn()) {
        openAuthPage();
        return;
      }
      renderNotificationsModal();
      openModal('modal-notifications');
      void loadNotificationsFromApi();
    }

    function markAllNotificationsRead() {
      const identity = getAccountIdentity(state.currentUser);
      if (!identity) return;
      const aliases = new Set([identity]);
      state.notifications.forEach(n => {
        const rec = String(n?.recipient || '').trim().toLowerCase();
        if (aliases.has(rec) || rec === 'all') {
          n.read = true;
          n.readAt = n.readAt || new Date().toISOString();
        }
      });
      saveState();
      updateNotificationsUI();
      renderNotificationsModal();
      void syncDb('mark_notifications_read', { email: identity });
    }

    function clearUserNotifications() {
      const identity = getAccountIdentity(state.currentUser);
      if (!identity) return;
      const aliases = new Set([identity]);
      state.notifications = state.notifications.filter(n => {
        const rec = String(n?.recipient || '').trim().toLowerCase();
        return !aliases.has(rec);
      });
      saveState();
      updateNotificationsUI();
      renderNotificationsModal();
      void syncDb('clear_notifications', { email: identity });
    }

    function renderUserNotifications() {
      renderNotificationsModal();
    }

    function renderOwnerNotifications() {
      renderNotificationsModal();
    }

    function markAdminNotificationsRead() {
      const nowIso = new Date().toISOString();
      if (Array.isArray(state.notifications)) {
        state.notifications.forEach(n => {
          n.read = true;
          n.readAt = n.readAt || nowIso;
        });
      }
      saveState();
      updateNotificationsUI();
      renderAdminNotifications();
      void syncDb('mark_notifications_read', {
        email: getAccountIdentity(state.currentUser),
        allAdmin: true
      });
    }

    function renderAdminNotifications() {
      const container = document.getElementById('admin-notif-list');
      if (!container) return;
      container.innerHTML = '';
      if (!state.notifications || state.notifications.length === 0) {
        container.innerHTML = '<p style="color:var(--muted); font-size:0.85rem;">No notifications recorded yet.</p>';
        return;
      }
      state.notifications.forEach(n => {
        const isUnread = !n.read && !n.readAt;
        const isAdminAlert = String(n.notifKey || '').startsWith('notif_adm_');
        container.innerHTML += `
          <div class="notif-card ${n.isWarning ? 'warning' : ''}" style="${isUnread ? 'border-left:4px solid var(--primary); background:#f8fafc;' : ''}">
            <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap;">
              <strong style="display:block; font-size:0.9rem;">To: ${escapeHtml(n.recipient)} | ${escapeHtml(n.title)}</strong>
              <div style="display:flex; gap:4px;">
                ${isAdminAlert ? '<span class="badge badge-danger" style="font-size:0.65rem;">Admin Alert</span>' : ''}
                ${isUnread ? '<span class="badge badge-info" style="font-size:0.65rem;">New</span>' : ''}
              </div>
            </div>
            <p style="font-size:0.85rem; margin-top:4px;">${escapeHtml(n.msg)}</p>
            <small style="color:var(--muted); font-size:0.75rem;">Date: ${escapeHtml(n.date)}</small>
          </div>
        `;
      });
    }

    // UNIVERSAL PAYMENT GATEWAY EXECUTION
    function openPaymentGateway(config) {
      if (!config || !Number.isFinite(Number(config.amount))) {
        showAlert("Payment Unavailable", "The payment amount could not be verified. Please try again.");
        return;
      }
      state.pendingPayment = config;
      document.getElementById('payment-terms').checked = false;
      document.getElementById('pmt-purpose').innerText = `Purpose: ${config.purpose}`;
      const baseAmount = Number(config.baseAmount ?? config.amount);
      const addonAmount = Number(config.addonAmount || 0);
      const platformFee = Number(config.platformFee || 0);
      const breakdownEl = document.getElementById('pmt-breakdown');
      if (breakdownEl) {
        if (config.category === 'resident') {
          const origRent = Number(config.originalRentAmount || baseAmount);
          const discPct = Number(config.discountPercent || 0);
          breakdownEl.innerHTML = `
            <div style="background:#f8fafc; border:1px solid var(--border); border-radius:8px; padding:10px 12px; margin:8px 0; text-align:left; font-size:0.82rem;">
              <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
                <span>Room Rent${discPct > 0 ? ` (${discPct}% 1st-Time Discount Applied)` : ''}:</span>
                <strong style="color:#047857;">₹${baseAmount.toLocaleString('en-IN')}${discPct > 0 ? ` <s style="color:#94a3b8;font-weight:500;">₹${origRent.toLocaleString('en-IN')}</s>` : ''}</strong>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span>Brokerage &amp; Platform Fee:</span>
                <strong style="color:#047857;">₹${platformFee.toLocaleString('en-IN')} (Zero Fee)</strong>
              </div>
            </div>
          `;
        } else if (addonAmount > 0) {
          breakdownEl.innerHTML = `<p style="font-size:0.8rem; color:var(--muted);">Listing plan (Launching Offer): ₹${baseAmount.toLocaleString('en-IN')} &nbsp; + &nbsp; Feature On add-on: ₹${addonAmount.toLocaleString('en-IN')}</p>`;
        } else if (config.category === 'owner') {
          breakdownEl.innerHTML = `<p style="font-size:0.8rem; color:#047857; font-weight:600;">PG Owner Launching Offer: ₹${baseAmount.toLocaleString('en-IN')}</p>`;
        } else {
          breakdownEl.innerHTML = '';
        }
      }
      document.getElementById('pmt-amount-display').innerText = `₹${Number(config.amount).toLocaleString()}`;
      const btnRzpPage = document.getElementById('btn-open-rzp-page');
      if (btnRzpPage) {
        btnRzpPage.href = 'https://rzp.io/rzp/tdy5DLW';
        btnRzpPage.innerHTML = `<i data-lucide="external-link" style="width:17px;height:17px;"></i> <span>Pay ₹${Number(config.amount).toLocaleString()} on Razorpay Page ↗</span>`;
      }

      const resSummary = document.getElementById('pmt-resident-summary');
      if (resSummary) {
        if (config.residentDetails) {
          resSummary.innerHTML = `
            <strong>Resident Check-in:</strong> ${escapeHtml(config.residentDetails.name)} (+91 ${escapeHtml(config.residentDetails.phone)})<br>
            <span style="color:var(--muted)">Native: ${escapeHtml(config.residentDetails.nativePlace)} · Purpose: ${escapeHtml(config.residentDetails.purpose)}</span>
          `;
          resSummary.classList.remove('hidden');
        } else {
          resSummary.classList.add('hidden');
        }
      }

      switchPmtTab('razor');
      openModal('modal-payment-gateway');
    }

    function switchPmtTab(tab) {
      const selectedInput = document.getElementById('selected-pmt-method');
      if (selectedInput) selectedInput.value = tab;

      ['razor', 'upi', 'card', 'net'].forEach(t => {
        const btn = document.getElementById(`tab-${t}`);
        const panel = document.getElementById(`pmt-panel-${t}`);
        if (btn) {
          if (t === tab) {
            btn.classList.add('active');
            btn.style.background = 'var(--primary)';
            btn.style.color = '#fff';
          } else {
            btn.classList.remove('active');
            btn.style.background = 'transparent';
            btn.style.color = 'var(--text)';
          }
        }
        if (panel) {
          panel.classList.toggle('hidden', t !== tab);
        }
      });

      const confirmBtn = document.getElementById('btn-confirm-gateway-pmt');
      if (confirmBtn) {
        if (tab === 'razor') confirmBtn.innerHTML = '<i data-lucide="shield-check" style="width:14px;height:14px;display:inline-block;vertical-align:middle;margin-right:4px;"></i> Pay with Razorpay';
        else if (tab === 'upi') confirmBtn.innerHTML = '<i data-lucide="smartphone" style="width:14px;height:14px;display:inline-block;vertical-align:middle;margin-right:4px;"></i> Confirm Instant UPI Payment';
        else if (tab === 'card') confirmBtn.innerHTML = '<i data-lucide="credit-card" style="width:14px;height:14px;display:inline-block;vertical-align:middle;margin-right:4px;"></i> Pay via Credit/Debit Card';
        else if (tab === 'net') confirmBtn.innerHTML = '<i data-lucide="landmark" style="width:14px;height:14px;display:inline-block;vertical-align:middle;margin-right:4px;"></i> Pay via Net Banking';
        if (window.lucide) window.lucide.createIcons();
      }
    }

    let razorpayScriptPromise = null;

    function loadRazorpayScript() {
      if (window.Razorpay) return Promise.resolve();
      if (!razorpayScriptPromise) {
        razorpayScriptPromise = new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = 'https://checkout.razorpay.com/v1/checkout.js';
          script.onload = () => window.Razorpay
            ? resolve()
            : reject(new Error('Razorpay checkout did not initialize.'));
          script.onerror = () => reject(new Error('Razorpay checkout could not be loaded.'));
          document.head.appendChild(script);
        }).catch(error => {
          razorpayScriptPromise = null;
          throw error;
        });
      }
      return razorpayScriptPromise;
    }

    function trackRzpPaymentLinkOpened() {
      const pmt = state.pendingPayment;
      if (pmt) {
        console.info('Razorpay payment page opened for:', pmt.purpose, pmt.amount);
      }
    }

    window.trackRzpPaymentLinkOpened = trackRzpPaymentLinkOpened;

    async function processGatewayTransaction() {
      const pmt = state.pendingPayment;
      if (!pmt) return;

      const terms = document.getElementById('payment-terms');
      if (!terms || !terms.checked) {
        showAlert('Terms Required', 'Please review and accept the PgHub payment terms before confirming.');
        return;
      }

      const amountINR = Number(pmt.amount);
      const amountPaise = Math.round(amountINR * 100);
      const payBtn = document.getElementById('btn-confirm-gateway-pmt');
      const originalBtnHtml = payBtn ? payBtn.innerHTML : '';

      const setPayBtnBusy = (busy) => {
        if (!payBtn) return;
        payBtn.disabled = busy;
        if (busy) {
          payBtn.innerHTML = 'Connecting to Razorpay...';
        } else {
          payBtn.innerHTML = originalBtnHtml;
          if (window.lucide) window.lucide.createIcons();
        }
      };

      const recordPaymentSuccess = async (txId, methodType, orderId = null, signature = null) => {
        const isResidentPmt = pmt.category === 'resident' || Boolean(pmt.residentDetails);
        const platformFee = isResidentPmt ? Number(pmt.platformFee ?? 0) : amountINR;
        const roomFee = isResidentPmt ? Number(pmt.baseAmount || Math.max(0, amountINR - platformFee)) : 0;
        const ownerPayout = isResidentPmt ? roomFee : 0;
        const ownerEmail = pmt.ownerId || (isResidentPmt ? 'DarkGenisisApex@gmail.com' : getAccountIdentity(state.currentUser));
        const paymentRecord = {
          id: txId,
          bookingRef: pmt.bookingId || null,
          payer: getAccountIdentity(state.currentUser),
          ownerEmail,
          residentName: pmt.residentDetails?.name || null,
          phone: pmt.residentDetails?.phone || null,
          property: pmt.property || null,
          roomType: pmt.roomType || null,
          category: pmt.category || (pmt.residentDetails ? 'resident' : 'owner'),
          type: pmt.purpose || 'Accommodation Booking',
          roomFee,
          platformFee,
          ownerPayout,
          amount: `₹${amountINR.toLocaleString('en-IN')}`,
          amountNum: amountINR,
          rzpId: txId,
          razorpayOrderId: orderId,
          razorpaySignature: signature || null,
          method: methodType,
          date: new Date().toISOString().split('T')[0],
          status: pmt.residentDetails ? 'Paid & Confirmed' : 'Success',
          payoutStatus: isResidentPmt ? 'Room Fee -> PG Owner | Zero Brokerage · ₹0 Platform Fee' : 'Retained by PgHub'
        };
        state.payments.unshift(paymentRecord);

        if (!isResidentPmt) {
          await syncDb('save_owner_payment', { payment: paymentRecord });
        }

        closeModal('modal-payment-gateway');
        if (pmt.onSuccess) await pmt.onSuccess({ txId, methodType, orderId, signature, paymentRecord });
        state.pendingPayment = null;
        saveState();
      };

      setPayBtnBusy(true);

      let orderData = null;
      let orderError = '';
      try {
        const isResidentOrder = pmt.category === 'resident' || Boolean(pmt.residentDetails);
        const orderRoomFee = isResidentOrder ? Number(pmt.baseAmount || 0) : 0;
        const orderPlatformFee = isResidentOrder ? Number(pmt.platformFee ?? 0) : amountINR;
        const createResp = await fetch('/api/create-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            amount: amountINR,
            currency: 'INR',
            receipt: ('pghub_' + (pmt.bookingId || Date.now())).slice(0, 40),
            split: {
              roomFeeInr: orderRoomFee,
              platformFeeInr: orderPlatformFee,
              ownerEmail: pmt.ownerId || '',
              feeLabel: pmt.feeLabel || 'Launch Offer'
            },
            notes: {
              purpose: pmt.purpose || 'PgHub Payment',
              room_fee_inr: String(orderRoomFee),
              platform_fee_inr: String(orderPlatformFee),
              fee_label: 'Launch Offer'
            }
          })
        });
        const parsed = await createResp.json().catch(() => null);
        if (createResp.ok && parsed) {
          orderData = parsed;
        } else if (parsed && parsed.error) {
          orderError = parsed.error;
        }
      } catch (_err) {
        orderError = 'Payment order service is unreachable right now.';
      }

      if (!orderData || !orderData.order_id) {
        setPayBtnBusy(false);
        showAlert(
          'Payment Order Failed',
          orderError || 'Unable to create a verified Razorpay order. Please check your connection and try again.',
          true
        );
        return;
      }

      const razorpayKeyId = (orderData && orderData.key_id)
        || window.PGHUB_RAZORPAY_KEY_ID || import.meta.env.VITE_RAZORPAY_KEY_ID || '';

      let razorpayLoaded = false;
      try {
        await loadRazorpayScript();
        razorpayLoaded = (typeof window.Razorpay === 'function');
      } catch (_loadErr) {
        razorpayLoaded = false;
      }

      if (!razorpayLoaded || !window.Razorpay) {
        setPayBtnBusy(false);
        showAlert(
          'Payment Gateway Unavailable',
          'Could not load Razorpay Checkout right now. Your payment has NOT been processed. Please check your internet connection and try again.',
          true
        );
        return;
      }

      if (!razorpayKeyId) {
        setPayBtnBusy(false);
        showAlert(
          'Payment Gateway Not Configured',
          orderError || 'Razorpay Checkout key is not configured yet. Payment has NOT been completed.',
          true
        );
        return;
      }

      try {
        const checkoutOptions = {
          key: razorpayKeyId,
          amount: (orderData && orderData.amount != null) ? orderData.amount : amountPaise,
          currency: (orderData && orderData.currency) || 'INR',
          order_id: orderData.order_id,
          name: 'PgHub',
          description: pmt.purpose || 'PgHub Payment',
          image: window.location.origin + '/pghub-logo.jpg',
          prefill: {
            name: (pmt.residentDetails && pmt.residentDetails.name) || (state.currentUser && state.currentUser.name) || 'Resident',
            email: (pmt.residentDetails && pmt.residentDetails.email) || getAccountIdentity(state.currentUser),
            ...(pmt.residentDetails?.phone ? { contact: pmt.residentDetails.phone } : {})
          },
          notes: {
            purpose: pmt.purpose || 'PgHub Payment',
            bookingId: String(pmt.bookingId || Date.now())
          },
          theme: { color: '#4f46e5' },
          handler: async function(payment) {
            if (!payment || !payment.razorpay_payment_id || !payment.razorpay_order_id || !payment.razorpay_signature) {
              setPayBtnBusy(false);
              showAlert('Payment Not Verified', 'Incomplete Razorpay verification credentials returned. Please try again.', true);
              return;
            }
            let verified = false;
            let verifyErrorMsg = 'Signature verification failed. Payment was not marked as confirmed.';
            try {
              const verifyResp = await fetch('/api/verify-payment', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  razorpay_order_id: payment.razorpay_order_id,
                  razorpay_payment_id: payment.razorpay_payment_id,
                  razorpay_signature: payment.razorpay_signature
                })
              });
              const verifyJson = await verifyResp.json().catch(() => null);
              if (verifyResp.ok && verifyJson && verifyJson.ok === true) {
                verified = true;
              } else if (verifyJson?.error) {
                verifyErrorMsg = verifyJson.error;
              }
            } catch (_verifyErr) {
              verifyErrorMsg = `Unable to reach the payment verification server (Ref: ${payment.razorpay_payment_id}). Your booking has NOT been confirmed yet—please contact support if funds were debited.`;
            }
            if (!verified) {
              setPayBtnBusy(false);
              showAlert('Payment Verification Failed', verifyErrorMsg, true);
              return;
            }
            await recordPaymentSuccess(
              payment.razorpay_payment_id,
              'Razorpay Verified Checkout',
              payment.razorpay_order_id || orderData?.order_id || null,
              payment.razorpay_signature
            );
            setPayBtnBusy(false);
          },
          modal: {
            ondismiss: function() {
              setPayBtnBusy(false);
              console.info('Razorpay checkout modal closed by user without payment.');
            }
          }
        };

        const rzp = new window.Razorpay(checkoutOptions);
        rzp.on('payment.failed', function(resp) {
          setPayBtnBusy(false);
          const msg = (resp && resp.error && resp.error.description) || 'Payment was declined or cancelled.';
          showAlert('Payment Failed', `${msg} Your booking has not been completed.`, true);
        });
        rzp.open();
      } catch (openErr) {
        setPayBtnBusy(false);
        console.error('Razorpay checkout launch error:', openErr);
        showAlert(
          'Payment Not Completed',
          openErr?.message || 'Unable to launch Razorpay Checkout. Please verify payment gateway configuration and try again.',
          true
        );
      }
    }

    // LOGIN & USER PORTAL AUTH ROUTER
    let authDestination = '';
    let authPageMode = 'resident';
    let termsReturnModalId = '';

    function openTermsModal(role = 'user') {
      const selectedRole = role === 'all' ? 'all' : role === 'owner' ? 'owner' : 'resident';

      // Record currently open modal so it can be restored on close
      const openModals = Array.from(document.querySelectorAll('.modal-backdrop:not(.hidden)'))
        .filter(m => m.id !== 'modal-terms' && m.id !== 'modal-custom-alert');
      if (openModals.length > 0) {
        termsReturnModalId = openModals[openModals.length - 1].id;
      }

      const modalTitle = document.getElementById('terms-modal-title');
      const residentSection = document.querySelector('#modal-terms #terms-resident-section');
      const ownerSection = document.querySelector('#modal-terms #terms-owner-section');
      if (modalTitle) {
        modalTitle.innerText = selectedRole === 'owner'
          ? 'PG Owner Terms and Conditions'
          : selectedRole === 'all' ? 'PgHub Terms of Service' : 'Resident Terms and Conditions';
      }
      if (residentSection) residentSection.classList.toggle('hidden', selectedRole === 'owner');
      if (ownerSection) ownerSection.classList.toggle('hidden', selectedRole === 'resident');
      const ownerH4 = ownerSection?.querySelector('h4');
      const supportH4 = document.querySelector('#modal-terms section:last-child h4');
      if (ownerH4) {
        ownerH4.innerText = selectedRole === 'owner'
          ? '2. PG Owners & Property Listings'
          : '3. PG Owners & Property Listings';
      }
      if (supportH4) {
        supportH4.innerText = selectedRole === 'all' ? '4. Support' : '3. Support';
      }
      
      const termsModal = document.getElementById('modal-terms');
      if (termsModal) {
        termsModal.classList.remove('hidden');
        termsModal.style.zIndex = '10000';
      }
    }

    function closeTermsModal() {
      document.getElementById('modal-terms')?.classList.add('hidden');
      if (termsReturnModalId) {
        const returnModal = document.getElementById(termsReturnModalId);
        if (returnModal) returnModal.classList.remove('hidden');
        termsReturnModalId = '';
      }
    }

    function openPrivacyModal() {
      const openModals = Array.from(document.querySelectorAll('.modal-backdrop:not(.hidden)'))
        .filter(m => m.id !== 'modal-privacy' && m.id !== 'modal-custom-alert');
      if (openModals.length > 0) {
        termsReturnModalId = openModals[openModals.length - 1].id;
      }

      const privacyModal = document.getElementById('modal-privacy');
      if (privacyModal) {
        privacyModal.classList.remove('hidden');
        privacyModal.style.zIndex = '10000';
      }
    }

    function closePrivacyModal() {
      document.getElementById('modal-privacy')?.classList.add('hidden');
      if (termsReturnModalId) {
        const returnModal = document.getElementById(termsReturnModalId);
        if (returnModal) returnModal.classList.remove('hidden');
        termsReturnModalId = '';
      }
    }

    function recordTermsAcceptance(role, checkboxId) {
      const checkbox = document.getElementById(checkboxId);
      if (!checkbox?.checked) return false;
      const acceptedRole = role === 'owner' ? 'owner' : role === 'admin' ? 'admin' : 'resident';
      try {
        const acceptances = loadStoredValue('pghub_terms_acceptances_v1', {});
        acceptances[acceptedRole] = { acceptedAt: new Date().toISOString(), version: '2026-11-25' };
        localStorage.setItem('pghub_terms_acceptances_v1', JSON.stringify(acceptances));
        return true;
      } catch (error) {
        console.error('Terms acceptance could not be saved:', error.message);
        return false;
      }
    }

    function requireTermsAcceptance(role, checkboxId, statusId) {
      const checkbox = document.getElementById(checkboxId);
      if (!checkbox?.checked) {
        const status = document.getElementById(statusId);
        if (status) {
          status.innerText = 'Please review and accept the applicable terms before continuing.';
          status.classList.remove('hidden');
          status.classList.add('auth-error');
        }
        checkbox?.focus();
        return false;
      }
      if (!recordTermsAcceptance(role, checkboxId)) {
        const status = document.getElementById(statusId);
        if (status) {
          status.innerText = 'Your acceptance could not be saved in this browser. Check browser storage settings and try again.';
          status.classList.remove('hidden');
          status.classList.add('auth-error');
        }
        return false;
      }
      return true;
    }

    function openAuthPage(mode = 'resident') {
      document.querySelectorAll('.modal-backdrop').forEach(modal => modal.classList.add('hidden'));
      document.getElementById('app-header').classList.add('hidden');
      document.getElementById('admin-header').classList.add('hidden');
      document.querySelector('main').classList.add('hidden');
      document.getElementById('local-advertisement')?.classList.add('hidden');
      document.getElementById('app-footer').classList.add('hidden');
      authPageMode = mode === 'owner' ? 'owner' : 'resident';
      document.getElementById('auth-resident-card').classList.toggle('hidden', authPageMode === 'owner');
      document.getElementById('auth-owner-card').classList.toggle('hidden', authPageMode !== 'owner');
      document.getElementById('auth-page').classList.remove('hidden');
      if (authPageMode === 'owner') {
        document.getElementById('owner-login-email').value = '';
        document.getElementById('owner-login-pass').value = '';
        document.getElementById('owner-terms-accepted').checked = false;
        document.getElementById('owner-auth-status').classList.add('hidden');
      } else {
        const idEl = document.getElementById('auth-identifier');
        const passEl = document.getElementById('auth-password');
        if (idEl) idEl.value = '';
        if (passEl) passEl.value = '';
        const verCodeEl = document.getElementById('auth-verification-code');
        const verGrpEl = document.getElementById('auth-verification-group');
        const sendCodeEl = document.getElementById('auth-send-code');
        if (verCodeEl) verCodeEl.value = '';
        verGrpEl?.classList.add('hidden');
        if (sendCodeEl) sendCodeEl.innerText = 'Send sign-in link';
        toggleResidentAuthMode('login');
        authDestination = '';
        setAuthStatus('');
        const termsEl = document.getElementById('resident-terms-accepted');
        if (termsEl) termsEl.checked = false;
      }
      lucide.createIcons();
    }

    function openOwnerLoginPage() {
      openAuthPage('owner');
    }

    async function startOwnerApplication() {
      if (!isUserLoggedIn()) {
        state.pendingAuthAction = () => startOwnerApplication();
        openAuthPage('owner');
        return;
      }
      state.currentUser.role = 'owner';
      persistCurrentSession();
      document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
      document.getElementById('auth-page')?.classList.add('hidden');
      updateAuthUI();
      switchPortal('owner');
      navigateOwner('dash');
      if (isSupabaseConfigured() && state.supabaseSession?.user?.id) {
        try {
          await supabaseClient.from('profiles').update({ role: 'owner', owner_applied_at: new Date().toISOString() }).eq('id', state.supabaseSession.user.id);
        } catch (_) {}
      }
    }

    function completeOwnerPortalEntry(ownerUser) {
      sessionStorage.removeItem('pghub_oauth_intended_role');
      localStorage.removeItem('pghub_oauth_intended_role');
      setCurrentUser({ ...ownerUser, role: 'owner' });
      saveState();
      document.getElementById('auth-page')?.classList.add('hidden');
      document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
      updateAuthUI();
      switchPortal('owner');
      navigateOwner('dash');
      if (isSupabaseConfigured() && state.supabaseSession?.user?.id) {
        supabaseClient
          .from('profiles')
          .update({ role: 'owner' })
          .eq('id', state.supabaseSession.user.id)
          .then(() => {})
          .catch(() => {});
      }
      const pendingAction = state.pendingAuthAction;
      state.pendingAuthAction = null;
      if (pendingAction) pendingAction();
    }

    async function handleOwnerAuthSubmit(e) {
      if (e?.preventDefault) e.preventDefault();
      const statusEl = document.getElementById('owner-auth-status');
      if (statusEl) statusEl.classList.add('hidden');

      const termsCheckbox = document.getElementById('owner-terms-accepted');
      if (!termsCheckbox || !termsCheckbox.checked) {
        if (statusEl) {
          statusEl.innerText = 'Please agree to the PG Owner Terms and Conditions before continuing.';
          statusEl.classList.remove('hidden');
        }
        termsCheckbox?.focus();
        return;
      }
      recordTermsAcceptance('owner', 'owner-terms-accepted');

      const mode = document.getElementById('owner-auth-mode')?.value || 'login';
      const email = (document.getElementById('owner-login-email')?.value || '').trim();
      const pass = document.getElementById('owner-login-pass')?.value || '';

      if (!email || !email.includes('@')) {
        if (statusEl) {
          statusEl.innerText = 'Please enter a valid owner email address.';
          statusEl.classList.remove('hidden');
        }
        return;
      }
      if (!pass) {
        if (statusEl) {
          statusEl.innerText = 'Please enter your owner password.';
          statusEl.classList.remove('hidden');
        }
        return;
      }

      if (mode === 'register') {
        await handleOwnerRegister(email, pass);
        return;
      }

      // Check Supabase Password Login
      if (isSupabaseConfigured()) {
        try {
          const user = await signInWithSupabase(email, pass);
          if (user) {
            completeOwnerPortalEntry({
              email: user.email,
              name: (user.email || '').split('@')[0] || 'PG Owner',
              role: 'owner'
            });
            return;
          }
        } catch (error) {
          const msg = String(error?.message || '').toLowerCase();
          if (statusEl) {
            statusEl.innerText = msg.includes('confirm')
              ? 'Please confirm your email via the link sent to your inbox before signing in.'
              : 'Invalid email or password. Check your credentials or use the Register tab.';
            statusEl.classList.remove('hidden');
          }
          return;
        }
      }

      // Offline demo fallback (only active when Supabase is not configured)
      const ownerEmail = email.toLowerCase();
      completeOwnerPortalEntry({
        email: ownerEmail,
        name: ownerEmail.split('@')[0],
        role: 'owner',
        localSession: true
      });
    }

    async function handleOwnerRegister(email, password) {
      const statusEl = document.getElementById('owner-auth-status');
      if (!email || !email.includes('@') || !password) {
        if (statusEl) { statusEl.innerText = 'Please enter a valid email and password.'; statusEl.classList.remove('hidden'); }
        return;
      }
      if (password.length < 6) {
        if (statusEl) { statusEl.innerText = 'Password must be at least 6 characters.'; statusEl.classList.remove('hidden'); }
        return;
      }

      if (isSupabaseConfigured()) {
        try {
          const { data, error } = await supabaseClient.auth.signUp({ email, password });
          if (error) {
            const msg = String(error.message || '').toLowerCase();
            if (statusEl) {
              statusEl.innerText = msg.includes('already')
                ? 'An account with this email already exists. Please use Sign In.'
                : (error.message || 'Unable to register owner account.');
              statusEl.classList.remove('hidden');
            }
            return;
          }
          if (data?.user) {
            if (Array.isArray(data.user.identities) && data.user.identities.length === 0) {
              if (statusEl) {
                statusEl.innerText = 'An account with this email already exists. Please use Sign In instead.';
                statusEl.classList.remove('hidden');
              }
              return;
            }
            if (data.session) {
              state.supabaseSession = data.session;
              completeOwnerPortalEntry({ email: data.user.email || email.toLowerCase(), role: 'owner', localSession: false });
              return;
            }
            if (statusEl) {
              statusEl.innerText = 'Owner account created! Please check your email inbox and click the confirmation link before signing in.';
              statusEl.classList.remove('hidden');
            }
            return;
          }
        } catch (err) {
          if (statusEl) {
            statusEl.innerText = err?.message || 'Registration service unavailable. Please try again.';
            statusEl.classList.remove('hidden');
          }
          return;
        }
        return;
      }

      // Offline fallback (only when Supabase is not configured)
      const ownerEmail = email.toLowerCase();
      state.notifications.unshift({ id: Date.now(), recipient: ownerEmail, title: 'Owner Account Created', msg: `Welcome! Your PG Owner account has been created. Start listing your properties.`, date: new Date().toISOString().split('T')[0], isWarning: false });
      completeOwnerPortalEntry({ email: ownerEmail, name: ownerEmail.split('@')[0], role: 'owner', localSession: true });
    }

    function toggleOwnerAuthMode(mode) {
      const modeInput = document.getElementById('owner-auth-mode');
      if (modeInput) modeInput.value = mode;
      const title = document.getElementById('owner-auth-title');
      const submitBtn = document.getElementById('owner-auth-submit-btn');
      const switchLink = document.getElementById('owner-auth-switch-link');
      const passLabel = document.getElementById('owner-pass-label');
      const tabLogin = document.getElementById('tab-owner-login');
      const tabRegister = document.getElementById('tab-owner-register');
      if (mode === 'register') {
        if (title) title.innerText = 'Create Owner Account';
        if (submitBtn) submitBtn.innerText = 'Create Owner Account & Continue';
        if (switchLink) switchLink.innerHTML = 'Already have an account? <a href="#" onclick="toggleOwnerAuthMode(\'login\'); return false;">Sign in</a>';
        if (passLabel) passLabel.innerText = 'Create Password (min. 6 characters)';
        if (tabLogin) { tabLogin.style.background = 'var(--surface)'; tabLogin.style.color = 'var(--text)'; }
        if (tabRegister) { tabRegister.style.background = 'var(--primary)'; tabRegister.style.color = '#fff'; }
      } else {
        if (title) title.innerText = 'List your PG';
        if (submitBtn) submitBtn.innerText = 'Sign in to owner dashboard';
        if (switchLink) switchLink.innerHTML = 'New owner? <a href="#" onclick="toggleOwnerAuthMode(\'register\'); return false;">Create an owner account</a>';
        if (passLabel) passLabel.innerText = 'Password';
        if (tabLogin) { tabLogin.style.background = 'var(--primary)'; tabLogin.style.color = '#fff'; }
        if (tabRegister) { tabRegister.style.background = 'var(--surface)'; tabRegister.style.color = 'var(--text)'; }
      }
    }

    function closeAuthPage() {
      document.getElementById('auth-page').classList.add('hidden');
      const fallbackPortal = (state.activePortal === 'owner' && isAuthenticated('owner')) ? 'owner' : 'user';
      switchPortal(fallbackPortal);
    }

    function setAuthStatus(message, isError = false) {
      const status = document.getElementById('auth-status');
      status.innerText = message;
      status.classList.toggle('hidden', !message);
      status.classList.toggle('auth-error', isError);
    }

    function setAuthStatusIfHidden(message, isError = false) {
      if (document.getElementById('auth-status').classList.contains('hidden')) {
        setAuthStatus(message, isError);
      }
    }

    function getGoogleAuthReturnError() {
      const url = new URL(window.location.href);
      const parameters = [
        url.searchParams,
        new URLSearchParams(url.hash.slice(1))
      ];
      for (const params of parameters) {
        const error = params.get('error') || params.get('error_code');
        if (error || params.has('error_description')) return error || 'oauth_error';
      }
      return null;
    }

    function clearGoogleAuthReturnError() {
      const url = new URL(window.location.href);
      const errorParameters = ['error', 'error_code', 'error_description', 'error_uri', 'error_reason'];
      errorParameters.forEach(parameter => url.searchParams.delete(parameter));
      const hashParameters = new URLSearchParams(url.hash.slice(1));
      errorParameters.forEach(parameter => hashParameters.delete(parameter));
      url.hash = hashParameters.toString() ? `#${hashParameters.toString()}` : '';
      window.history.replaceState(window.history.state, '', url.toString());
    }

    function getAuthRedirectUrl() {
      const redirectUrl = new URL(window.location.href);
      redirectUrl.hash = '';
      redirectUrl.searchParams.delete('code');
      redirectUrl.searchParams.delete('error');
      redirectUrl.searchParams.delete('error_code');
      redirectUrl.searchParams.delete('error_description');
      redirectUrl.searchParams.delete('portal');
      return redirectUrl.toString();
    }

    function toggleResidentAuthMode(mode) {
      const modeInput = document.getElementById('resident-auth-mode');
      if (modeInput) modeInput.value = mode === 'register' ? 'register' : 'login';
      const title = document.getElementById('auth-page-title');
      const submitBtn = document.getElementById('auth-signin-btn');
      const passInput = document.getElementById('auth-password');
      const tabLogin = document.getElementById('tab-res-login');
      const tabRegister = document.getElementById('tab-res-register');
      setAuthStatus('');

      if (mode === 'register') {
        if (title) title.innerText = 'Create resident account';
        if (submitBtn) submitBtn.innerText = 'Create Account';
        if (passInput) {
          passInput.autocomplete = 'new-password';
          passInput.placeholder = 'Create password (min. 6 characters)';
        }
        if (tabLogin) { tabLogin.style.background = 'var(--surface)'; tabLogin.style.color = 'var(--text)'; }
        if (tabRegister) { tabRegister.style.background = 'var(--primary)'; tabRegister.style.color = '#fff'; }
      } else {
        if (title) title.innerText = 'Welcome back';
        if (submitBtn) submitBtn.innerText = 'Sign in';
        if (passInput) {
          passInput.autocomplete = 'current-password';
          passInput.placeholder = 'Enter your password';
        }
        if (tabLogin) { tabLogin.style.background = 'var(--primary)'; tabLogin.style.color = '#fff'; }
        if (tabRegister) { tabRegister.style.background = 'var(--surface)'; tabRegister.style.color = 'var(--text)'; }
      }
    }

    async function handleResidentRegister(email, password) {
      if (!email || !email.includes('@')) {
        setAuthStatus('Please enter a valid email address.', true);
        return;
      }
      if (!password || password.length < 6) {
        setAuthStatus('Password must be at least 6 characters long.', true);
        return;
      }

      if (isSupabaseConfigured()) {
        try {
          const { data, error } = await supabaseClient.auth.signUp({ email, password });
          if (error) {
            const msg = String(error.message || '').toLowerCase();
            setAuthStatus(
              msg.includes('already')
                ? 'An account with this email already exists. Please use Sign In instead.'
                : (error.message || 'Unable to create your account right now.'),
              true
            );
            return;
          }
          if (data?.user) {
            if (Array.isArray(data.user.identities) && data.user.identities.length === 0) {
              setAuthStatus('An account with this email already exists. Please switch to Sign In.', true);
              return;
            }
            if (data.session) {
              state.supabaseSession = data.session;
              setCurrentUser({ email: data.user.email || email.toLowerCase(), role: 'user' });
              closeAuthPage();
              closeModal('modal-login');
              document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
              updateAuthUI();
              switchPortal('user');
              navigateUser('home');
              renderUserPortal();
              renderPublicFeedbacks();
              const pendingAction = state.pendingAuthAction;
              state.pendingAuthAction = null;
              if (pendingAction) pendingAction();
              return;
            }
            setAuthStatus('Account created! Please check your email inbox to confirm your address before signing in.');
            return;
          }
        } catch (err) {
          setAuthStatus(err?.message || 'Registration service unavailable. Please try again.', true);
          return;
        }
        return;
      }

      // Offline fallback (only when Supabase is not configured)
      const residentEmail = email.toLowerCase();
      setCurrentUser({ email: residentEmail, role: 'user', localSession: true });
      closeAuthPage();
      closeModal('modal-login');
      document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
      updateAuthUI();
      switchPortal('user');
      navigateUser('home');
      renderUserPortal();
      renderPublicFeedbacks();
      const pendingAction = state.pendingAuthAction;
      state.pendingAuthAction = null;
      if (pendingAction) pendingAction();
    }

    async function handleResidentEmailPasswordLogin() {
      if (!requireTermsAcceptance('resident', 'resident-terms-accepted', 'auth-status')) return;
      const mode = document.getElementById('resident-auth-mode')?.value || 'login';
      const email = document.getElementById('auth-identifier')?.value.trim() || '';
      const password = document.getElementById('auth-password')?.value || '';
      if (!email) {
        setAuthStatus('Please enter your email address.', true);
        return;
      }
      if (!password) {
        setAuthStatus('Please enter your password.', true);
        return;
      }

      if (mode === 'register') {
        await handleResidentRegister(email, password);
        return;
      }

      const cleanEmail = email.toLowerCase().trim();
      const cleanPass = password.trim();

      const isAdminEmail = cleanEmail === 'darkgenisisapex@gmail.com' ||
                           cleanEmail === 'darkgenesisapex@gmail.com' ||
                           cleanEmail === 'admin@pghub.com';

      // Verify administrator login strictly server-side
      if (isAdminEmail) {
        try {
          const adminResp = await fetch('/api/admin-verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: cleanEmail, password: cleanPass })
          });
          if (adminResp.ok) {
            const adminData = await adminResp.json();
            if (adminData.ok && adminData.user?.adminToken) {
              setCurrentUser(adminData.user);
              closeAuthPage();
              closeModal('modal-login');
              document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
              updateAuthUI();
              switchPortal('admin');
              return;
            }
          }
        } catch (_) {}

        setAuthStatus('Invalid administrator password. Please use Master Admin credentials.', true);
        return;
      }

      // Authenticate via Supabase (never fall back to unauthenticated localSession when Supabase is configured)
      if (isSupabaseConfigured()) {
        try {
          const user = await signInWithSupabase(email, password);
          const authenticatedRole = normalizePortalRole(await resolveAuthenticatedRole(user.app_metadata?.role || 'user'));
          setCurrentUser({ email: user.email, role: authenticatedRole });
          closeAuthPage();
          closeModal('modal-login');
          document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
          updateAuthUI();
          switchPortal(authenticatedRole);
          if (authenticatedRole === 'user') {
            navigateUser('home');
            renderUserPortal();
            renderPublicFeedbacks();
          }
          const pendingAction = state.pendingAuthAction;
          state.pendingAuthAction = null;
          if (pendingAction) pendingAction();
          return;
        } catch (error) {
          const msg = String(error?.message || '').toLowerCase();
          setAuthStatus(
            msg.includes('confirm')
              ? 'Please confirm your email address via the link sent to your inbox before signing in.'
              : 'Invalid email or password. Use "Create Account" above or "Continue with Google" if you are new.',
            true
          );
          return;
        }
      }

      // Offline demo fallback (only when Supabase is not configured)
      const residentEmail = email.toLowerCase();
      setCurrentUser({ email: residentEmail, role: 'user', localSession: true });
      closeAuthPage();
      closeModal('modal-login');
      document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
      updateAuthUI();
      switchPortal('user');
      navigateUser('home');
      renderUserPortal();
      renderPublicFeedbacks();
      const pendingAction = state.pendingAuthAction;
      state.pendingAuthAction = null;
      if (pendingAction) pendingAction();
    }

    window.handleResidentEmailPasswordLogin = handleResidentEmailPasswordLogin;

    async function sendAuthCode() {
      if (!requireTermsAcceptance('resident', 'resident-terms-accepted', 'auth-status')) return;
      const input = document.getElementById('auth-identifier');
      const destination = input?.value.trim() || '';
      if (!input || !input.checkValidity()) {
        input?.reportValidity();
        return;
      }
      if (!isSupabaseConfigured()) {
        setAuthStatus('Sign-in is not configured yet. Connect PgHub to Supabase Auth to continue.', true);
        return;
      }

      const sendButton = document.getElementById('auth-send-code');
      if (sendButton) sendButton.disabled = true;
      setAuthStatus('Sending your sign-in details...');
      try {
        const { error } = await supabaseClient.auth.signInWithOtp({
          email: destination,
          options: { shouldCreateUser: true, emailRedirectTo: getAuthRedirectUrl() }
        });
        if (error) throw error;
        authDestination = destination;
        document.getElementById('auth-verification-group')?.classList.remove('hidden');
        if (sendButton) sendButton.innerText = 'Resend sign-in link';
        setAuthStatus(`Check ${authDestination} for your sign-in link.`);
      } catch (error) {
        setAuthStatus(error.message || 'Unable to send sign-in details. Check the Supabase Auth configuration and try again.', true);
      } finally {
        if (sendButton) sendButton.disabled = false;
      }
    }

    async function verifyAuthCode() {
      if (!requireTermsAcceptance('resident', 'resident-terms-accepted', 'auth-status')) return;
      const token = document.getElementById('auth-verification-code')?.value.trim() || '';
      if (!authDestination || !/^\d{6}$/.test(token)) {
        setAuthStatus('Enter the 6-digit verification code sent to you.', true);
        return;
      }

      try {
        const { data, error } = await supabaseClient.auth.verifyOtp({
          email: authDestination,
          token,
          type: 'email'
        });
        if (error) throw error;
        if (!data.user) throw new Error('Verification succeeded, but no user session was returned.');
        state.supabaseSession = data.session || null;
        const sessionRole = normalizePortalRole(data.user.app_metadata?.role || 'user');
        setCurrentUser({ email: data.user.email || data.user.phone, phone: data.user.phone || null, role: sessionRole });
        state.currentUser.role = normalizePortalRole(await resolveAuthenticatedRole(sessionRole));
        persistCurrentSession();
        closeAuthPage();
        switchPortal(state.currentUser.role);
        setAuthStatus('');
        const pendingAction = state.pendingAuthAction;
        state.pendingAuthAction = null;
        if (pendingAction) pendingAction();
      } catch (error) {
        setAuthStatus(error.message || 'That code could not be verified. Request a new code and try again.', true);
      }
    }

    async function signInWithGoogle() {
      const ownerCardVisible = !document.getElementById('auth-owner-card')?.classList.contains('hidden');
      const isOwnerMode = authPageMode === 'owner' || ownerCardVisible;
      const termsCheckboxId = isOwnerMode ? 'owner-terms-accepted' : 'resident-terms-accepted';
      const statusElementId = isOwnerMode ? 'owner-auth-status' : 'auth-status';
      const termsRole = isOwnerMode ? 'owner' : 'resident';

      if (!requireTermsAcceptance(termsRole, termsCheckboxId, statusElementId)) return;

      const googleButton = isOwnerMode ? (document.getElementById('owner-google-button') || document.getElementById('auth-google-button')) : document.getElementById('auth-google-button');
      if (!googleButton || googleButton.disabled) return;

      const setStatus = (msg, isErr = false) => {
        if (isOwnerMode) {
          const el = document.getElementById('owner-auth-status');
          if (el) {
            el.innerText = msg;
            el.classList.toggle('hidden', !msg);
            el.classList.toggle('auth-error', isErr);
          }
        } else {
          setAuthStatus(msg, isErr);
        }
      };

      if (!isSupabaseConfigured()) {
        setStatus('Google sign-in is not configured yet. Connect PgHub to Supabase Auth to continue.', true);
        return;
      }
      if (!['http:', 'https:'].includes(window.location.protocol)) {
        setStatus('Google sign-in requires PgHub to run from a local or hosted web address, not a file opened directly.', true);
        return;
      }

      const googleButtonLabel = isOwnerMode ? document.getElementById('owner-google-button-label') : document.getElementById('auth-google-button-label');
      googleButton.disabled = true;
      googleButton.setAttribute('aria-busy', 'true');
      if (googleButtonLabel) googleButtonLabel.innerText = 'Connecting to Google...';
      setStatus('Redirecting to Google...');
      try {
        const intendedRole = isOwnerMode ? 'owner' : 'user';
        pendingOAuthIntendedRole = intendedRole;
        sessionStorage.setItem('pghub_oauth_intended_role', intendedRole);
        localStorage.setItem('pghub_oauth_intended_role', intendedRole);
        const { error } = await supabaseClient.auth.signInWithOAuth({
          provider: 'google',
          options: { redirectTo: getAuthRedirectUrl() }
        });
        if (error) throw error;
      } catch (error) {
        pendingOAuthIntendedRole = null;
        sessionStorage.removeItem('pghub_oauth_intended_role');
        localStorage.removeItem('pghub_oauth_intended_role');
        googleButton.disabled = false;
        googleButton.removeAttribute('aria-busy');
        if (googleButtonLabel) googleButtonLabel.innerText = 'Continue with Google';
        setStatus(error.message || 'Google sign-in could not be started. Check the Google provider settings in Supabase.', true);
      }
    }

    function openLoginModal() {
      document.getElementById('workspace-terms-accepted').checked = false;
      document.getElementById('workspace-login-status').classList.add('hidden');
      openModal('modal-login');
      toggleLoginFields();
    }

    function openSecretAdminModal() {
      document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
      const modal = document.getElementById('modal-secret-admin');
      if (modal) {
        modal.classList.remove('hidden');
        const passInput = document.getElementById('secret-admin-password');
        if (passInput) passInput.value = '';
        const statusEl = document.getElementById('secret-admin-status');
        if (statusEl) statusEl.classList.add('hidden');
      }
      if (window.lucide) window.lucide.createIcons();
    }

    async function handleSecretAdminLogin(e) {
      if (e?.preventDefault) e.preventDefault();
      const emailInput = document.getElementById('secret-admin-email');
      const passInput = document.getElementById('secret-admin-password');
      const statusEl = document.getElementById('secret-admin-status');

      const email = (emailInput?.value || '').toLowerCase().trim();
      const password = (passInput?.value || '').trim();

      if (!email || !password) {
        if (statusEl) {
          statusEl.innerText = 'Please enter administrator email and password.';
          statusEl.classList.remove('hidden');
        }
        return;
      }

      try {
        const resp = await fetch('/api/admin-verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password })
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.ok && data.ok && data.user?.adminToken) {
          setCurrentUser(data.user);
          closeModal('modal-secret-admin');
          document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
          updateAuthUI();
          switchPortal('admin');
          return;
        }
        if (statusEl) {
          statusEl.innerText = data?.error || 'Invalid administrator credentials. Access restricted.';
          statusEl.classList.remove('hidden');
        }
        return;
      } catch (_) {
        if (statusEl) {
          statusEl.innerText = 'Unable to contact admin verification service. Ensure Netlify/server API is running.';
          statusEl.classList.remove('hidden');
        }
        return;
      }
    }

    function openAdminAccessModal() {
      openSecretAdminModal();
    }

    function selectWorkspaceRole(role) {
      const roleInput = document.getElementById('login-role');
      if (roleInput) roleInput.value = role;
      document.querySelectorAll('.workspace-role-card').forEach(card => {
        card.classList.remove('selected');
      });
      const targetedCard = document.getElementById(`role-card-${role}`);
      if (targetedCard) {
        targetedCard.classList.add('selected');
      } else {
        const cards = document.querySelectorAll('.workspace-role-card');
        if (role === 'user' && cards[0]) cards[0].classList.add('selected');
        if (role === 'owner' && cards[1]) cards[1].classList.add('selected');
        if (role === 'admin' && cards[2]) cards[2].classList.add('selected');
      }
      toggleLoginFields();
      if (window.lucide) window.lucide.createIcons();
    }

    function quickDevSwitchWorkspace() {
      const role = document.getElementById('login-role')?.value || 'user';
      closeModal('modal-login');
      switchPortal(role);
    }

    function toggleLoginFields() {
      const role = document.getElementById('login-role')?.value || 'user';
      const lbl = document.getElementById('lbl-login-id');
      const input = document.getElementById('login-id');
      const adminSecretField = document.getElementById('admin-secret-field');

      if (input) {
        input.value = '';
        input.placeholder = 'DarkGenisisApex@gmail.com';
      }

      if (adminSecretField) {
        adminSecretField.classList.toggle('hidden', role !== 'admin');
      }

      if (lbl) {
        if (role === 'admin') {
          lbl.innerText = "Admin Login ID";
          if (input) input.placeholder = 'DarkGenisisApex@gmail.com';
        } else if (role === 'owner') {
          lbl.innerText = "PG Owner Email";
        } else {
          lbl.innerText = "Resident Email";
        }
      }

      const indicator = document.getElementById('current-role-indicator');
      if (indicator) {
        const labels = { user: 'User', owner: 'Owner', admin: 'Admin' };
        indicator.innerText = labels[state.currentUser?.role] || 'User';
      }
    }

    function togglePasswordVisibility() {
      const passwordInput = document.getElementById('login-pass');
      const toggle = document.getElementById('login-pass-toggle');
      const isHidden = passwordInput.type === 'password';
      passwordInput.type = isHidden ? 'text' : 'password';
      toggle.setAttribute('aria-label', isHidden ? 'Hide password' : 'Show password');
      toggle.title = isHidden ? 'Hide password' : 'Show password';
      toggle.innerHTML = `<i data-lucide="${isHidden ? 'eye-off' : 'eye'}"></i>`;
      lucide.createIcons();
    }

    async function handleLoginSubmit(e, termsAlreadyAccepted = false) {
      if (e?.preventDefault) e.preventDefault();
      const id = document.getElementById('login-id')?.value.trim() || '';
      const role = document.getElementById('login-role')?.value || 'user';
      const password = document.getElementById('login-pass')?.value || '';
      if (!termsAlreadyAccepted && !requireTermsAcceptance(role, 'workspace-terms-accepted', 'workspace-login-status')) return;

      const cleanId = id.toLowerCase().trim();
      const cleanPass = password.trim();

      const isAdminEmail = cleanId === 'darkgenisisapex@gmail.com' ||
                           cleanId === 'darkgenesisapex@gmail.com' ||
                           cleanId === 'admin@pghub.com';

      // Verify Master Admin credentials strictly server-side
      if (role === 'admin' || isAdminEmail) {
        try {
          const resp = await fetch('/api/admin-verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: cleanId, password: cleanPass, secretKey: document.getElementById('admin-secret-key')?.value.trim() || '' })
          });
          const data = await resp.json().catch(() => ({}));
          if (resp.ok && data.ok && data.user?.adminToken) {
            setCurrentUser(data.user);
            closeModal('modal-login');
            closeAuthPage();
            document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
            updateAuthUI();
            switchPortal('admin');
            const pendingAction = state.pendingAuthAction;
            state.pendingAuthAction = null;
            if (pendingAction) pendingAction();
            return;
          }
          showAlert('Admin Access Denied', data.error || 'Authentication failed. Please verify admin credentials.');
          return;
        } catch (_err) {
          showAlert('Admin Authentication Error', 'Could not verify admin credentials with server.');
          return;
        }
      }

      if (isSupabaseConfigured()) {
        try {
          const user = await signInWithSupabase(id, password);
          if (user) {
            const targetRole = role === 'owner' ? 'owner' : 'user';
            setCurrentUser({
              email: user.email,
              name: (user.email || '').split('@')[0],
              role: targetRole
            });
            closeModal('modal-login');
            document.getElementById('auth-page')?.classList.add('hidden');
            document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
            updateAuthUI();
            switchPortal(targetRole);
            const pendingAction = state.pendingAuthAction;
            state.pendingAuthAction = null;
            if (pendingAction) pendingAction();
            return;
          }
        } catch (error) {
          const msg = String(error?.message || '').toLowerCase();
          showAlert(
            'Sign In Failed',
            msg.includes('confirm')
              ? 'Please confirm your email via the link sent to your inbox before signing in.'
              : (error?.message || 'Invalid email or password. Please verify your credentials or create an account.')
          );
          return;
        }
      }

      // Offline demo fallback (only active when Supabase is not configured)
      if (!cleanId) {
        showAlert("Missing Email", "Please enter your email address to continue.");
        return;
      }
      const targetRole = role === 'owner' ? 'owner' : 'user';
      setCurrentUser({
        email: cleanId,
        name: cleanId.split('@')[0] || (targetRole === 'owner' ? 'PG Owner' : 'Resident'),
        role: targetRole,
        localSession: true
      });
      closeModal('modal-login');
      document.getElementById('auth-page')?.classList.add('hidden');
      document.querySelectorAll('.modal-backdrop').forEach(el => el.classList.add('hidden'));
      updateAuthUI();
      switchPortal(targetRole);
      const pendingAction = state.pendingAuthAction;
      state.pendingAuthAction = null;
      if (pendingAction) pendingAction();
    }
  
// Export all functions explicitly to window for HTML event handlers
const allExportedFunctions = {
  applyListingFilters, clearUserNotifications, closeAuthPage, closeModal, closeTermsModal, closePrivacyModal,
  confirmAdminHideProperty, confirmTermsAndOpenAddPg,
  downloadPdfInvoice,
  filterResidentReviews, findNearMePgs, handleFeedbackSubmit, handleHeaderAuthClick, handleHeaderOwnerClick,
  handleLoginSubmit, handleMultiImageUpload, handleOwnerAddPgSubmit, handleOwnerAuthSubmit,
  handleOwnerFeedbackSubmit, handleResidentEmailPasswordLogin, handleResidentRegister, handleSignOut,
  initiateUserBookingPayment, markAllNotificationsRead, moveDetailImage, moveCardImage, navigateOwner, navigateUser,
  openAdminAccessModal, openAuthPage, openLoginModal, openNotificationsModal, openOwnerAddPgFlow, openPrivacyModal,
  openTermsModal, processGatewayTransaction, recordTermsAcceptance, renderBookingBillBanner, resetListingFilters,
  selectDiscountOffer, selectFeaturingPlan, selectListingPlan, selectWorkspaceRole, sendAuthCode, setOwnerRating, setPgListingRating,
  setRating, signInWithGoogle, submitBookingResidentDetails, switchAdminTab, switchAdminWorkspace, switchFeedbackView,
  switchPaymentView, switchPmtTab, switchPortal, toggleCustomReasonInput, toggleOwnerAuthMode,
  updateOwnerDiscountPreview,
  exitAdminWorkspace,
  toggleOwnerOtherFields, togglePasswordVisibility, toggleProceedAddPgBtn, toggleResidentAuthMode, verifyAuthCode,
  renderAdminPgs, renderAdminPayments, renderAdminBookings, renderAdminFeedbacks,
  renderUserFeedbackPage, renderPublicFeedbacks, triggerAdminHideReasonModal, adminShowProperty, adminDeleteProperty,
  formatListingPeriodDates, trackRzpPaymentLinkOpened, openPgDetailModal, toggleFav,
  approveOwnerApplication, updateFeedbackStatus, renderUserPortal,
  openSecretAdminModal, handleSecretAdminLogin, updateHeroStats,
  openRenewListingModal, selectRenewPlan, selectRenewFeaturing, submitOwnerRenewalPayment, updateUserThankYouBanner,
  openFeatureListingModal, selectStandaloneFeaturePlan, submitOwnerFeaturePayment,
  markAdminNotificationsRead, openOwnerEditPgModal, finalizeOwnerListingUpdate
};

for (const [name, fn] of Object.entries(allExportedFunctions)) {
  if (typeof fn !== 'undefined') {
    window[name] = fn;
  }
}

if (document.readyState === 'loading') {
  document.addEventListener("DOMContentLoaded", initApp);
} else {
  initApp();
}
