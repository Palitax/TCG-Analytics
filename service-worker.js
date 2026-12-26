const SUPABASE_URL = "https://api-supabase.rohdedigital.de";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNjQxNzY5MjAwLCJleHAiOjI3OTk1MzU2MDB9.dLVXX_m4DKuyn028uVpXtQOI_Kp08FmTZ8GvTqT0DSk";



// Clean up legacy dynamic and session declarativeNetRequest rules to avoid cross-origin interference
if (typeof chrome !== 'undefined' && chrome.declarativeNetRequest) {
  chrome.declarativeNetRequest.getDynamicRules?.().then(rules => {
    const ids = rules.map(r => r.id);
    if (ids.length > 0) {
      chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: ids, addRules: [] });
    }
  }).catch(err => console.warn('Failed cleaning dynamic declarativeNetRequest rules:', err));

  chrome.declarativeNetRequest.getSessionRules?.().then(rules => {
    const ids = rules.map(r => r.id);
    if (ids.length > 0) {
      chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids, addRules: [] });
    }
  }).catch(() => {});
}

// Convert Image Blob to WebP format with max dimension scaling via OffscreenCanvas
async function convertImageBlobToWebP(blob, maxDimension = 800, quality = 0.8) {
  if (!blob) return null;
  try {
    const imageBitmap = await createImageBitmap(blob);
    let width = imageBitmap.width;
    let height = imageBitmap.height;

    if (width > maxDimension || height > maxDimension) {
      if (width > height) {
        height = Math.round((height * maxDimension) / width);
        width = maxDimension;
      } else {
        width = Math.round((width * maxDimension) / height);
        height = maxDimension;
      }
    }

    const offscreen = new OffscreenCanvas(width, height);
    const ctx = offscreen.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(imageBitmap, 0, 0, width, height);

    const webpBlob = await offscreen.convertToBlob({ type: 'image/webp', quality: quality });
    return webpBlob;
  } catch (err) {
    console.warn("OffscreenCanvas WebP conversion fallback:", err);
    return blob;
  }
}

// Fetch remote image directly as a binary Blob in background service worker
async function fetchImageBlob(url) {
  if (!url) return null;
  try {
    if (url.startsWith('data:')) {
      const res = await fetch(url);
      return await res.blob();
    }
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.blob();
  } catch (err) {
    console.error("Failed to fetch image blob directly:", err);
    return null;
  }
}

// Robust base64url decoder to decode JWT payload safely
function decodeJWT(token) {
  try {
    const base64Url = token.split('.')[1];
    if (!base64Url) return null;
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    const pad = base64.length % 4;
    const padded = pad ? base64 + '='.repeat(4 - pad) : base64;
    return JSON.parse(atob(padded));
  } catch (err) {
    console.error("Failed to decode JWT:", err);
    return null;
  }
}

let refreshPromise = null;

// Helper to get active session tokens, with auto-refresh if expired
async function getSession() {
  const { session } = await chrome.storage.local.get('session');
  if (!session || !session.access_token) return null;

  // Auto-heal: If access_token is bloated (> 2500 chars from legacy user_metadata), force refresh
  if (session.access_token && session.access_token.length > 2500) {
    console.warn("[TCG Tracker SW] Stored access token is oversized (> 2500 chars). Forcing session refresh...");
    try {
      if (session.refresh_token) {
        const refreshed = await refreshSession(session.refresh_token);
        if (refreshed && refreshed.access_token && refreshed.access_token.length <= 2500) {
          return refreshed;
        }
      }
    } catch (err) {
      console.error("[TCG Tracker SW] Failed to refresh oversized session:", err);
    }
  }

  // Check if access token is expired or close to expiry (e.g. expires in less than 5 minutes)
  try {
    const payload = decodeJWT(session.access_token);
    if (!payload) return null;
    
    const now = Math.floor(Date.now() / 1000);
    
    // If token has more than 5 minutes remaining, return it directly
    if (payload.exp && payload.exp - now >= 300) {
      return session;
    }

    // If token is expiring in under 5 minutes or already expired, attempt refresh
    if (session.refresh_token) {
      console.log("[SW] Access token expiring soon or expired. Attempting refresh...");
      const refreshed = await refreshSession(session.refresh_token);
      if (refreshed) return refreshed;
    }

    // Fallback: If refresh failed or was unavailable, BUT current token hasn't reached its exp timestamp yet:
    if (payload.exp && now < payload.exp) {
      console.warn("[SW] Token refresh did not complete, but current access_token is still unexpired. Retaining session.");
      return session;
    }

    // Only return null if token is TRULY expired and refresh failed
    console.warn("[SW] Access token is expired and refresh failed.");
    return null;
  } catch (err) {
    console.error("Error checking token expiry:", err);
    return null;
  }
}

// Refresh Supabase session using the refresh token (with concurrency lock to prevent parallel token reuse failures)
async function refreshSession(refreshToken) {
  if (!refreshToken) return null;
  
  if (refreshPromise) {
    console.log("[SW] Concurrent refresh attempt detected. Reusing existing refresh promise...");
    return await refreshPromise;
  }

  refreshPromise = (async () => {
    try {
      // Check if session was already refreshed by another tab/call while waiting
      const { session: currentSession } = await chrome.storage.local.get('session');
      if (currentSession && currentSession.access_token) {
        const currentPayload = decodeJWT(currentSession.access_token);
        const nowSec = Math.floor(Date.now() / 1000);
        if (currentPayload && currentPayload.exp && (currentPayload.exp - nowSec >= 300)) {
          console.log("[SW] Session was already refreshed by another request.");
          return currentSession;
        }
      }

      const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        credentials: "omit",
        headers: {
          "apikey": SUPABASE_ANON_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ refresh_token: refreshToken })
      });

      if (!response.ok) {
        const status = response.status;
        console.warn(`[SW] Supabase refresh token endpoint returned HTTP ${status}`);
        
        // Only clear session if token is 400/401 AND the current access token is already expired
        if (status === 400 || status === 401) {
          const { session: latestSession } = await chrome.storage.local.get('session');
          if (latestSession && latestSession.access_token) {
            const payload = decodeJWT(latestSession.access_token);
            const nowSec = Math.floor(Date.now() / 1000);
            if (!payload || !payload.exp || nowSec >= payload.exp) {
              console.warn("[SW] Refresh token rejected and access token is expired. Removing session.");
              await chrome.storage.local.remove('session');
              return null;
            } else {
              console.warn("[SW] Refresh token rejected but access token is still unexpired. Retaining session.");
              return latestSession;
            }
          }
          await chrome.storage.local.remove('session');
        }
        return null;
      }

      const data = await response.json();
      if (!data || !data.access_token) return null;

      const payload = decodeJWT(data.access_token);
      const newSession = {
        access_token: data.access_token,
        refresh_token: data.refresh_token || refreshToken,
        user: data.user || (payload ? { id: payload.sub, email: payload.email } : null)
      };

      await chrome.storage.local.set({ session: newSession });
      console.log("[SW] Session refreshed successfully.");
      return newSession;
    } catch (err) {
      console.warn("[SW] Token refresh network error:", err);
      return null;
    } finally {
      refreshPromise = null;
    }
  })();

  return await refreshPromise;
}

// Trigger Google OAuth authorization flow via launchWebAuthFlow, with fallback to Webapp Login tab
async function loginUser() {
  const redirectUrl = chrome.identity.getRedirectURL();
  const authUrl = `${SUPABASE_URL}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(redirectUrl)}`;

  console.log("Starting Web Auth Flow on URL:", authUrl, "Redirect URL:", redirectUrl);
  
  try {
    return await new Promise((resolve, reject) => {
      chrome.identity.launchWebAuthFlow({
        url: authUrl,
        interactive: true
      }, async (responseUrl) => {
        if (chrome.runtime.lastError || !responseUrl) {
          const errMsg = chrome.runtime.lastError?.message || "OAuth Flow cancelled";
          console.warn("[SW] launchWebAuthFlow warning:", errMsg);
          return reject(new Error(errMsg));
        }

        try {
          const url = new URL(responseUrl.replace('#', '?'));
          const accessToken = url.searchParams.get('access_token');
          const refreshToken = url.searchParams.get('refresh_token');

          if (!accessToken) {
            throw new Error("Missing access_token in OAuth callback response");
          }

          const payload = decodeJWT(accessToken);
          if (!payload) {
            throw new Error("Failed to decode JWT response from OAuth provider");
          }

          const session = {
            access_token: accessToken,
            refresh_token: refreshToken || '',
            user: {
              id: payload.sub,
              email: payload.email
            }
          };

          await chrome.storage.local.set({ session });
          console.log("Login successful for user:", payload.email);
          resolve(session);
        } catch (err) {
          reject(err);
        }
      });
    });
  } catch (flowError) {
    console.warn("[SW] launchWebAuthFlow failed, opening webapp login tab fallback...", flowError.message);
    const webappUrl = "https://tcg-analytics-chi.vercel.app/#/login?from=extension";
    await chrome.tabs.create({ url: webappUrl });
    return { fallbackOpened: true, message: "Bitte schließe die Google-Anmeldung im geöffneten Browser-Tab ab." };
  }
}

// Main message listener
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message.action === "login") {
        const sessionResult = await loginUser();
        if (sessionResult && sessionResult.fallbackOpened) {
          sendResponse({ success: false, fallbackOpened: true, message: sessionResult.message });
        } else {
          sendResponse({ success: true, user: sessionResult?.user });
        }
      } 
      
      else if (message.action === "logout") {
        await chrome.storage.local.remove('session');
        sendResponse({ success: true });
      } 
      
      else if (message.action === "getSession") {
        const session = await getSession();
        sendResponse({ authenticated: !!session, user: session?.user || null });
      }

      else if (message.action === "setSession") {
        if (message.session && message.session.access_token) {
          const incomingToken = message.session.access_token;
          const incomingPayload = decodeJWT(incomingToken);
          
          if (incomingPayload) {
            const nowSec = Math.floor(Date.now() / 1000);
            if (!incomingPayload.exp || incomingPayload.exp > nowSec) {
              const { session: existingSession } = await chrome.storage.local.get('session');
              
              // Preserve existing refresh_token if incoming session payload does not include one
              const finalRefreshToken = message.session.refresh_token || existingSession?.refresh_token || '';
              
              const cleanSession = {
                access_token: incomingToken,
                refresh_token: finalRefreshToken,
                user: message.session.user || existingSession?.user || { id: incomingPayload.sub, email: incomingPayload.email }
              };

              await chrome.storage.local.set({ session: cleanSession });
              console.log("[SW] Session synced safely from webapp:", cleanSession.user?.email);
              sendResponse({ success: true });
              return;
            }
          }
        }
        sendResponse({ success: false });
      }
      
      else if (message.action === "scanCard") {
        const session = await getSession();
        if (!session) {
          return sendResponse({ error: "UNAUTHENTICATED" });
        }

        const {
          tcg,
          cardId,
          condition,
          language,
          sellerCountry,
          currentPrice,
          comment,
          force,
          skipUpload,
          matchedCondition,
          matchedLanguage,
          matchedCountry
        } = message;
        const accessToken = session.access_token;
        const userId = session.user.id;
        const lockKey = `${tcg}|${cardId}|${condition}|${language}|${sellerCountry}`;

        const { manual_scan_locks: manualLocks = {} } = await chrome.storage.local
          .get("manual_scan_locks")
          .catch(() => ({}));

        // Explicit Force Sync clears any manual override lock for this filter combination
        if (force === true && manualLocks[lockKey]) {
          delete manualLocks[lockKey];
          await chrome.storage.local.set({ manual_scan_locks: manualLocks }).catch(() => {});
        }

        // 1. Fetch full historical price list from Supabase sorted ascending (oldest first)
        const getUrl = `${SUPABASE_URL}/rest/v1/price_history?tcg=eq.${encodeURIComponent(tcg)}&card_id=eq.${encodeURIComponent(cardId)}&condition=eq.${encodeURIComponent(condition)}&language=eq.${encodeURIComponent(language)}&seller_country=eq.${encodeURIComponent(sellerCountry)}&order=scanned_at.asc`;
        
        let getResponse = await fetch(getUrl, {
          method: "GET",
          cache: "no-store",
          credentials: "omit",
          headers: {
            "apikey": SUPABASE_ANON_KEY,
            "Authorization": `Bearer ${accessToken}`
          },
          signal: AbortSignal.timeout(8000)
        });

        if (!getResponse.ok) {
          const errBody = await getResponse.json().catch(() => ({}));
          const errMsg = errBody.message || errBody.hint || getResponse.statusText || `HTTP ${getResponse.status}`;
          throw new Error(`Failed to fetch history (${getResponse.status}): ${errMsg}`);
        }

        const history = await getResponse.json();
        
        // The latest record before the scan is the last element in the historical list
        const latestRecordBeforeScan = history.length > 0 ? history[history.length - 1] : null;

        let shouldUpload = false;
        let blocked = false;
        let remainingTime = 0;
        let isLatestRecordOvr = false;
        
        if (!latestRecordBeforeScan) {
          // No history exists for this specific combination
          shouldUpload = !skipUpload;
        } else {
          const lastPrice = parseFloat(latestRecordBeforeScan.price);
          const lastComment = latestRecordBeforeScan.comment || '';
          
          let parsedLastComment = lastComment;
          if (lastComment.startsWith('[')) {
            const closeIdx = lastComment.indexOf(']');
            if (closeIdx > 1) {
              const metaParts = lastComment.slice(1, closeIdx).split('|');
              if (metaParts.length >= 5 && metaParts[4] === 'OVR') {
                isLatestRecordOvr = true;
              }
              parsedLastComment = lastComment.slice(closeIdx + 1).trim();
            }
          }
          parsedLastComment = parsedLastComment.replace(/^Code:\S+\s*/i, '').trim();

          const currentComment = (comment || '').trim();
          const timeSinceLastScan = Date.now() - new Date(latestRecordBeforeScan.scanned_at).getTime();
          
          const hasValidCurrentPrice = currentPrice !== null && currentPrice !== undefined && !isNaN(parseFloat(currentPrice));
          const isPriceChanged = hasValidCurrentPrice && Math.abs(lastPrice - currentPrice) > 0.005;
          const isCommentChanged = hasValidCurrentPrice && (parsedLastComment || '') !== (currentComment || '');

          const activeLock = manualLocks[lockKey];
          const hasValidStorageLock = Boolean(activeLock && activeLock.lockedUntil > Date.now());
          const isManualLatestProtected =
            !force &&
            ((isLatestRecordOvr && timeSinceLastScan < 86400000) ||
              (hasValidStorageLock && activeLock.target === 'latest'));

          if (force === true) {
            shouldUpload = true;
          } else if (skipUpload === true) {
            shouldUpload = false;
            blocked = isManualLatestProtected || timeSinceLastScan < 86400000;
            remainingTime = hasValidStorageLock
              ? Math.max(0, activeLock.lockedUntil - Date.now())
              : Math.max(0, 86400000 - timeSinceLastScan);
          } else if (isManualLatestProtected) {
            // Protect manually overridden clean NM scan from being overwritten by cheaper damaged/whitening offers
            shouldUpload = false;
            blocked = true;
            remainingTime = hasValidStorageLock
              ? Math.max(0, activeLock.lockedUntil - Date.now())
              : Math.max(0, 86400000 - timeSinceLastScan);
          } else if (isPriceChanged || isCommentChanged) {
            shouldUpload = true;
          } else if (timeSinceLastScan >= 86400000) {
            shouldUpload = true;
          } else {
            blocked = true;
            remainingTime = 86400000 - timeSinceLastScan;
          }
        }

        // 2. Perform upload if triggered
        const {
          last_clicked_card_code: storedCardCode = null,
          last_clicked_card_meta: storedCardMeta = null
        } = await chrome.storage.local
          .get(['last_clicked_card_code', 'last_clicked_card_meta'])
          .catch(() => ({}));
        const isCardMetaFresh = Boolean(
          storedCardMeta &&
          storedCardMeta.openedAt &&
          (Date.now() - storedCardMeta.openedAt) < 10 * 60 * 1000
        );
        const activeClickedCode = (isCardMetaFresh && storedCardMeta?.cardCode) || storedCardCode || null;

        if (shouldUpload && currentPrice !== null && currentPrice !== undefined) {
          // Embed specific match details & searched card code as metadata prefix in comment column
          let metadataPrefix = `[${matchedLanguage || ''}|${matchedCountry || ''}|${matchedCondition || ''}]`;
          if (activeClickedCode) {
            metadataPrefix += ` Code:${activeClickedCode}`;
            await chrome.storage.local.remove('last_clicked_card_code').catch(() => {});
          }
          const dbComment = comment ? `${metadataPrefix} ${comment}` : metadataPrefix;

          const newRecordData = {
            tcg: tcg,
            card_id: cardId,
            price: currentPrice,
            condition: condition,
            language: language,
            seller_country: sellerCountry,
            comment: dbComment,
            user_id: userId
          };

          const postResponse = await fetch(`${SUPABASE_URL}/rest/v1/price_history`, {
            method: "POST",
            credentials: "omit",
            headers: {
              "apikey": SUPABASE_ANON_KEY,
              "Authorization": `Bearer ${accessToken}`,
              "Content-Type": "application/json",
              "Prefer": "return=representation"
            },
            body: JSON.stringify(newRecordData)
          });

          if (!postResponse.ok) {
            const errText = await postResponse.text();
            console.error("Failed to upload new scan to Supabase:", postResponse.status, postResponse.statusText, errText);
          } else {
            console.log(`Successfully uploaded scan: ${tcg} | ${cardId} (${condition} | ${language} | ${sellerCountry}) = ${currentPrice} € (Comment: "${comment || ''}")`);
            const insertedRows = await postResponse.json().catch(() => []);
            const createdRecord = (Array.isArray(insertedRows) && insertedRows[0]) ? insertedRows[0] : {
              ...newRecordData,
              scanned_at: new Date().toISOString()
            };
            history.push(createdRecord);
            isLatestRecordOvr = false;
          }
        }

        // 3. Query marked state from the database
        let isMarked = false;
        try {
          const bookmarkUrl = `${SUPABASE_URL}/rest/v1/marked_cards?user_id=eq.${userId}&tcg=eq.${encodeURIComponent(tcg)}&card_id=eq.${encodeURIComponent(cardId)}`;
          const bookmarkResponse = await fetch(bookmarkUrl, {
            method: "GET",
            credentials: "omit",
            headers: {
              "apikey": SUPABASE_ANON_KEY,
              "Authorization": `Bearer ${accessToken}`
            }
          });
          if (bookmarkResponse.ok) {
            const bookmarks = await bookmarkResponse.json();
            isMarked = bookmarks.length > 0;
          }
        } catch (err) {
          console.error("Failed to query marked status:", err);
        }

        // Query collection state from the database
        let isInCollection = false;
        try {
          const cleanCardId = (cardId || '').replace(/^\/+/, '');
          const slashedCardId = '/' + cleanCardId;
          const encClean = encodeURIComponent(cleanCardId);
          const encSlashed = encodeURIComponent(slashedCardId);
          const collectionUrl = `${SUPABASE_URL}/rest/v1/collection_cards?user_id=eq.${userId}&or=(card_id.eq.${encClean},card_id.eq.${encSlashed})`;
          const collectionResponse = await fetch(collectionUrl, {
            method: "GET",
            credentials: "omit",
            headers: {
              "apikey": SUPABASE_ANON_KEY,
              "Authorization": `Bearer ${accessToken}`
            }
          });
          if (collectionResponse.ok) {
            const collectionItems = await collectionResponse.json();
            isInCollection = collectionItems.length > 0;
          }
        } catch (err) {
          console.error("Failed to query collection status:", err);
        }

        const payload = decodeJWT(accessToken);
        const isRestrictedRole =
          payload?.app_metadata?.role === 'restricted' ||
          payload?.user_metadata?.role === 'restricted';
        const isAdmin = Boolean(userId && !isRestrictedRole);

        const latestAfterScan = history.length > 0 ? history[history.length - 1] : null;
        let latestHasOvrTag = false;
        if (latestAfterScan?.comment?.startsWith('[')) {
          const closeIdx = latestAfterScan.comment.indexOf(']');
          if (closeIdx > 1) {
            const parts = latestAfterScan.comment.slice(1, closeIdx).split('|');
            latestHasOvrTag = parts.length >= 5 && parts[4] === 'OVR';
          }
        }
        const activeLockAfter = manualLocks[lockKey];
        const manualOverrideActive = Boolean(
          !shouldUpload &&
            latestAfterScan &&
            ((latestHasOvrTag && (Date.now() - new Date(latestAfterScan.scanned_at).getTime()) < 86400000) ||
              (activeLockAfter && activeLockAfter.lockedUntil > Date.now() && activeLockAfter.target === 'latest'))
        );

        console.log("[TCG Tracker SW] scanCard completed. Email:", session.user.email, "isAdmin:", isAdmin, "manualOverrideActive:", manualOverrideActive);

        // Broadcast completed Cardmarket price scan so open Webapp tabs can immediately update
        const effectiveScannedPrice =
          (manualOverrideActive && latestAfterScan && latestAfterScan.price !== null && latestAfterScan.price !== undefined)
            ? parseFloat(latestAfterScan.price)
            : (currentPrice !== null && currentPrice !== undefined && !isNaN(parseFloat(currentPrice)))
              ? parseFloat(currentPrice)
              : (latestAfterScan && latestAfterScan.price !== null && latestAfterScan.price !== undefined)
                ? parseFloat(latestAfterScan.price)
                : null;

        if (effectiveScannedPrice !== null && !isNaN(effectiveScannedPrice)) {
          // history is sorted ascending (oldest first). Compare against the very first scan ever recorded.
          const firstHistoryRecord = latestRecordBeforeScan && history.length > 0 ? history[0] : null;
          const firstNumericPrice =
            firstHistoryRecord &&
            firstHistoryRecord.price !== null &&
            firstHistoryRecord.price !== undefined &&
            Number.isFinite(parseFloat(firstHistoryRecord.price))
              ? parseFloat(firstHistoryRecord.price)
              : null;

          const scanEventPayload = {
            cardId,
            tcg,
            price: effectiveScannedPrice,
            firstPrice: firstNumericPrice,
            firstScannedAt: firstHistoryRecord?.scanned_at || null,
            previousPrice: firstNumericPrice,
            previousScannedAt: firstHistoryRecord?.scanned_at || null,
            condition: matchedCondition || condition || 'NM',
            language: matchedLanguage || language || 'EN',
            sellerCountry: matchedCountry || sellerCountry || 'DE',
            comment: latestAfterScan?.comment || comment || '',
            scannedAt: latestAfterScan?.scanned_at || new Date().toISOString(),
            cardCode: activeClickedCode || null,
            bulkItemId: (isCardMetaFresh && storedCardMeta?.bulkItemId) ? storedCardMeta.bulkItemId : null,
            ts: Date.now()
          };
          await chrome.storage.local.set({ last_cm_scan_event: scanEventPayload }).catch(() => {});
          if (isCardMetaFresh) {
            await chrome.storage.local.remove('last_clicked_card_meta').catch(() => {});
          }
        }

        sendResponse({
          success: true,
          history: history,
          latestRecordBeforeScan: latestRecordBeforeScan,
          currentUserId: userId,
          blocked: blocked,
          remainingTime: remainingTime,
          isMarked: isMarked,
          isInCollection: isInCollection,
          isAdmin: isAdmin,
          manualOverrideActive: manualOverrideActive
        });
      }
      
      else if (message.action === "overrideScan" || message.action === "setFirstScan") {
        const session = await getSession();
        if (!session || !session.user?.id) {
          return sendResponse({ error: "UNAUTHENTICATED" });
        }

        const payload = decodeJWT(session.access_token);
        const isRestrictedRole =
          payload?.app_metadata?.role === 'restricted' ||
          payload?.user_metadata?.role === 'restricted';
        if (isRestrictedRole) {
          return sendResponse({ error: "UNAUTHORIZED: Restricted account" });
        }

        const {
          tcg,
          cardId,
          condition,
          language,
          sellerCountry,
          matchedCondition,
          matchedLanguage,
          matchedCountry,
          price,
          comment
        } = message;

        const target = message.target || (message.action === "setFirstScan" ? "first" : "latest");
        const orderDir = target === "first" ? "asc" : "desc";
        const numericPrice = parseFloat(price);
        if (isNaN(numericPrice) || numericPrice <= 0) {
          return sendResponse({ error: "Ungültiger Preiswert." });
        }

        const queryHeaders = {
          "apikey": SUPABASE_ANON_KEY,
          "Authorization": `Bearer ${session.access_token}`
        };

        // 1. Locate target record (exact filter match first, then graceful fallbacks)
        const baseFilterQueries = [
          `${SUPABASE_URL}/rest/v1/price_history?tcg=eq.${encodeURIComponent(tcg)}&card_id=eq.${encodeURIComponent(cardId)}&condition=eq.${encodeURIComponent(condition)}&language=eq.${encodeURIComponent(language)}&seller_country=eq.${encodeURIComponent(sellerCountry)}`,
          `${SUPABASE_URL}/rest/v1/price_history?card_id=eq.${encodeURIComponent(cardId)}&condition=eq.${encodeURIComponent(condition)}&seller_country=eq.${encodeURIComponent(sellerCountry)}`,
          `${SUPABASE_URL}/rest/v1/price_history?card_id=eq.${encodeURIComponent(cardId)}`
        ];

        let targetRecord = null;
        let matchedBaseFilter = baseFilterQueries[0];
        for (const baseFilter of baseFilterQueries) {
          const qUrl = `${baseFilter}&order=scanned_at.${orderDir}&limit=1`;
          const qRes = await fetch(qUrl, {
            method: "GET",
            cache: "no-store",
            credentials: "omit",
            headers: queryHeaders
          });
          if (qRes.ok) {
            const rows = await qRes.json();
            if (Array.isArray(rows) && rows.length > 0) {
              targetRecord = rows[0];
              matchedBaseFilter = baseFilter;
              break;
            }
          }
        }

        // Preserve any cached imageUrl or collector Code:... tag from existing record
        let existingImg = "";
        let existingCodeTag = "";
        let fallbackLang = "";
        let fallbackCountry = "";
        let fallbackCond = "";

        if (targetRecord?.comment?.startsWith("[")) {
          const closeIdx = targetRecord.comment.indexOf("]");
          if (closeIdx > 1) {
            const parts = targetRecord.comment.slice(1, closeIdx).split("|");
            fallbackLang = parts[0] || "";
            fallbackCountry = parts[1] || "";
            fallbackCond = parts[2] || "";
            existingImg = parts[3] || "";
            const afterBracket = targetRecord.comment.slice(closeIdx + 1).trim();
            const codeMatch = afterBracket.match(/^(Code:\S+)/i);
            if (codeMatch) {
              existingCodeTag = codeMatch[1];
            }
          }
        }

        const isSealedPath = Boolean(cardId && /\/Products\/(?!Singles(?:\/|$))/i.test(cardId));
        const effLang = matchedLanguage || (language && language !== "ALL" ? language : fallbackLang) || "EN";
        const effCountry = matchedCountry || (sellerCountry && sellerCountry !== "ALL" ? sellerCountry : fallbackCountry) || "DE";
        const effCond = isSealedPath ? "SEALED" : (matchedCondition || condition || fallbackCond || "NM");

        let metadataPrefix = `[${effLang}|${effCountry}|${effCond}|${existingImg}|OVR]`;
        if (existingCodeTag) {
          metadataPrefix += ` ${existingCodeTag}`;
        }
        const cleanComment = (comment || "").trim();
        const dbComment = cleanComment ? `${metadataPrefix} ${cleanComment}` : metadataPrefix;

        let savedRecord = null;

        if (targetRecord?.id) {
          const updateUrl = `${SUPABASE_URL}/rest/v1/price_history?id=eq.${encodeURIComponent(targetRecord.id)}`;
          const patchPayload = {
            price: numericPrice,
            comment: dbComment
          };
          if (target === "latest") {
            patchPayload.scanned_at = new Date().toISOString();
          }

          // Try with authenticated user token first
          let updateRes = await fetch(updateUrl, {
            method: "PATCH",
            credentials: "omit",
            headers: {
              "apikey": SUPABASE_ANON_KEY,
              "Authorization": `Bearer ${session.access_token}`,
              "Content-Type": "application/json",
              "Prefer": "return=representation"
            },
            body: JSON.stringify({
              ...patchPayload,
              user_id: session.user.id
            })
          });

          let updatedData = updateRes.ok ? await updateRes.json().catch(() => []) : [];

          // Fallback to anon key (preserving existing row owner) if RLS restricted cross-account PATCH
          if (!updateRes.ok || !Array.isArray(updatedData) || updatedData.length === 0) {
            updateRes = await fetch(updateUrl, {
              method: "PATCH",
              credentials: "omit",
              headers: {
                "apikey": SUPABASE_ANON_KEY,
                "Authorization": `Bearer ${SUPABASE_ANON_KEY}`,
                "Content-Type": "application/json",
                "Prefer": "return=representation"
              },
              body: JSON.stringify(patchPayload)
            });

            if (!updateRes.ok) {
              const errText = await updateRes.text();
              return sendResponse({ error: `Fehler beim Aktualisieren: ${errText}` });
            }
            updatedData = await updateRes.json().catch(() => []);
          }

          if (!Array.isArray(updatedData) || updatedData.length === 0) {
            return sendResponse({ error: "Keine Zeile aktualisiert. Bitte prüfe die Datenbank-Berechtigungen." });
          }

          savedRecord = updatedData[0];
        } else {
          // No historical scan existed yet -> insert manual override directly
          const insertPayload = {
            tcg: tcg,
            card_id: cardId,
            price: numericPrice,
            condition: condition || effCond,
            language: language || effLang,
            seller_country: sellerCountry || effCountry,
            comment: dbComment,
            user_id: session.user.id,
            scanned_at: new Date().toISOString()
          };

          const postRes = await fetch(`${SUPABASE_URL}/rest/v1/price_history`, {
            method: "POST",
            credentials: "omit",
            headers: {
              "apikey": SUPABASE_ANON_KEY,
              "Authorization": `Bearer ${session.access_token}`,
              "Content-Type": "application/json",
              "Prefer": "return=representation"
            },
            body: JSON.stringify(insertPayload)
          });

          if (!postRes.ok) {
            const errText = await postRes.text();
            return sendResponse({ error: `Fehler beim Anlegen des Eintrags: ${errText}` });
          }
          const inserted = await postRes.json().catch(() => []);
          savedRecord = inserted[0] || insertPayload;
        }

        // Persist 24h manual lock so auto-scanner does not immediately re-upload damaged/whitening Row #1
        const lockKey = `${tcg}|${cardId}|${condition}|${language}|${sellerCountry}`;
        const { manual_scan_locks: existingLocks = {} } = await chrome.storage.local
          .get("manual_scan_locks")
          .catch(() => ({}));

        const previousLock = existingLocks[lockKey];
        const effectiveLockTarget =
          target === "latest" || !targetRecord
            ? "latest"
            : previousLock && previousLock.lockedUntil > Date.now() && previousLock.target === "latest"
              ? "latest"
              : "first";

        existingLocks[lockKey] = {
          lockedUntil: Date.now() + 86400000,
          target: effectiveLockTarget,
          price: numericPrice,
          comment: cleanComment,
          matchedCondition: effCond,
          matchedLanguage: effLang,
          matchedCountry: effCountry,
          updatedAt: new Date().toISOString()
        };
        await chrome.storage.local.set({ manual_scan_locks: existingLocks }).catch(() => {});

        // Broadcast manual override scan event with first-scan baseline so open Webapp tabs reflect the updated CM price
        const { last_clicked_card_meta: ovrCardMeta = null } = await chrome.storage.local
          .get('last_clicked_card_meta')
          .catch(() => ({}));
        const isOvrMetaFresh = Boolean(
          ovrCardMeta && ovrCardMeta.openedAt && (Date.now() - ovrCardMeta.openedAt) < 10 * 60 * 1000
        );

        let oppositeRecord = null;
        const oppositeDir = target === "first" ? "desc" : "asc";
        try {
          const oppRes = await fetch(`${matchedBaseFilter}&order=scanned_at.${oppositeDir}&limit=1`, {
            method: "GET",
            cache: "no-store",
            credentials: "omit",
            headers: queryHeaders
          });
          if (oppRes.ok) {
            const oppRows = await oppRes.json();
            if (Array.isArray(oppRows) && oppRows.length > 0) {
              oppositeRecord = oppRows[0];
            }
          }
        } catch (e) {}

        const isDistinctOpposite = Boolean(
          oppositeRecord &&
          (savedRecord?.id === undefined || oppositeRecord.id !== savedRecord.id) &&
          Number.isFinite(parseFloat(oppositeRecord.price))
        );

        let broadcastPrice = numericPrice;
        let broadcastScannedAt = savedRecord?.scanned_at || new Date().toISOString();
        let baselinePrice = null;
        let baselineScannedAt = null;

        if (target === "latest") {
          if (isDistinctOpposite) {
            baselinePrice = parseFloat(oppositeRecord.price);
            baselineScannedAt = oppositeRecord.scanned_at || null;
          }
        } else if (isDistinctOpposite) {
          // Editing the first scan keeps the newest scan as current price and uses the new first scan as baseline
          broadcastPrice = parseFloat(oppositeRecord.price);
          broadcastScannedAt = oppositeRecord.scanned_at || broadcastScannedAt;
          baselinePrice = numericPrice;
          baselineScannedAt = savedRecord?.scanned_at || null;
        }

        await chrome.storage.local.set({
          last_cm_scan_event: {
            cardId,
            tcg,
            price: broadcastPrice,
            firstPrice: baselinePrice,
            firstScannedAt: baselineScannedAt,
            previousPrice: baselinePrice,
            previousScannedAt: baselineScannedAt,
            condition: effCond,
            language: effLang,
            sellerCountry: effCountry,
            comment: dbComment,
            scannedAt: broadcastScannedAt,
            cardCode: (isOvrMetaFresh && ovrCardMeta?.cardCode) ? ovrCardMeta.cardCode : null,
            bulkItemId: (isOvrMetaFresh && ovrCardMeta?.bulkItemId) ? ovrCardMeta.bulkItemId : null,
            ts: Date.now()
          }
        }).catch(() => {});
        if (isOvrMetaFresh) {
          await chrome.storage.local.remove('last_clicked_card_meta').catch(() => {});
        }

        sendResponse({
          success: true,
          target: target,
          record: savedRecord
        });
      }

      else if (message.action === "toggleBookmark") {
        const session = await getSession();
        if (!session) {
          return sendResponse({ error: "UNAUTHENTICATED" });
        }

        const { tcg, cardId, condition, language, sellerCountry, imageUrl, shouldMark } = message;
        const accessToken = session.access_token;
        const userId = session.user.id;

        if (shouldMark) {
          const bookmarkData = {
            user_id: userId,
            tcg: tcg,
            card_id: cardId,
            image_url: imageUrl || null,
            condition: condition || null,
            language: language || null,
            seller_country: sellerCountry || null,
            created_at: new Date().toISOString()
          };

          const postRes = await fetch(`${SUPABASE_URL}/rest/v1/marked_cards`, {
            method: "POST",
            credentials: "omit",
            headers: {
              "apikey": SUPABASE_ANON_KEY,
              "Authorization": `Bearer ${accessToken}`,
              "Content-Type": "application/json",
              "Prefer": "return=representation"
            },
            body: JSON.stringify(bookmarkData)
          });

          if (!postRes.ok) {
            const errTxt = await postRes.text();
            try {
              const errObj = JSON.parse(errTxt);
              if (errObj && errObj.code === "23505") {
                // Already bookmarked - ignore error
                return sendResponse({ success: true });
              }
            } catch (e) {}
            throw new Error(`Failed to bookmark card: ${postRes.statusText} - ${errTxt}`);
          }
        } else {
          const deleteUrl = `${SUPABASE_URL}/rest/v1/marked_cards?user_id=eq.${userId}&tcg=eq.${encodeURIComponent(tcg)}&card_id=eq.${encodeURIComponent(cardId)}`;
          const deleteRes = await fetch(deleteUrl, {
            method: "DELETE",
            credentials: "omit",
            headers: {
              "apikey": SUPABASE_ANON_KEY,
              "Authorization": `Bearer ${accessToken}`
            }
          });

          if (!deleteRes.ok) {
            const errTxt = await deleteRes.text();
            throw new Error(`Failed to remove bookmark: ${deleteRes.statusText} - ${errTxt}`);
          }
        }

        sendResponse({ success: true });
      }

      else if (message.action === "toggleCollection") {
        const session = await getSession();
        if (!session) {
          return sendResponse({ error: "UNAUTHENTICATED" });
        }

        const { tcg, cardId, condition, language, sellerCountry, imageUrl, shouldCollect } = message;
        const accessToken = session.access_token;
        const userId = session.user.id;
        const cleanCardId = (cardId || '').replace(/^\/+/, '');
        const slashedCardId = '/' + cleanCardId;
        const encClean = encodeURIComponent(cleanCardId);
        const encSlashed = encodeURIComponent(slashedCardId);

        if (shouldCollect) {
          const cond = condition && condition !== 'ALL' ? condition : '';
          const lang = language && language !== 'ALL' ? language : '';
          const loc = sellerCountry && sellerCountry !== 'ALL' ? sellerCountry : '';
          const metaComment = (cond || lang || loc) ? `[${lang}|${loc}|${cond}]` : null;

          const collectData = {
            user_id: userId,
            tcg: tcg,
            card_id: cardId,
            image_url: imageUrl || null,
            comment: metaComment,
            created_at: new Date().toISOString()
          };

          const postRes = await fetch(`${SUPABASE_URL}/rest/v1/collection_cards`, {
            method: "POST",
            credentials: "omit",
            headers: {
              "apikey": SUPABASE_ANON_KEY,
              "Authorization": `Bearer ${accessToken}`,
              "Content-Type": "application/json",
              "Prefer": "return=representation"
            },
            body: JSON.stringify(collectData)
          });

          if (!postRes.ok) {
            const errTxt = await postRes.text();
            try {
              const errObj = JSON.parse(errTxt);
              if (errObj && errObj.code === "23505") {
                // Already in collection - ignore error
                return sendResponse({ success: true });
              }
            } catch (e) {}
            throw new Error(`Failed to add card to collection: ${postRes.statusText} - ${errTxt}`);
          }
        } else {
          const deleteUrl = `${SUPABASE_URL}/rest/v1/collection_cards?user_id=eq.${userId}&or=(card_id.eq.${encClean},card_id.eq.${encSlashed})`;
          const deleteRes = await fetch(deleteUrl, {
            method: "DELETE",
            credentials: "omit",
            headers: {
              "apikey": SUPABASE_ANON_KEY,
              "Authorization": `Bearer ${accessToken}`
            }
          });

          if (!deleteRes.ok) {
            const errTxt = await deleteRes.text();
            throw new Error(`Failed to remove card from collection: ${deleteRes.statusText} - ${errTxt}`);
          }
        }

        sendResponse({ success: true });
      }

      else if (message.action === "prepareCmOpen") {
        const { cardCode, cardmarketUrl, condition, location, language, bulkItemId } = message;
        const now = Date.now();
        try {
          if (cardCode) {
            await chrome.storage.local.set({ last_clicked_card_code: String(cardCode).trim() });
          }
          await chrome.storage.local.set({
            last_clicked_card_meta: {
              cardCode: cardCode ? String(cardCode).trim() : null,
              cardmarketUrl: cardmarketUrl || null,
              bulkItemId: bulkItemId || null,
              openedAt: now
            }
          });

          if (cardmarketUrl) {
            const session = await getSession();
            const userId = session?.user?.id;
            if (userId) {
              const cardPrefsKey = 'card_preferences_' + userId;
              const { [cardPrefsKey]: existingPrefs = {} } = await chrome.storage.local.get(cardPrefsKey);
              existingPrefs[cardmarketUrl] = {
                condition: condition || 'NM',
                location: location || 'DE',
                language: language || 'EN'
              };
              await chrome.storage.local.set({ [cardPrefsKey]: existingPrefs });
            }
          }
          sendResponse({ success: true });
        } catch (err) {
          console.error("Failed to prepare CM open:", err);
          sendResponse({ success: false, error: err.message });
        }
      }

      else if (message.action === "openTabs") {
        const { urls } = message;
        if (urls && Array.isArray(urls)) {
          try {
            const session = await getSession();
            let cardPrefs = {};
            let globalPrefs = {};
            if (session && session.user) {
              const userId = session.user.id;
              const cardPrefsKey = 'card_preferences_' + userId;
              const globalPrefsKey = 'preferences_' + userId;
              const storage = await chrome.storage.local.get([cardPrefsKey, globalPrefsKey]);
              cardPrefs = storage[cardPrefsKey] || {};
              globalPrefs = storage[globalPrefsKey] || {};
            }

            const CONDITION_URL_MAP = {
              "MT": "1",
              "NM": "2",
              "EX": "3",
              "GD": "4",
              "LP": "5",
              "PL": "6",
              "PO": "7"
            };

            const LANGUAGE_URL_MAP = {
              "EN": "1",
              "FR": "2",
              "DE": "3",
              "ES": "4",
              "IT": "5",
              "JP": "7",
              "ZH": "8",
              "KO": "10"
            };

            for (const urlStr of urls) {
              let resolvedUrl = urlStr;
              try {
                const urlObj = new URL(urlStr);
                const cardId = urlObj.pathname;
                const isSealedUrl = /\/Products\/(?!Singles(?:\/|$))/i.test(cardId);
                
                const filters = cardPrefs[cardId] || globalPrefs || {};
                const params = new URLSearchParams(urlObj.search);
                
                if (!isSealedUrl) {
                  const condition = filters.condition || 'NM';
                  if (CONDITION_URL_MAP[condition]) {
                    params.set('minCondition', CONDITION_URL_MAP[condition]);
                  }
                } else {
                  params.delete('minCondition');
                }
                
                const language = filters.language || 'ALL';
                if (language !== 'ALL' && LANGUAGE_URL_MAP[language]) {
                  params.set('language', LANGUAGE_URL_MAP[language]);
                }
                
                const location = filters.location || 'DE';
                if (location === 'DE') {
                  params.set('sellerCountry', '7');
                } else {
                  params.delete('sellerCountry');
                }
                
                urlObj.search = params.toString();
                resolvedUrl = urlObj.toString();
              } catch (e) {
                console.error("Failed to parse/resolve URL:", urlStr, e);
              }

              await chrome.tabs.create({ url: resolvedUrl, active: false });
              await new Promise(r => setTimeout(r, 50));
            }
          } catch (err) {
            console.error("Error in openTabs loop:", err);
          }
        }
        sendResponse({ success: true });
      }

      else if (message.action === "saveClippedImage") {
        const { cardId, tcg, imageUrl } = message;
        try {
          const rawBlob = await fetchImageBlob(imageUrl);
          if (!rawBlob) {
            throw new Error("Failed to fetch image blob");
          }

          const webpBlob = await convertImageBlobToWebP(rawBlob, 800, 0.8);
          
          const sanitizedId = cardId.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
          const sanitizedTcg = tcg ? tcg.toLowerCase() : 'tcg';
          const fileName = `${sanitizedTcg}_${sanitizedId}.webp`;
          const bucketName = 'card-images';
          let finalImageUrl = `${SUPABASE_URL}/storage/v1/object/public/${bucketName}/${fileName}`;

          // Sync with Supabase: save to card_images and update marked_cards
          try {
            const session = await getSession();
            const accessToken = session?.access_token || SUPABASE_ANON_KEY;

            let isUploadedToStorage = false;
            if (webpBlob) {
              try {
                const storageRes = await fetch(`${SUPABASE_URL}/storage/v1/object/${bucketName}/${fileName}`, {
                  method: "POST",
                  credentials: "omit",
                  headers: {
                    "apikey": SUPABASE_ANON_KEY,
                    "Authorization": `Bearer ${accessToken}`,
                    "Content-Type": "image/webp",
                    "cache-control": "31536000",
                    "x-upsert": "true"
                  },
                  body: webpBlob
                });

                if (storageRes.ok) {
                  isUploadedToStorage = true;
                  finalImageUrl = `${SUPABASE_URL}/storage/v1/object/public/${bucketName}/${fileName}`;
                } else {
                  const errText = await storageRes.text();
                  console.warn("Storage upload returned status:", storageRes.status, errText);
                }
              } catch (stgErr) {
                console.error("Storage upload exception:", stgErr);
              }
            }

            // Fail-safe: If storage upload was not successful, use webpBlob data URL or original imageUrl
            if (!isUploadedToStorage) {
              if (webpBlob) {
                try {
                  const base64Data = await new Promise((resolve) => {
                    const reader = new FileReader();
                    reader.onloadend = () => resolve(reader.result);
                    reader.readAsDataURL(webpBlob);
                  });
                  if (base64Data) finalImageUrl = base64Data;
                } catch (rErr) {
                  finalImageUrl = imageUrl;
                }
              } else {
                finalImageUrl = imageUrl;
              }
            }

            const cleanCardId = cardId.replace(/^\/+/, '');
            const slashedCardId = '/' + cleanCardId;

            // 1. Upsert into global card_images table for both clean and slashed card_id formats
            const imgDataArray = [
              {
                card_id: cleanCardId,
                tcg: tcg,
                image_url: finalImageUrl,
                updated_at: new Date().toISOString()
              },
              {
                card_id: slashedCardId,
                tcg: tcg,
                image_url: finalImageUrl,
                updated_at: new Date().toISOString()
              }
            ];

            const imgRes = await fetch(`${SUPABASE_URL}/rest/v1/card_images`, {
              method: "POST",
              credentials: "omit",
              headers: {
                "apikey": SUPABASE_ANON_KEY,
                "Authorization": `Bearer ${accessToken}`,
                "Content-Type": "application/json",
                "Prefer": "resolution=merge-duplicates"
              },
              body: JSON.stringify(imgDataArray)
            });

            if (!imgRes.ok) {
              console.error("Failed to upload clipped image to card_images:", imgRes.status, await imgRes.text());
            }

            // 2. Update private marked_cards and collection_cards if bookmarked for logged-in user
            const userId = session?.user?.id;
            if (userId) {
              const encClean = encodeURIComponent(cleanCardId);
              const encSlashed = encodeURIComponent(slashedCardId);

              try {
                await fetch(`${SUPABASE_URL}/rest/v1/marked_cards?user_id=eq.${userId}&or=(card_id.eq.${encClean},card_id.eq.${encSlashed})`, {
                  method: "PATCH",
                  credentials: "omit",
                  headers: {
                    "apikey": SUPABASE_ANON_KEY,
                    "Authorization": `Bearer ${accessToken}`,
                    "Content-Type": "application/json"
                  },
                  body: JSON.stringify({ image_url: finalImageUrl })
                });
              } catch (e) {}

              try {
                await fetch(`${SUPABASE_URL}/rest/v1/collection_cards?user_id=eq.${userId}&or=(card_id.eq.${encClean},card_id.eq.${encSlashed})`, {
                  method: "PATCH",
                  credentials: "omit",
                  headers: {
                    "apikey": SUPABASE_ANON_KEY,
                    "Authorization": `Bearer ${accessToken}`,
                    "Content-Type": "application/json"
                  },
                  body: JSON.stringify({ image_url: finalImageUrl })
                });
              } catch (e) {}
            }

          } catch (syncErr) {
            console.error("Failed syncing clipped image to Supabase:", syncErr);
          }

          sendResponse({ success: true, imageUrl: finalImageUrl });
        } catch (err) {
          console.error("Failed to save clipped image:", err);
          sendResponse({ error: err.message });
        }
      }

      else if (message.action === "getClippedImages") {
        const { cardId } = message;
        try {
          const { clippedImages = [] } = await chrome.storage.local.get('clippedImages');
          const filtered = cardId 
            ? clippedImages.filter(img => img.cardId === cardId)
            : clippedImages;
          sendResponse({ success: true, images: filtered });
        } catch (err) {
          console.error("Failed to get clipped images:", err);
          sendResponse({ error: err.message });
        }
      }

      else if (message.action === "deleteClippedImage") {
        const { cardId, image, timestamp } = message;
        try {
          const { clippedImages = [] } = await chrome.storage.local.get('clippedImages');
          const updated = clippedImages.filter(img => {
            if (timestamp && img.timestamp === timestamp) return false;
            if (img.cardId === cardId && img.image === image) return false;
            return true;
          });
          await chrome.storage.local.set({ clippedImages: updated });
          
          // Return updated list of remaining images for this cardId
          const filtered = cardId 
            ? updated.filter(img => img.cardId === cardId)
            : updated;
          sendResponse({ success: true, images: filtered });
        } catch (err) {
          console.error("Failed to delete clipped image:", err);
          sendResponse({ error: err.message });
        }
      }
    } catch (err) {
      console.error("Error handling message:", err);
      sendResponse({ error: err.message });
    }
  })();
  return true; // Keep message channel open for asynchronous responses
});
