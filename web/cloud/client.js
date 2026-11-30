import { createResearchOutbox } from '../research/outbox.js';
import { unpackBatch } from '../research/batch.js';
import { createClient } from '@supabase/supabase-js';
import { createCloudLocal } from './local.js';
import { changesBetween, sameDocument, contentHash, projectRecords, reportContext } from './documents.js';
import { CONSENT_VERSION, researchPayload } from './privacy.js';
import { revisionConflict, failedSaveState } from './save-policy.js';

const fail = result => { if (result.error) throw result.error; return result.data; };
export async function createAccount({ changed = () => {}, status = () => {}, config: suppliedConfig, client: suppliedClient, local: suppliedLocal,
  now = () => Date.now(), random = Math.random } = {}) {
  const config = suppliedConfig ?? await fetch('/api/config').then(r => r.ok ? r.json() : {}).catch(() => ({}));
  const local = suppliedLocal ?? createCloudLocal();
  // IndexedDB limits the key scan before transferring anything to this thread.
  // The filter preserves compatibility with older/test storage adapters.
  const keysWithPrefix = async prefix => (await local.keys(prefix)).filter(key => key.startsWith(prefix));
  const updateLocal = local.update ? (key, transform) => local.update(key, transform) : async (key, transform) => {
    const value = transform(await local.get(key)); if (value !== undefined) await local.put(key, value); return value;
  };
  const hasPendingProject = async (owner, id, head) => {
    if (head?.pendingJobKey) {
      // A conflict recovery can move the same durable job key to a new project
      // after another tab has read the old head. Verify its current identity.
      const pointed = await local.get(head.pendingJobKey);
      if (pointed?.id === id) return true;
    }
    // An older tab may have queued work after this head was written. A stale
    // or already drained pointer is not proof that all project jobs are gone.
    for (const key of await keysWithPrefix(`job:${owner}:`)) if (key !== head?.pendingJobKey && (await local.get(key))?.id === id) return true;
    return false;
  };
  const pendingProjectHead = async (owner, id, head) => {
    const pointed = head?.pendingJobKey && await local.get(head.pendingJobKey);
    if (pointed?.id === id) return head;
    // A different tab can finish the newest job before an older local edit.
    // The shared head is not necessarily the remaining unsaved document.
    for (const key of (await keysWithPrefix(`job:${owner}:`)).sort().reverse()) {
      if (key === head?.pendingJobKey) continue;
      const job = await local.get(key);
      if (job?.id === id) return { id, title: job.title, revision: job.expected ?? head?.revision ?? 0,
        localSnapshot: job.snapshot, thumbnail: job.thumbnail, pendingJobKey: key };
    }
    return null;
  };
  if (!config.supabaseUrl || !config.supabaseKey) return { configured: false, local };
  const client = suppliedClient ?? createClient(config.supabaseUrl, config.supabaseKey, { auth: { flowType: 'pkce', detectSessionInUrl: true,
    persistSession: true, autoRefreshToken: true } });
  let user = null, profile = null, sequence = 0, session = crypto.randomUUID(), current = null;
  let draining = null, drainAgain = false, recording = Promise.resolve(), packing = Promise.resolve(), switching = true, lastJobTime = 0;
  let consentRetry = null;
  let destroyed = false, syncEpoch = 0, saveController = null;
  const saveBases = new Map();
  const recoveredTargets = new Map();
  const syncKey = (owner, id) => `sync:${owner}:${id}`;
  const validSync = (owner, epoch) => !destroyed && !switching && user?.id === owner && syncEpoch === epoch;
  function stopSync() { syncEpoch++; saveController?.abort(); }
  let loaded = false, initialized = false, authQueue = Promise.resolve(), recovery = false;
  const queuedSnapshots = new Map();
  const removingProjects = new Map();
  const removalKey = (owner, id) => `${owner}:${id}`;
  const pendingThumbnails = new Set();
  const importedCache = new WeakMap(), uploaded = new Set();
  const release = config.release ?? 'development';
  const redirectTo = location.origin + '/';
  const research = createResearchOutbox({ local,
    workerFactory: typeof Worker === 'function' ? () => new Worker('/output/workers/research.js', { type: 'module' }) : undefined,
    async send(batch, valid) {
      if (suppliedClient) {
        const result=fail(await client.rpc('record_research_batch',{batch:await unpackBatch(batch),release}));
        return result;
      }
      const { session: auth } = fail(await client.auth.getSession());
      if (!valid() || !auth?.access_token) return { revoked:true };
      const response=await fetch('/api/research',{method:'POST',headers:{Authorization:`Bearer ${auth.access_token}`,
        'Content-Type':'application/json','Content-Encoding':batch.encoding},body:batch.body,signal:AbortSignal.timeout(15000)});
      if (!response.ok) throw new Error('Research sync interrupted');
      return response.json();
    }
  });
  const activeKey = id => `active:${id}`;
  const guest = () => user?.is_anonymous === true;
  const requireMember = () => { if (!user || guest()) throw new Error('Sign in to save and manage projects.'); };
  const notify = extra => changed({ user, profile, current, configured: true, ...extra });
  async function authenticate(event, authSession) {
    let identity = authSession?.user ?? null;
    // A persisted session is only a candidate. Verify it before allowing the
    // editor to restore private drafts, including on a fresh page load.
    if (identity && (!loaded || identity.id !== user?.id)) {
      const verified = await client.auth.getUser(authSession.access_token);
      if (verified.error && ![401, 403].includes(verified.error.status)) throw verified.error;
      identity = verified.error ? null : verified.data.user;
    }
    const identityChanged = !loaded || identity?.id !== user?.id || identity?.is_anonymous !== user?.is_anonymous;
    if (identityChanged) {
      stopSync(); saveBases.clear(); recoveredTargets.clear();
      switching = true;
      await packing.catch(() => {}); user = identity; profile = null; current = null; uploaded.clear(); queuedSnapshots.clear();
      session = crypto.randomUUID(); sequence = 0;
      if (user && !guest()) {
        current = await local.get(activeKey(user.id));
        if (current) {
          const pending = await pendingProjectHead(user.id, current.id, await local.get(`head:${user.id}:${current.id}`));
          const last = pending?.pendingJobKey && await local.get(pending.pendingJobKey);
          // App startup restores its durable draft directly, without open().
          // Continue that queue's lineage rather than reusing the last ACK.
          saveBases.set(current.id, last?.expected !== undefined ? last.expected + 1 : current.revision ?? 0);
        }
      }
    }
    if (user) {
      const result = await client.from('profiles').select('*').eq('id', user.id).maybeSingle();
      if (!result.error) profile = result.data;
    }
    if (user) {
      try {if(await local.get(`research-optout:${user.id}`))profile={...profile,research_enabled:false};}
      catch {profile={...profile,research_enabled:false};} // Fail closed; telemetry storage cannot lock the editor.
    }
    research.configure(user?.id,profile);
    loaded = true;
    if (initialized) await notify({ identityChanged, recovery: event === 'PASSWORD_RECOVERY' });
    switching = false;
    if (profile?.research_enabled !== true) await discardEvents(user?.id);
    if (initialized) drain();
  }
  // Serialize identity transitions, outside Supabase's auth callback lock.
  const subscription = client.auth.onAuthStateChange((event, authSession) => {
    if (event === 'PASSWORD_RECOVERY') recovery = true;
    if (!initialized) return;
    setTimeout(() => { authQueue = authQueue.catch(() => {}).then(() => authenticate(event, authSession))
      .catch(() => status('Account connection interrupted. Please try signing in again.', true)); }, 0);
  });
  const initial = fail(await client.auth.getSession());
  await authenticate('INITIAL_SESSION', initial.session);
  initialized = true;
  async function discardEvents(owner) {
    if (!owner) return;
    for (const key of await keysWithPrefix(`event:${owner}:`)) await local.remove(key);
  }
  async function consent(enabled) {
    const owner = user?.id;
    if (!owner) throw new Error('Sign in first.');
    // Stop immediately on withdrawal, including events already waiting locally.
    if (!enabled) { const revoked=research.revoke(); profile = { ...profile, research_enabled: false }; notify(); await local.put(`research-optout:${owner}`,'consent'); await revoked; await recording; await discardEvents(owner); }
    const updated = fail(await client.rpc('set_research_consent_v2', { enabled }));
    await local.remove(`research-optout:${owner}`);
    if(user?.id!==owner)return updated;
    profile=updated;
    research.configure(owner,profile); research.broadcast();
    await discardEvents(owner); notify(); return profile;
  }
  async function pack(project) {
    const records = [];
    for (const record of projectRecords(project)) {
      let ref = importedCache.get(record.imported);
      if (!ref) {
        const body = JSON.stringify(record.imported), hash = await contentHash(body);
        await local.put(`data:${hash}`, body); ref = { hash }; importedCache.set(record.imported, ref);
      }
      const { imported, ...metadata } = record;
      records.push({ ...metadata, importRef: ref });
    }
    return { ...project, datasets: records };
  }
  async function hydrate(snapshot, remote = true) {
    const datasets = [];
    for (const d of snapshot.datasets) {
      let body = await local.get(`data:${d.importRef.hash}`);
      if (!body && remote) { body = await fail(await client.storage.from('workspace').download(d.importRef.path)).text(); await local.put(`data:${d.importRef.hash}`, body); }
      if (!body) throw new Error('This dataset is not available offline.');
      const { importRef, ...rest } = d; datasets.push({ ...rest, imported: JSON.parse(body) });
    }
    return { ...snapshot, datasets };
  }
  async function ensureData(snapshot, owner) {
    const records = [];
    for (const d of snapshot.datasets) {
      const path = `${owner}/datasets/${d.importRef.hash}.json`;
      if (!uploaded.has(path)) {
        const existing = fail(await client.from('datasets').select('id').eq('hash', d.importRef.hash).maybeSingle());
        if (!existing) {
          const body = await local.get(`data:${d.importRef.hash}`);
          const upload = await client.storage.from('workspace').upload(path, new Blob([body], { type: 'application/json' }), { upsert: false });
          if (upload.error && !['409', 'Duplicate'].includes(String(upload.error.statusCode ?? upload.error.error))) {
            // A retry after upload but before metadata commit sees the existing object.
            const probe = await client.storage.from('workspace').download(path); if (probe.error) throw upload.error;
          }
          const added = await client.from('datasets').insert({ owner_id: owner, name: d.name.slice(0, 200), hash: d.importRef.hash, path });
          if (added.error && added.error.code !== '23505') throw added.error;
        }
        uploaded.add(path);
      }
      records.push({ ...d, importRef: { ...d.importRef, path } });
    }
    return { ...snapshot, datasets: records };
  }
  function save(project, thumbnail) {
    if (!user || guest() || switching) return Promise.resolve();
    const owner = user.id, target = current ?? { id: crypto.randomUUID(), title: 'Untitled visualization', revision: 0, snapshot: null };
    current = target;
    // Serialize before project switches; jobs keep their own immutable identity.
    const run = async () => {
      if (removingProjects.get(removalKey(owner, target.id))?.completed) return;
      const snapshot = await pack(project);
      const destination = recoveredTargets.get(target.id) ?? target;
      // An inline rename queued before this autosave owns the latest title.
      const latest = current?.id === destination.id ? current : await local.get(`head:${owner}:${destination.id}`) ?? destination;
      await queueSnapshot(owner, { ...destination, title: latest.title }, snapshot, thumbnail);
    };
    packing = packing.catch(() => {}).then(run); return packing;
  }
  async function queueSnapshot(owner, target, snapshot, thumbnail) {
    if (removingProjects.get(removalKey(owner, target.id))?.completed) return;
    const comparable = { ...snapshot, savedAt: undefined, projectTitle: target.title };
    if (sameDocument(queuedSnapshots.get(target.id), comparable)) return;
    // Preserve a caller's value at submission time without expanding shared
    // historical calls into a quadratic JSON string. Keep only a small working
    // set of projects, and release it when the account changes.
    const signature = structuredClone(comparable);
    const operation = crypto.randomUUID();
    const deferred = typeof thumbnail?.then === 'function';
    // Capture the revision this editor actually built on. Reading the shared
    // remote head at send time silently rebased another tab's stale document.
    const expected = saveBases.get(target.id) ?? target.revision ?? 0;
    const time = await updateLocal(`job-clock:${owner}`, previous => Math.max(Date.now(), (previous ?? 0) + 1, lastJobTime + 1));
    lastJobTime = time;
    const job = { owner, id: target.id, operation, title: target.title, snapshot, expected,
      thumbnail: deferred ? null : thumbnail, time };
    const key = `job:${owner}:${String(job.time).padStart(16, '0')}:${operation}`, headKey = `head:${owner}:${target.id}`;
    if (deferred) pendingThumbnails.add(key);
    try {
      await local.put(key, job);
      await local.put(headKey, { ...target, localSnapshot: snapshot, thumbnail: job.thumbnail,
        thumbnailOperation: operation, pendingJobKey: key, updated_at: new Date().toISOString() });
    } catch (error) { pendingThumbnails.delete(key); throw error; }
    saveBases.set(target.id, expected + 1);
    if (user?.id === owner && current?.id === target.id) await local.put(activeKey(owner), current);
    queuedSnapshots.delete(target.id); queuedSnapshots.set(target.id, signature);
    if (queuedSnapshots.size > 8) queuedSnapshots.delete(queuedSnapshots.keys().next().value);
    const sync = await local.get(syncKey(owner, target.id));
    syncStatus(sync); notify();
    if (deferred) {
      // Persist every revision before waiting for derived pixels. After a tab
      // closes, the already durable job can sync without its optional image.
      Promise.resolve(thumbnail).catch(() => null).then(async image => {
        await updateLocal(key, pending => pending ? { ...pending, thumbnail: pending.request ? pending.thumbnail : image } : undefined);
        // Check and write in one transaction: a late PNG must not overwrite a
        // newer project's pending-key metadata or full authoring snapshot.
        await updateLocal(headKey, head => head?.thumbnailOperation === operation ? { ...head, thumbnail: image } : undefined);
      }).catch(() => {}).finally(() => { pendingThumbnails.delete(key); drain(); });
    }
    drain();
  }
  function syncStatus(state) {
    status(state?.phase === 'conflict' ? 'Saved locally · conflicting edits need review'
      : state?.phase === 'paused' ? 'Saved locally · sync paused. Review to retry.'
      : state?.phase === 'retry' ? 'Saved locally · waiting to retry' : 'Saved locally · syncing…', Boolean(state));
  }
  // Web Locks are released by the browser when a tab disappears. Do not add a
  // persistent lease inside that lock: a reload can leave the lease behind and
  // block every new owner for two minutes despite the browser lock being free.
  // Queue one waiter per account instance so a busy tab hands off immediately,
  // instead of delaying a save until the next five-second polling interval.
  async function syncLock(owner, run) {
    if (navigator.locks?.request) return navigator.locks.request(`vis-project-save:${owner}`, run);
    // Older browsers use the transactional lease as a fallback only.
    const acquire = async () => {
      const key = `save-lock:${owner}`, token = crypto.randomUUID();
      const lease = await updateLocal(key, old => old?.expires > now() ? old : { token, expires: now() + 120000 });
      if (lease?.token !== token) return;
      const heartbeat = setInterval(() => updateLocal(key, old => old?.token === token ? { token, expires: now() + 120000 } : old).catch(() => saveController?.abort()), 20000);
      heartbeat.unref?.();
      try { return await run(); }
      finally { clearInterval(heartbeat); await updateLocal(key, old => old?.token === token ? { token, expires: 0 } : old); }
    };
    return acquire();
  }
  async function drainJobs(owner, epoch) {
    if (guest()) return;
    const blockedProjects = new Set();
    for (const key of (await keysWithPrefix(`job:${owner}:`)).sort()) {
      if (!validSync(owner, epoch)) return;
      const job = await local.get(key);
      if (!job) continue; // Another tab may already have drained this key.
      if (blockedProjects.has(job.id)) continue;
      if (removingProjects.has(removalKey(owner, job.id))) continue;
      if (pendingThumbnails.has(key)) { blockedProjects.add(job.id); continue; }
      const stateKey = syncKey(owner, job.id), state = await local.get(stateKey);
      if (state?.phase === 'conflict' || state?.phase === 'paused' || state?.nextAttemptAt > now()) {
        if (current?.id === job.id) syncStatus(state);
        continue;
      }
      if (job.expected === undefined && !job.request) {
        // Old clients never persisted their submitted revision/payload. A
        // timeout may have committed: guessing a new base could overwrite it.
        await local.put(stateKey, { phase: 'conflict', reason: 'legacy-pending', attempts: 0 });
        if (current?.id === job.id) syncStatus({ phase: 'conflict' });
        continue;
      }
      const headKey = `remote:${owner}:${job.id}`;
      // A persisted attempt reservation bounds even reloads after uncertain
      // delivery. No UI timer, new edit, or thumbnail can reset this budget.
      const reserved = failedSaveState(state, { code: 'network' }, 0, now(), random);
      await local.put(stateKey, reserved);
      try {
        let request = job.request;
        if (!request) {
          const snapshot = await ensureData(job.snapshot, owner);
          const head = await local.get(headKey) ?? { revision: 0, snapshot: null };
          // Only use a delta base at the captured revision. A full root
          // replacement is valid when that base is unavailable; CAS still
          // decides whether this editor is allowed to commit the document.
          const base = head.revision === job.expected ? head.snapshot : null;
          request = { project: job.id, name: job.title, document: snapshot, expected: job.expected,
            operation: job.operation, changes: changesBetween(base, snapshot), thumbnail: job.thumbnail ?? null };
          // Freeze the complete logical request before network delivery. A 504
          // may already have committed; reuse operation, revision AND payload.
          await updateLocal(key, pending => pending ? { ...pending, request } : undefined);
        }
        if (!validSync(owner, epoch) || removingProjects.has(removalKey(owner, job.id))) continue;
        const controller = new AbortController(); saveController = controller;
        const timeout = setTimeout(() => controller.abort(), 30000);
        let result;
        try {
          let call = client.rpc('save_project', request);
          if (call.retry) call = call.retry(false);
          if (call.abortSignal) call = call.abortSignal(controller.signal);
          result = await call;
        } finally { clearTimeout(timeout); if (saveController === controller) saveController = null; }
        if (result.error) {
          if (revisionConflict(result.error)) {
            const conflict = { phase: 'conflict', attempts: reserved.attempts, operation: job.operation };
            await local.put(stateKey, conflict); // Stop first, even if the read fails.
            if (validSync(owner, epoch)) {
              try {
                const latest = await readRemoteProject(job.id);
                await local.put(stateKey, { ...conflict, remote: latest, checkedAt: now() });
              } catch { /* Explicit review can retry the read, never the write. */ }
            }
          } else await local.put(stateKey, failedSaveState(state, result.error, result.status, now(), random));
          if (current?.id === job.id) syncStatus(await local.get(stateKey));
          continue;
        }
        const revision = result.data;
        if (!Number.isInteger(revision) || revision < 1) throw new Error('Invalid save response');
        await updateLocal(headKey, head => !head || head.revision <= revision ? { revision, snapshot: request.document } : head);
        await local.remove(key); await local.remove(stateKey);
        if (current?.id === job.id && validSync(owner, epoch)) {
          current = { ...current, revision: Math.max(current.revision ?? 0, revision) }; await local.put(activeKey(owner), current);
        }
      } catch (error) {
        await local.put(stateKey, failedSaveState(state, error, error?.status, now(), random));
        if (current?.id === job.id) syncStatus(await local.get(stateKey));
      }
    }
    if (current?.revision && !(await hasPendingProject(owner, current.id, await local.get(`head:${owner}:${current.id}`)))) status('Saved');
    notify();
  }
  async function readRemoteProject(id) {
    let query = client.from('projects').select('*').eq('id', id);
    if (query.retry) query = query.retry(false);
    if (query.abortSignal) query = query.abortSignal(AbortSignal.timeout(10000));
    return fail(await query.single());
  }
  async function drainEvents(owner) {
    const consentRevision = profile?.consent_revision;
    if (profile?.research_enabled !== true) return;
    const keys = (await keysWithPrefix(`event:${owner}:`)).sort().slice(0, 200);
    if (!keys.length) return;
    const entries = await Promise.all(keys.map(k => local.get(k)));
    const events = entries.filter(e => e.consent === consentRevision).map(({ consent, ...e }) => e);
    if (events.length) fail(await client.rpc('record_interactions', { events, consent: consentRevision, release }));
    for (const key of keys) await local.remove(key);
  }
  function retryConsent() {
    if(consentRetry||!user||!navigator.onLine)return consentRetry;
    const owner=user.id;
    consentRetry=(async()=>{
      const pending=await local.get(`research-optout:${owner}`);if(!pending||user?.id!==owner)return;
      const updated=fail(await client.rpc(pending==='delete'?'delete_my_research':'set_research_consent_v2',pending==='delete'?{}:{enabled:false,scopes:{}}));
      await local.remove(`research-optout:${owner}`);
      if(user?.id===owner){profile=updated;research.configure(owner,profile);research.broadcast();notify();}
    })().catch(()=>{}).finally(()=>{consentRetry=null;});return consentRetry;
  }
  function drain() {
    if (destroyed || switching) return draining;
    retryConsent();research.drain();
    if (!user || !navigator.onLine) return draining;
    if (draining) { drainAgain = true; return draining; }
    const owner = user.id, epoch = syncEpoch;
    draining = (async () => {
      do {
        drainAgain = false;
        if (!guest()) await syncLock(owner, () => drainJobs(owner, epoch));
        await recording;
        if (user?.id === owner) await drainEvents(owner);
      } while (drainAgain && validSync(owner, epoch) && navigator.onLine);
    })()
      .catch(() => status(guest() ? 'History sync will retry' : 'Saved locally · sync will retry', true)).finally(() => { draining = null; });
    return draining;
  }
  function record(type, input) {
    const payload = researchPayload(type, input);
    if (!payload || !user || profile?.research_enabled !== true || profile.consent_version !== CONSENT_VERSION) return;
    const owner = user.id, consent = profile.consent_revision;
    const event = { id: crypto.randomUUID(), session, sequence: ++sequence, time: new Date().toISOString(), consent, payload };
    recording = recording.then(async () => {
      if (user?.id !== owner || profile?.research_enabled !== true || profile.consent_revision !== consent) return;
      await local.put(`event:${owner}:${event.session}:${String(event.sequence).padStart(12, '0')}`, event);
    }).catch(() => {});
  }
  async function open(id) {
    requireMember();
    stopSync(); await packing; await draining;
    const pending = await pendingProjectHead(user.id, id, await local.get(`head:${user.id}:${id}`));
    if (pending?.localSnapshot) {
      const project = await hydrate(pending.localSnapshot);
      current = { id, title: pending.title, revision: pending.revision };
      const queued = (await Promise.all((await keysWithPrefix(`job:${user.id}:`)).sort().map(key => local.get(key)))).filter(job => job?.id === id);
      const last = queued.at(-1);
      if (last?.expected !== undefined) saveBases.set(id, last.expected + 1);
      await local.put(activeKey(user.id), current); notify(); return project;
    }
    const row = fail(await client.from('projects').select('*').eq('id', id).single());
    const project = await hydrate(row.snapshot);
    current = { id: row.id, title: row.title, revision: row.revision };
    saveBases.set(id, row.revision);
    await local.put(`remote:${user.id}:${id}`, { revision: row.revision, snapshot: row.snapshot });
    await local.put(activeKey(user.id), current); notify(); return project;
  }
  async function newProject(title = 'Untitled visualization') {
    stopSync();
    if (guest()) { current = null; return; }
    await packing; current = { id: crypto.randomUUID(), title, revision: 0 };
    if (user) await local.put(activeKey(user.id), current); notify();
  }
  async function remove(id) {
    requireMember();
    const owner = user.id, identity = removalKey(owner, id);
    if (removingProjects.has(identity)) return removingProjects.get(identity).promise;
    // Fence sync immediately, including thumbnail completions, then serialize
    // deletion with packing. An already-running RPC finishes before DELETE;
    // later autosaves captured for this project cannot resurrect it afterward.
    const removal = { completed: false };
    removingProjects.set(identity, removal);
    const operation = packing.catch(() => {}).then(async () => {
      if (user?.id !== owner) throw new Error('Account changed.');
      await drain();
      if (user?.id !== owner) throw new Error('Account changed.');
      fail(await client.from('projects').delete().eq('id', id));
      removal.completed = true;
      for (const key of await keysWithPrefix(`job:${owner}:`)) if ((await local.get(key))?.id === id) await local.remove(key);
      await local.remove(`head:${owner}:${id}`); await local.remove(`remote:${owner}:${id}`);
      await local.remove(`thumbnail:${owner}:${id}`);
      await local.remove(syncKey(owner, id)); saveBases.delete(id);
      queuedSnapshots.delete(id);
      const cached = await local.get(`projects:${owner}`);
      if (cached) await local.put(`projects:${owner}`, cached.filter(row => row.id !== id));
      if (user?.id === owner && current?.id === id) {
        current = { id: crypto.randomUUID(), title: 'Untitled visualization', revision: 0 };
        await local.put(activeKey(owner), current); notify();
      }
    });
    // The caller receives the deletion error. Other workspace operations only
    // await its ordering barrier and must remain usable after a failed DELETE.
    packing = operation.catch(() => {});
    removal.promise = operation.finally(() => {
      // Keep the fence until work captured before the active identity changed
      // has been processed. Release it on failure so all edits remain retryable.
      const captured = packing;
      captured.catch(() => {}).then(() => {
        if (removingProjects.get(identity) === removal) removingProjects.delete(identity);
        drain();
      });
    });
    return removal.promise;
  }
  // Thumbnail repair reads only the selected dataset. It must never activate a
  // project, replay its history, or create an autosave/research revision.
  async function preview(row) {
    requireMember();
    const owner = user?.id;
    const checkOwner = () => { if (!owner || switching || user?.id !== owner) throw new Error('Account changed.'); };
    checkOwner(); await packing; checkOwner();
    const head = await pendingProjectHead(owner, row.id, await local.get(`head:${owner}:${row.id}`)), cached = await local.get(`remote:${owner}:${row.id}`);
    checkOwner();
    let snapshot;
    if (head?.localSnapshot) snapshot = head.localSnapshot;
    else if (cached && cached.revision === row.revision) snapshot = cached.snapshot;
    else if (navigator.onLine) snapshot = fail(await client.from('projects').select('snapshot').eq('id', row.id).single())?.snapshot;
    else snapshot = cached?.snapshot ?? head?.localSnapshot;
    checkOwner();
    const active = snapshot?.datasets.find(dataset => dataset.id === snapshot.activeId);
    if (!active) throw new Error('Project preview unavailable.');
    const project = await hydrate({ ...snapshot, datasets: [active] }, navigator.onLine);
    checkOwner(); return project.datasets[0];
  }
  function rename(title, id = current?.id) {
    requireMember();
    const owner = user?.id, name = title.trim().slice(0, 160);
    if (!owner || !id) return Promise.reject(new Error('Create a visualization first.'));
    if (!name) return Promise.reject(new Error('Enter a project name.'));
    const run = async () => {
      if (user?.id !== owner) throw new Error('Account changed.');
      const localHead = await local.get(`head:${owner}:${id}`);
      const pending = await pendingProjectHead(owner, id, localHead);
      let head = pending ?? localHead;
      if (!head?.localSnapshot || (!pending && current?.id !== id)) {
        // Rename unopened projects without changing the active workspace or
        // hydrating their datasets. Use the same revision-checked outbox.
        const row = fail(await client.from('projects').select('*').eq('id', id).single());
        if (!row?.snapshot) throw new Error('Project unavailable.');
        head = { ...row, localSnapshot: row.snapshot };
        saveBases.set(id, row.revision);
        await local.put(`remote:${owner}:${id}`, { revision: row.revision, snapshot: row.snapshot });
      }
      if (user?.id !== owner) throw new Error('Account changed.');
      if (current?.id === id) current = { ...current, title: name };
      await queueSnapshot(owner, { id, title: name, revision: head.revision }, head.localSnapshot, head.thumbnail);
      return name;
    };
    packing = packing.catch(() => {}).then(run); return packing;
  }
  function duplicate(id) {
    requireMember();
    const owner = user?.id;
    if (!owner || !id) return Promise.reject(new Error('Select a visualization first.'));
    const run = async () => {
      const checkOwner = () => { if (user?.id !== owner || switching) throw new Error('Account changed.'); };
      checkOwner();
      const localHead = await local.get(`head:${owner}:${id}`);
      let head = await pendingProjectHead(owner, id, localHead);
      const hasPending = Boolean(head);
      head ??= localHead;
      // Copy pending work when offline/unsynced; otherwise use the server's
      // latest revision, including changes made on another device.
      if (!head?.localSnapshot || (navigator.onLine && !hasPending)) {
        const row = fail(await client.from('projects').select('*').eq('id', id).single());
        if (!row?.snapshot) throw new Error('Project unavailable.');
        head = { ...row, localSnapshot: row.snapshot };
      }
      checkOwner();
      const copy = { id: crypto.randomUUID(), title: `${head.title.slice(0, 153)} (copy)`, revision: 0 };
      // Reuse immutable dataset references and the normal durable outbox. Do
      // not open either project or change this device's active workspace.
      await queueSnapshot(owner, copy, head.localSnapshot, head.thumbnail);
      return local.get(`head:${owner}:${copy.id}`);
    };
    packing = packing.catch(() => {}).then(run); return packing;
  }
  async function list() {
    requireMember();
    await packing; await drain();
    const owner = user.id, cacheKey = `projects:${owner}`;
    const result = await client.from('projects').select('id,title,revision,thumbnail,updated_at').order('updated_at', { ascending: false });
    let rows = result.error ? (await local.get(cacheKey) ?? []) : result.data;
    if (!result.error) await local.put(cacheKey, rows);
    const records = new Map(rows.map(row => [row.id, row]));
    // Offline and newly created projects stay discoverable before first sync.
    for (const key of await keysWithPrefix(`head:${owner}:`)) {
      const row = await local.get(key);
      if (!records.has(row.id) || row.updated_at > records.get(row.id).updated_at) {
        const {localSnapshot, ...meta} = row; records.set(row.id, meta);
      }
    }
    return [...records.values()].sort((a,b) => b.updated_at.localeCompare(a.updated_at));
  }
  async function syncProblems() {
    requireMember();
    const problems = [];
    for (const key of await keysWithPrefix(`sync:${user.id}:`)) {
      const state = await local.get(key);
      if (!state || !['conflict', 'paused', 'retry'].includes(state.phase)) continue;
      const id = key.slice(`sync:${user.id}:`.length), head = await local.get(`head:${user.id}:${id}`);
      problems.push({ ...state, id, title: head?.title ?? 'Visualization' });
    }
    return problems;
  }
  async function retrySave(id) {
    requireMember(); const key = syncKey(user.id, id), state = await local.get(key);
    if (state?.phase === 'conflict') throw new Error('Keep your edits in a separate copy to resolve this conflict.');
    await local.remove(key); await drain();
  }
  function recoverConflict(id) {
    requireMember(); const owner = user.id;
    const run = async () => {
      await draining;
      let recovered;
      await syncLock(owner, async () => {
        if (user?.id !== owner || destroyed) throw new Error('Account changed.');
        const stateKey = syncKey(owner, id), state = await local.get(stateKey);
        if (state?.phase !== 'conflict') throw new Error('This project has no unresolved conflict.');
        const pending = [];
        for (const key of (await keysWithPrefix(`job:${owner}:`)).sort()) {
          const job = await local.get(key); if (job?.id === id) pending.push([key, job]);
        }
        if (!pending.length) throw new Error('No pending edits to recover.');
        const copy = { id: crypto.randomUUID(), title: `${pending.at(-1)[1].title.slice(0, 125)} (recovered copy)`, revision: 0 };
        // Copy first; never erase the local originals before every revision is
        // durable. Recovery is an explicit action, never a recursive retry.
        for (const [, job] of pending) await queueSnapshot(owner, copy, job.snapshot, job.thumbnail);
        for (const [key] of pending) await local.remove(key);
        const headKey = `head:${owner}:${id}`, head = await local.get(headKey);
        const stillPending = await hasPendingProject(owner, id, head);
        if (!stillPending) {
          await local.remove(headKey); await local.remove(stateKey);
        }
        if (current?.id === id) {
          recoveredTargets.set(id, copy); current = copy; await local.put(activeKey(owner), copy);
        }
        saveBases.delete(id); queuedSnapshots.delete(id); recovered = copy; notify();
      });
      if (!recovered) throw new Error('Another tab is syncing. Try again shortly.');
      return recovered;
    };
    const operation = packing.catch(() => {}).then(run);
    packing = operation.catch(() => {}); operation.then(() => drain(), () => {}); return operation;
  }
  const interval = setInterval(drain, 5000); window.addEventListener('online', drain);
  const hidden = () => { if (document.hidden) { research.emit('navigation', {reason:'hidden'}); research.flush().then(()=>research.drain()); drain(); } };
  document.addEventListener('visibilitychange', hidden);
  return { configured: true, client, local, release, recovery, get user() { return user; }, get guest() { return guest(); }, get profile() { return profile; },
    get current() { return current; }, get loaded() { return loaded; }, research, record, save, consent, drain, open, newProject, rename,
    list, preview, duplicate, remove, syncProblems, retrySave, recoverConflict,
    datasets: async () => { requireMember(); return fail(await client.from('datasets').select('id,name,path,hash,created_at').order('created_at', { ascending: false })); },
    loadDataset: async row => { requireMember(); return JSON.parse(await fail(await client.storage.from('workspace').download(row.path)).text()); },
    async report({ kind, title, description, project, shareData, isAiAgent = false }) {
      if (shareData) requireMember();
      let context = project ? shareData ? await ensureData(await pack(project), user.id) : reportContext(await pack(project)) : null;
      // Per-report self-identification, separate from data-sharing or research consent.
      context = { ...context, reporter: { isAiAgent: isAiAgent === true } };
      return fail(await client.from('bug_reports').insert({ owner_id: user.id, kind, title, description, context,
        share_data: Boolean(shareData), release }).select('id').single());
    },
    async saveViewPreferences(patch, owner) {
      const { session: authSession } = fail(await client.auth.getSession());
      if (!owner || user?.id !== owner || authSession?.user?.id !== owner) throw new Error('Account changed.');
      // Capture this owner's bearer token before the request so a cross-tab
      // account switch can never send the old preferences to the new account.
      const response = await fetch(`${config.supabaseUrl}/auth/v1/user`, {
        method: 'PUT', headers: { apikey: config.supabaseKey, Authorization: `Bearer ${authSession.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: patch }), signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error('View settings will sync when the connection returns.');
      if (user?.id === owner) user = { ...user, user_metadata: { ...user.user_metadata, ...patch } };
    },
    async signOut() { await packing; await drain(); await this.flushViewPreferences?.(); fail(await client.auth.signOut()); },
    tryWithoutAccount: async () => user ?? fail(await client.auth.signInAnonymously()).user,
    google: async () => fail(await client.auth.signInWithOAuth({ provider: 'google', options: { redirectTo } })),
    signIn: async (email, password) => fail(await client.auth.signInWithPassword({ email, password })),
    signUp: async (email, password) => fail(await client.auth.signUp({ email, password, options: { emailRedirectTo: redirectTo } })),
    recover: async email => fail(await client.auth.resetPasswordForEmail(email, { redirectTo })),
    password: async password => fail(await client.auth.updateUser({ password })),
    async deleteResearch() { const owner=user?.id;if(!owner)return;const revoked=research.revoke();profile={...profile,research_enabled:false};notify();await local.put(`research-optout:${owner}`,'delete');await revoked;const updated=fail(await client.rpc('delete_my_research'));await local.remove(`research-optout:${owner}`);if(user?.id!==owner)return;profile=updated;research.configure(owner,profile);research.broadcast();notify(); },
    destroy() { destroyed = true; stopSync(); research.destroy(); clearInterval(interval); subscription.data.subscription.unsubscribe(); window.removeEventListener('online', drain); document.removeEventListener('visibilitychange', hidden); }
  };
}
