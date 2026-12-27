// Browser bundle entry. esm.sh served a broken transform of
// smart-account-kit on iPhone Safari (SmartAccountKit undefined,
// r.clone errors), so the kit ships with the page instead.
// Rebuild: npm run build:passkey
export { SmartAccountKit, IndexedDBStorage } from 'smart-account-kit';
