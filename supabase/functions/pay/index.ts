// Entry point of the `pay` Edge Function. It always starts the server; the request handling lives in
// handler.ts (imported by the tests) and the database access in db.ts.
import { createHandler } from "./handler.ts";
import { supabaseStore } from "./db.ts";

Deno.serve(createHandler({
  fetch: globalThis.fetch.bind(globalThis),
  db: supabaseStore(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!),
  env: (k) => Deno.env.get(k),
  now: () => Date.now(),
}));
