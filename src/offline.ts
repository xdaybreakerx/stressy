export async function prepareOffline(): Promise<string> {
  if (!import.meta.env.PROD) return 'Offline caching is available in the production preview/build.';
  if (!('serviceWorker' in navigator) || !isSecureContext)
    throw new Error('Offline caching requires HTTPS or localhost and service workers.');
  const registration = await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
  let readyTimeout: ReturnType<typeof setTimeout> | undefined;
  const ready = await Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, reject) => {
      readyTimeout = setTimeout(() => reject(new Error('Offline cache installation timed out.')), 20000);
    }),
  ]).finally(() => clearTimeout(readyTimeout));
  const worker = ready.active || registration.active;
  if (!worker) throw new Error('Offline worker is not active.');
  const result = await new Promise<{ ready: boolean; buildId: string }>((resolve, reject) => {
    const channel = new MessageChannel();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (closePort2 = false) => {
      clearTimeout(timeout);
      channel.port1.onmessage = null;
      channel.port1.close();
      if (closePort2) channel.port2.close();
    };
    timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Offline cache verification timed out.'));
    }, 5000);
    channel.port1.onmessage = event => {
      cleanup();
      resolve(event.data);
    };
    try {
      worker.postMessage({ type: 'verify' }, [channel.port2]);
    } catch (error) {
      cleanup(true);
      reject(error);
    }
  });
  if (!result?.ready || result.buildId !== __BUILD_ID__)
    throw new Error('This build is not fully cached. Close other tabs and reload before offline use.');
  return 'Offline assets verified for this build. Browser storage can still be cleared or evicted.';
}

// Clearing cached responses alone leaves an unchanged active worker registered.
// Its install handler will not run again on reload, so retire this app's exact
// registration as part of the explicit Delete all action.
export async function clearOffline(): Promise<void> {
  if ('serviceWorker' in navigator) {
    const scope = new URL(import.meta.env.BASE_URL, location.href).href;
    const registration = await navigator.serviceWorker.getRegistration(scope);
    if (registration?.scope === scope) await registration.unregister();
  }
  if (typeof caches !== 'undefined') {
    for (const key of await caches.keys()) if (key.startsWith('stressy-')) await caches.delete(key);
  }
}
