/**
 * Public Frontend Configuration (v2).
 * Append ?localApi=1 to the URL during local development to talk to http://127.0.0.1:8787.
 */
(function (global) {
  'use strict';
  const params = new URLSearchParams(global.location ? global.location.search : '');
  const useLocal = params.get('localApi') === '1';
  global.APP_CONFIG = {
    API_BASE_URL: useLocal
      ? 'http://127.0.0.1:8787'
      : 'https://easter-scavenger-hunt-api.friendlyfeud.workers.dev',
    ASSET_BASE_URL: '',
    EDITION: global.HUNT_EDITION === 'easter' ? 'easter' : 'standard'
  };
})(window);

