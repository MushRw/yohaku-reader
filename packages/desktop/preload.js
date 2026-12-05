'use strict';

/**
 * Exposes just enough of the Capacitor plugin surface for the shared web code
 * to keep working untouched.
 *
 * `lib/offline.ts` looks up `window.Capacitor.Plugins.CapacitorHttp.get` and
 * expects `{ status, data }` where `data` is a base64 string. Android gets that
 * from the real Capacitor core plugin; here it is forwarded to the main process
 * so the request is made by Chromium's network stack, where CORS does not apply.
 */

const { contextBridge, ipcRenderer } = require('electron');

function toResponse(result) {
  if (!result || typeof result !== 'object') {
    return { status: 0, headers: {}, data: '', error: 'no response' };
  }
  return {
    status: Number(result.status) || 0,
    headers: result.headers || {},
    data: typeof result.data === 'string' ? result.data : '',
    ...(result.error ? { error: result.error } : {}),
  };
}

function request(options) {
  const opts = options || {};
  return ipcRenderer
    .invoke('yohaku:http', {
      url: opts.url,
      method: opts.method || 'GET',
      headers: opts.headers,
      body: opts.data,
      timeout: opts.readTimeout || opts.connectTimeout || 30_000,
    })
    .then(toResponse)
    .catch((error) => ({ status: 0, headers: {}, data: '', error: String((error && error.message) || error) }));
}

contextBridge.exposeInMainWorld('Capacitor', {
  isNativePlatform: () => true,
  getPlatform: () => 'windows',
  isPluginAvailable: () => true,
  Plugins: {
    CapacitorHttp: {
      get: (options) => request({ ...(options || {}), method: 'GET' }),
      post: (options) => request({ ...(options || {}), method: 'POST' }),
      put: (options) => request({ ...(options || {}), method: 'PUT' }),
      patch: (options) => request({ ...(options || {}), method: 'PATCH' }),
      delete: (options) => request({ ...(options || {}), method: 'DELETE' }),
      request,
    },
  },
});
