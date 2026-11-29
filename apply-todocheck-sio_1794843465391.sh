#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
patchfile="$(mktemp)"
trap 'rm -f -- "$patchfile"' EXIT
cat >"$patchfile" <<'SIO_PATCH_EOF'
diff --git a/artifacts/api-server/src/app.ts b/artifacts/api-server/src/app.ts
index 8a67947..9d7e829 100644
--- a/artifacts/api-server/src/app.ts
+++ b/artifacts/api-server/src/app.ts
@@ -4,6 +4,8 @@ import { clerkMiddleware } from "@clerk/express";
 import { publishableKeyFromHost } from "@clerk/shared/keys";
 import pinoHttp from "pino-http";
 import router from "./routes";
+import { createDotIntakeRouter } from "./routes/dot-intake";
+import * as ledgerStore from "./lib/ledger-store";
 import { logger } from "./lib/logger";
 import {
   CLERK_PROXY_PATH,
@@ -40,6 +42,9 @@ app.use(
     },
   }),
 );
+// Dedicated write-only project integration, disabled unless configured.
+app.use("/api/dot-intake/v1", createDotIntakeRouter(ledgerStore));
+
 app.use(CLERK_PROXY_PATH, clerkProxyMiddleware());
 
 app.use(cors({ credentials: true, origin: true }));
diff --git a/artifacts/api-server/src/routes/dot-intake.ts b/artifacts/api-server/src/routes/dot-intake.ts
new file mode 100644
index 0000000..83f023c
--- /dev/null
+++ b/artifacts/api-server/src/routes/dot-intake.ts
@@ -0,0 +1,90 @@
+import { createHash, timingSafeEqual } from 'node:crypto';
+import { Router, json, type Request } from 'express';
+import { AppError, normalize, type Submit } from '../lib/ledger-domain/model';
+import type { LedgerRow } from '../lib/ledger-store';
+
+type Receipt = Record<string, unknown>;
+type Store = {
+  readLedger(owner: string): Promise<LedgerRow | null>;
+  findOperation(owner: string, id: string): Promise<Receipt | null>;
+  commitOperation(owner: string, request: Submit): Promise<Receipt>;
+};
+type Config = { enabled: boolean; tokenSha256: string; ownerId: string; projectId: string; credentialId: string };
+const hash = (value: string) => createHash('sha256').update(value).digest('hex');
+export function dotIntakeConfig(): Config {
+  return { enabled: process.env.DOT_INTAKE_ENABLED === 'true', tokenSha256: process.env.DOT_INTAKE_TOKEN_SHA256 ?? '',
+    ownerId: process.env.DOT_INTAKE_OWNER_ID ?? '', projectId: process.env.DOT_INTAKE_PROJECT_ID ?? '', credentialId: process.env.DOT_INTAKE_CREDENTIAL_ID ?? '' };
+}
+function fail(status: number, code: string): never { throw new AppError(status, code, code); }
+function configured(c: Config) { return c.enabled && /^[a-f0-9]{64}$/.test(c.tokenSha256) && c.ownerId && c.projectId && /^[a-zA-Z0-9_-]{8,80}$/.test(c.credentialId); }
+function key(value: unknown): string { if(typeof value !== 'string' || !/^[a-zA-Z0-9_:-]{8,100}$/.test(value)) fail(400, 'INVALID_EVENT_ID'); return value; }
+function authorize(req: Request, config: () => Config): Config {
+  const c = config();
+  if (!configured(c)) fail(404, 'NOT_FOUND');
+  // Browser sessions/cookies never grant integration authority. Do not allow browser origins.
+  if (req.headers.origin) fail(403, 'ORIGIN_REJECTED');
+  const token = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,256})$/)?.[1];
+  if (!token || !timingSafeEqual(Buffer.from(hash(token), 'hex'), Buffer.from(c.tokenSha256, 'hex'))) fail(401, 'UNAUTHORIZED');
+  return c;
+}
+function operationId(c: Config, event: string) { return `dot_${hash(JSON.stringify([c.credentialId,c.ownerId,c.projectId,event]))}`; }
+function publicReceipt(r: Receipt, duplicate: boolean) {
+  // Never return store receipt.before/after or other tasks in the ledger.
+  return { state: 'verified', receipt_id: r.operation_id, task_ids: r.dot_task_ids ?? [], result_version: r.result_version, duplicate };
+}
+function unpack(r: Receipt, c: Config, inputHash?: string) {
+  if (typeof r.raw_text !== 'string') fail(404,'NOT_FOUND');
+  let meta; try { meta = JSON.parse(r.raw_text); } catch { fail(404,'NOT_FOUND'); }
+  if (meta.channel !== 'dot-intake-v1' || meta.credential_id !== c.credentialId || meta.project_id !== c.projectId) fail(404,'NOT_FOUND');
+  if (inputHash && meta.input_hash !== inputHash) fail(409,'IDEMPOTENCY_CONFLICT');
+  const after = r.after as {tasks?: {id: string; project_id: string; title: string; status: string}[]};
+  const tasks = after?.tasks?.filter(t => t.project_id === c.projectId && t.status !== 'cancelled' && normalize(t.title) === normalize(meta.title)) ?? [];
+  return {...r, dot_task_ids: tasks.map(t=>t.id)};
+}
+export function createDotIntakeRouter(store: Store, config: () => Config = dotIntakeConfig) {
+  const router = Router();
+  // Mounted separately before Clerk, but ONLY this dedicated bearer authorizes requests.
+  router.use((req,res,next)=> { try { authorize(req, config); res.setHeader('Cache-Control','no-store'); next(); } catch(e) { next(e); } });
+  router.use(json({limit:'16kb',strict:true}));
+  router.post('/tasks', async (req,res,next) => {
+    try {
+      const c = authorize(req, config), b = req.body;
+      const allowed = ['source_event_id','title','next_action','planned_date','occurred_at'];
+      if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some(k=>!allowed.includes(k))) fail(400,'INVALID_INPUT');
+      const event = key(b.source_event_id);
+      if(typeof b.title !== 'string' || !b.title.trim() || b.title.length>300 || (b.next_action !== undefined && (typeof b.next_action!=='string'||b.next_action.length>1000))) fail(400,'INVALID_INPUT');
+      if(typeof b.occurred_at!=='string'||!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(b.occurred_at)||!Number.isFinite(Date.parse(b.occurred_at))) fail(400,'INVALID_DATE');
+      if(b.planned_date!==undefined && (typeof b.planned_date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(b.planned_date)||!Number.isFinite(Date.parse(b.planned_date))||new Date(b.planned_date).toISOString().slice(0,10)!==b.planned_date)) fail(400,'INVALID_DATE');
+      const input = { title:b.title.trim(), next_action:b.next_action?.trim()||b.title.trim(), planned_date:b.planned_date??null, occurred_at:b.occurred_at };
+      const inputHash = hash(JSON.stringify(input)), id = operationId(c,event);
+      const check = () => { const current = authorize(req,config); if(JSON.stringify(current)!==JSON.stringify(c)) fail(401,'AUTH_CHANGED'); };
+      for(let attempt=0;attempt<3;attempt++) {
+        check();
+        const existing = await store.findOperation(c.ownerId,id);
+        if(existing) { check(); res.json(publicReceipt(unpack(existing,c,inputHash),true)); return; }
+        const ledger = await store.readLedger(c.ownerId);
+        if(!ledger || !ledger.data.projects.some(p=>p.id===c.projectId)) fail(409,'TARGET_NOT_READY');
+        const request: Submit = {operation_id:id,idempotency_key:id,source_event_id:id,base_version:ledger.revision,occurred_at:input.occurred_at,
+          raw_text:JSON.stringify({channel:'dot-intake-v1',credential_id:c.credentialId,project_id:c.projectId,input_hash:inputHash,title:input.title}), confirmed:true,
+          changes:[{type:'create',id:`dt_${hash(id).slice(0,40)}`,values:{project_id:c.projectId,title:input.title,next_action:input.next_action,planned_date:input.planned_date,status:'todo',verification_state:'user_reported',source_ref:id}}]};
+        check();
+        try { const r=await store.commitOperation(c.ownerId,request); check(); res.status(r.duplicate?200:201).json(publicReceipt(unpack(r,c,inputHash),!!r.duplicate)); return; }
+        catch(e) { if(e instanceof AppError && ['REVISION_CONFLICT','IDEMPOTENCY_CONFLICT'].includes(e.code) && attempt<2) continue; throw e; }
+      }
+    } catch(e) { next(e); }
+  });
+  router.get('/receipts/:event', async(req,res,next)=> {
+    try {
+      const c=authorize(req,config), event=key(req.params.event), r=await store.findOperation(c.ownerId,operationId(c,event));
+      const current=authorize(req,config); if(JSON.stringify(current)!==JSON.stringify(c)) fail(401,'AUTH_CHANGED');
+      if(!r) fail(404,'NOT_FOUND'); res.json(publicReceipt(unpack(r,c),false));
+    }catch(e){next(e);}
+  });
+  router.use((_req,res)=>{res.status(404).json({error:'NOT_FOUND'});});
+  router.use((error: unknown,_req: Request,res: import('express').Response,_next: import('express').NextFunction)=>{
+    if(error instanceof AppError) res.status(error.status).json({error:error.code});
+    else if(error && typeof error==='object' && 'status' in error && [400,413].includes(Number(error.status))) res.status(Number(error.status)).json({error:'INVALID_BODY'});
+    else res.status(500).json({error:'INTERNAL_ERROR'});
+  });
+  return router;
+}
SIO_PATCH_EOF
if ! git apply --check "$patchfile"; then
  echo 'No files changed. Current code does not match the tested patch or the patch is already present.' >&2
  exit 1
fi
git apply "$patchfile"
sha256sum artifacts/api-server/src/routes/dot-intake.ts
git status --short -- artifacts/api-server/src/app.ts artifacts/api-server/src/routes/dot-intake.ts
echo 'SIO_PATCH_APPLIED; integration disabled by default. Not published.'
