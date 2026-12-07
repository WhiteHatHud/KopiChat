// Displays KopiChat alerts sent via Firebase Cloud Messaging. Every next-of-kin alert opens the dashboard.
self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const n = payload.notification || {};
  const link = (payload.fcmOptions && payload.fcmOptions.link) || '/family';
  event.waitUntil(
    self.registration.showNotification(n.title || 'KopiChat', {
      body: n.body || 'Please open KopiChat.',
      icon: '/branding/icon-192.png',
      data: { link },
      requireInteraction: true,
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const link = (event.notification.data && event.notification.data.link) || '/family';
  event.waitUntil(self.clients.openWindow(link));
});
