// Notifications : le SDK Firebase reçoit les messages et affiche la notification
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js', 'https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');
firebase.initializeApp({
  apiKey: 'AIzaSyDhLMbiFQ9OT58rVOhniWSu_robn2Gn2C0', projectId: 'guvae-caisse',
  messagingSenderId: '433780496850', appId: '1:433780496850:web:48445f210f0edfe4ed100b'
});
firebase.messaging();
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(l => {
    const w = l.find(c => c.url.startsWith(self.registration.scope));
    return w ? w.focus() : clients.openWindow(self.registration.scope);
  }));
});

const CACHE = 'guvae-v53';
const FILES = ['./', './index.html', './config.js', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png', './favicon.png', './logo-gl.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
// Réseau d'abord, cache si hors ligne — seulement pour les fichiers de l'app.
// Les requêtes vers Firebase (serveur) ne passent jamais par ce cache.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  const sameOrigin = url.origin === self.location.origin;
  const sdk = url.hostname === 'www.gstatic.com' && url.pathname.startsWith('/firebasejs/');
  if (e.request.method !== 'GET' || !(sameOrigin || sdk)) return;
  // vérification de version (sw.js?v=…) et page de test : jamais en cache
  if (sameOrigin && (url.pathname.endsWith('/sw.js') || url.pathname.includes('/_'))) return;
  e.respondWith(
    fetch(e.request).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: sameOrigin }))
  );
});
