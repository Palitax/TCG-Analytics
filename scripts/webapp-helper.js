// TCG Card Tracker - Webapp helper content script
// Injected into localhost and production webapp pages to bridge communications.

// Mark the page root so the Webapp knows the extension is installed and active
document.documentElement.setAttribute('data-tcg-tracker-extension-active', 'true');

// Helper to safely send messages to background service worker without throwing context invalidation errors
function safeSendMessage(message, callback) {
  try {
    if (typeof chrome === 'undefined' || !chrome?.runtime?.id) {
      return;
    }
    const runtime = chrome.runtime;
    runtime.sendMessage(message, (res) => {
      try {
        const lastErr = runtime?.lastError;
        if (lastErr) return;
        if (callback && res) callback(res);
      } catch (cbErr) {
        // Ignored safely if extension context invalidated
      }
    });
  } catch (e) {
    // Ignored safely if extension context invalidated
  }
}

// Listen for the custom DOM event from the Webapp
document.addEventListener('TCG_TRACKER_SYNC_ALL', (event) => {
  if (event.detail && event.detail.urls) {
    safeSendMessage({ action: "openTabs", urls: event.detail.urls });
  }
});

// Listen for requests for clipped images from the Webapp
document.addEventListener('TCG_TRACKER_GET_CLIPPED_IMAGES', (event) => {
  const { cardId } = event.detail || {};
  safeSendMessage({ action: "getClippedImages", cardId }, (res) => {
    if (res && res.success) {
      document.dispatchEvent(new CustomEvent('TCG_TRACKER_CLIPPED_IMAGES_REPLY', {
        detail: { images: res.images || [] }
      }));
    }
  });
});

// Listen for delete requests for clipped images from the Webapp
document.addEventListener('TCG_TRACKER_DELETE_CLIPPED_IMAGE', (event) => {
  const { cardId, image, timestamp } = event.detail || {};
  safeSendMessage({ action: "deleteClippedImage", cardId, image, timestamp }, (res) => {
    if (res && res.success) {
      document.dispatchEvent(new CustomEvent('TCG_TRACKER_CLIPPED_IMAGES_REPLY', {
        detail: { images: res.images || [] }
      }));
    }
  });
});

// Listen for session sync events from the Webapp
document.addEventListener('TCG_TRACKER_SYNC_SESSION', (event) => {
  if (event.detail && event.detail.session) {
    safeSendMessage({ action: "setSession", session: event.detail.session });
  }
});

// Listen for external Cardmarket open preparation from the Webapp (Bulk Scan / Stream Overlay)
document.addEventListener('TCG_TRACKER_PREPARE_CM_OPEN', (event) => {
  const detail = event.detail || {};
  safeSendMessage({
    action: "prepareCmOpen",
    cardCode: detail.cardCode || null,
    cardmarketUrl: detail.cardmarketUrl || null,
    condition: detail.condition || 'NM',
    location: detail.location || 'DE',
    language: detail.language || 'EN',
    bulkItemId: detail.bulkItemId || null
  });
});

// Allow Webapp to pull the latest Cardmarket scan event on tab focus (fallback if tab was throttled)
document.addEventListener('TCG_TRACKER_GET_LAST_CM_SCAN', () => {
  try {
    if (typeof chrome === 'undefined' || !chrome?.storage?.local) return;
    chrome.storage.local.get('last_cm_scan_event', (res) => {
      try {
        if (chrome.runtime?.lastError) return;
        if (res && res.last_cm_scan_event) {
          document.dispatchEvent(new CustomEvent('TCG_TRACKER_CM_SCAN_COMPLETED', {
            detail: res.last_cm_scan_event
          }));
        }
      } catch (e) {}
    });
  } catch (e) {}
});

// Push completed Cardmarket scans from extension storage directly to the open Webapp page
try {
  if (typeof chrome !== 'undefined' && chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local' && changes.last_cm_scan_event && changes.last_cm_scan_event.newValue) {
        try {
          document.dispatchEvent(new CustomEvent('TCG_TRACKER_CM_SCAN_COMPLETED', {
            detail: changes.last_cm_scan_event.newValue
          }));
        } catch (e) {}
      }
    });
  }
} catch (e) {}
