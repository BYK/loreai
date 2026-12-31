/**
 * The parts of the sync server that team keys use, in memory: scope_keys, team_member_proofs,
 * scope_members, scopes and the functions of migration 0058. No permission checks; those are
 * tested against Postgres.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

type Row = Record<string, unknown>;
type Result = {
  data?: unknown;
  error?: { message: string; code?: string } | null;
};

export interface StoredWrap {
  scope_id: string;
  member_user_id: string;
  wrapped_dek: string;
  key_epoch: number;
}

export function fakeTeamServer(
  opts: {
    /** Answers instead of the server, e.g. to fail a function. */
    rpc?: (name: string, params: Row) => Result | null | undefined;
    tables?: Record<string, () => Result>;
  } = {},
) {
  const wraps: StoredWrap[] = [];
  const proofs: Row[] = [];
  const stored: Record<string, Row[]> = {
    scope_keys: wraps as unknown as Row[],
    team_member_proofs: proofs,
  };
  const rpcCalls: { name: string; params: Row }[] = [];
  const queries: { table: string; columns: string }[] = [];
  const done = (r: Result) =>
    Promise.resolve({ data: null, error: null, ...r });

  function put({ p_scope, p_user, p_epoch, p_wrapped }: Row): boolean {
    const at = wraps.findIndex(
      (w) =>
        w.scope_id === p_scope &&
        w.member_user_id === p_user &&
        w.key_epoch === p_epoch,
    );
    if (at >= 0 && p_user !== server.userId && wraps[at].wrapped_dek !== "AA==")
      return false;
    if (at >= 0) wraps.splice(at, 1);
    wraps.push({
      scope_id: p_scope as string,
      member_user_id: p_user as string,
      key_epoch: p_epoch as number,
      wrapped_dek: p_wrapped as string,
    });
    return true;
  }

  const client = {
    rpc(name: string, params: Row) {
      rpcCalls.push({ name, params });
      const override = opts.rpc?.(name, params);
      if (override) return done(override);
      if (name === "put_team_key_wrap") return done({ data: put(params) });
      if (name === "retire_ephemeral_invite") {
        const id = `eph:${params.p_eph_pub as string}`;
        const at = wraps.findIndex((w) => w.member_user_id === id);
        if (at >= 0) wraps.splice(at, 1);
      }
      return done({});
    },
    from(table: string) {
      const rows = stored[table] ?? [];
      const key = (r: Row) =>
        JSON.stringify(
          table === "scope_keys"
            ? [r.scope_id, r.member_user_id, r.key_epoch]
            : [r.scope_id, r.key_epoch, r.user_id, r.maker],
        );
      const add = (input: Row | Row[]) => {
        for (const row of Array.isArray(input) ? input : [input])
          if (!rows.some((r) => key(r) === key(row))) rows.push(row);
        return done({});
      };
      /** `.eq(…).eq(…)`, then awaited or `.maybeSingle()`. */
      const filtered = (finish: (match: (r: Row) => boolean) => Result) => {
        const conditions: [string, unknown][] = [];
        const run = () =>
          done(finish((r) => conditions.every(([c, v]) => r[c] === v)));
        const query = {
          eq(column: string, value: unknown) {
            conditions.push([column, value]);
            return query;
          },
          async maybeSingle() {
            const { data, error } = await run();
            return { data: Array.isArray(data) ? data[0] : data, error };
          },
          // oxlint-disable-next-line unicorn/no-thenable -- as supabase-js builders
          then: (ok: (r: unknown) => unknown, bad: (e: unknown) => unknown) =>
            run().then(ok, bad),
        };
        return query;
      };
      return {
        insert: add,
        upsert: add,
        select(columns: string) {
          queries.push({ table, columns });
          return filtered(
            (match) => opts.tables?.[table]?.() ?? { data: rows.filter(match) },
          );
        },
        delete: () =>
          filtered((match) => {
            const kept = rows.filter((r) => !match(r));
            rows.splice(0, rows.length, ...kept);
            return {};
          }),
      };
    },
  };
  const server = {
    /** Whose client it is. */
    userId: "",
    client: client as unknown as SupabaseClient,
    wraps,
    proofs,
    rpcCalls,
    queries,
  };
  return server;
}
