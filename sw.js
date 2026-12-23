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

const CACHE = 'guvae-v111';
const FIXE = 'guvae-fixe';   // SDK Firebase + polices : gardés d'une version de l'app à l'autre
const FILES = ['./', './index.html', './config.js', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png', './favicon.png', './logo-gl.png', './logo-guvae.webp'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== FIXE).map(k => caches.delete(k)))));
  self.clients.claim();
});
// Réseau d'abord, cache si hors ligne — seulement pour les fichiers de l'app.
// Les requêtes vers Firebase (serveur) ne passent jamais par ce cache.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  const sameOrigin = url.origin === self.location.origin;
  // fichiers qui ne changent jamais à la même adresse (SDK Firebase versionné, polices Google) : cache d'abord
  const fixe = (url.hostname === 'www.gstatic.com' && url.pathname.startsWith('/firebasejs/'))
    || url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';
  if (e.request.method !== 'GET' || !(sameOrigin || fixe)) return;
  // vérification de version (sw.js?v=…) et page de test : jamais en cache
  if (sameOrigin && (url.pathname.endsWith('/sw.js') || url.pathname.includes('/_'))) return;
  // fichiers de l'app : une seule copie par fichier, sans le « ?… » de l'adresse
  const cle = sameOrigin ? url.origin + url.pathname : e.request;
  const reseau = () => fetch(e.request).then(r => {
    if (r.ok || r.type === 'opaque') { const copy = r.clone(); caches.open(fixe ? FIXE : CACHE).then(c => c.put(cle, copy)); }
    return r;
  });
  if (fixe) {
    e.respondWith(caches.match(e.request).then(c => c || reseau()));
    return;
  }
  // l'app demande explicitement la nouvelle version (mise à jour) : réseau
  if (e.request.cache === 'reload' || e.request.cache === 'no-cache') {
    e.respondWith(reseau().catch(() => caches.match(cle)));
    return;
  }
  // fichiers de l'app : on affiche tout de suite la copie en cache, et on la rafraîchit en arrière-plan
  e.respondWith(caches.match(cle).then(c => {
    const maj = reseau().catch(() => c);
    if (c) { e.waitUntil(maj.then(() => {}, () => {})); return c; }
    return maj;
  }));
});
