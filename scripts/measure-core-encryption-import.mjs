// Run only after building core, with a fixture HOME and a clean environment.
import { registerHooks } from 'node:module';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { isMainModule } from "./lib/script-entry.mjs";

if (isMainModule(import.meta.url)) {
  const deny = () => { throw new Error('Offline graph probe forbids network'); };
  globalThis.fetch = deny;
  http.request = http.get = https.request = https.get = net.connect = net.createConnection = tls.connect = deny;
  const root = new URL('../packages/core/dist/', import.meta.url).href;
  const loaded = new Set();
  registerHooks({ load(url, context, next) {
    if (url.startsWith(root)) loaded.add(url.slice(root.length));
    return next(url, context);
  }});
  const encryption = await import(root + 'encryption.js');
  if (typeof encryption.encryptPayload !== 'function') throw new Error('Missing encryption export');
  const moduleCount = loaded.size;
  const modules = [...loaded].sort();
  // Capture the encryption load first: these identity-check imports are not charged to it.
  const leaf = await import(root + 'context/scope.js');
  const barrel = await import(root + 'context.js');
  if (leaf.isResourceInScope !== barrel.isResourceInScope) throw new Error('Scope export identity changed');
  console.log(JSON.stringify({ moduleCount, modules, scopeExportIdentity: true,
    encryptionExports: Object.keys(encryption).sort() }, null, 2));
}
