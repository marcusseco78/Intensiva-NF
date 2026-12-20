const C='intensiva-fiscal-v129-history-repair';
self.addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll([
  './','./index.html','./manifest.webmanifest','./config.js',
  './icons/icon-32.png','./icons/icon-180.png','./icons/icon-192.png','./icons/icon-512.png'
])).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(
  caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim())
));
self.addEventListener('fetch',e=>{
  if(e.request.mode==='navigate'){
    e.respondWith(fetch(e.request).then(r=>{
      const copy=r.clone();caches.open(C).then(c=>c.put('./index.html',copy));return r;
    }).catch(()=>caches.match('./index.html')));
    return;
  }
  e.respondWith(caches.match(e.request).then(r=>r||fetch(e.request)));
});
self.addEventListener('push',e=>{let data={};try{data=e.data?.json()||{}}catch{}e.waitUntil(self.registration.showNotification(data.title||'Novo pedido de NFS-e',{body:data.body||'Há um novo pedido aguardando preparação.',icon:'./icons/icon-192.png',badge:'./icons/icon-192.png',tag:'intensiva-novos-pedidos',data:{url:data.url||'/'}}))});
self.addEventListener('notificationclick',e=>{e.notification.close();const target=new URL(e.notification.data?.url||'/',self.location.origin).href;e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(async list=>{for(const client of list)if('focus'in client){if('navigate'in client)await client.navigate(target);return client.focus()}return clients.openWindow(target)}))});
