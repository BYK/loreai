/**
 * Moving team encryption keys between teammates (#827). The rules for what to trust are in
 * core (crypto/team-keys.ts); this is the part that talks to the server.
 *
 * Wraps are stored directly rather than through the sync outbox: they are kept locally only
 * once the server has them, and the outbox can't tell two teams' keys apart.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { db, getKV, keystore, log, setKV, teamKeys } from "@loreai/core";

export class TeamRpcError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
  }
}

/** Throw a failed PostgREST call as a {@link TeamRpcError}. */
function check(
  what: string,
  error: { message: string; code?: string } | null,
): void {
  if (error)
    throw new TeamRpcError(`${what}: ${error.message}`, error.code ?? null);
}

const base64 = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString("base64");
const fromBase64 = (text: string): Uint8Array =>
  new Uint8Array(Buffer.from(text, "base64"));

const self = (userId: string): teamKeys.TeamMember => ({
  userId,
  publicKey: keystore.getAccountIdentity().publicKey,
});

/** The server's count of a team's keys: the epoch of the current one. */
export async function serverKeyEpoch(
  client: SupabaseClient,
  scopeId: string,
): Promise<number> {
  const { data, error } = await client
    .from("scopes")
    .select("key_epoch")
    .eq("id", scopeId)
    .maybeSingle();
  check("team key epoch", error);
  if (!data) throw new TeamRpcError("team key epoch: team not found", "P0002");
  const epoch = Number(data.key_epoch);
  if (!Number.isInteger(epoch) || epoch < 0)
    throw new TeamRpcError("team key epoch: invalid remote epoch", null);
  return epoch;
}

/** The form in which the key-changing RPCs take wraps. */
export function wrapsForServer(
  wraps: teamKeys.TeamKeyWrap[],
): { member_user_id: string; wrapped_dek: string }[] {
  return wraps.map((wrap) => ({
    member_user_id: wrap.userId,
    wrapped_dek: base64(wrap.wrappedDek),
  }));
}

/** Store one member's wrap. False if they have one already, see migration 0058. */
export async function putTeamKeyWrap(
  client: SupabaseClient,
  scopeId: string,
  keyEpoch: number,
  wrap: teamKeys.TeamKeyWrap,
): Promise<boolean> {
  const { data, error } = await client.rpc("put_team_key_wrap", {
    p_scope: scopeId,
    p_user: wrap.userId,
    p_epoch: keyEpoch,
    p_wrapped: base64(wrap.wrappedDek),
  });
  check("team key", error);
  return data === true;
}

/** Store what belongs to an invite link (`eph:…`), see core. */
export async function insertInviteWrap(
  client: SupabaseClient,
  scopeId: string,
  keyEpoch: number,
  wrap: teamKeys.TeamKeyWrap,
): Promise<void> {
  const { error } = await client.from("scope_keys").insert({
    scope_id: scopeId,
    member_user_id: wrap.userId,
    wrapped_dek: base64(wrap.wrappedDek),
    key_epoch: keyEpoch,
    is_deleted: false,
  });
  check("team invite", error);
}

export async function insertProofs(
  client: SupabaseClient,
  scopeId: string,
  keyEpoch: number,
  maker: string,
  proofs: { member: teamKeys.TeamMember; proof: Uint8Array }[],
): Promise<void> {
  const { error } = await client.from("team_member_proofs").upsert(
    proofs.map(({ member, proof }) => ({
      scope_id: scopeId,
      key_epoch: keyEpoch,
      user_id: member.userId,
      maker,
      public_key: base64(member.publicKey),
      proof: base64(proof),
    })),
    {
      onConflict: "scope_id,key_epoch,user_id,maker",
      ignoreDuplicates: true,
    },
  );
  check("team member proof", error);
}

/** Make and publish a team's first key. */
export async function createTeamKey(
  client: SupabaseClient,
  scopeId: string,
  selfUserId: string,
): Promise<void> {
  const prepared = await teamKeys.prepareTeamKey(scopeId, 0, new Map(), [
    self(selfUserId),
  ]);
  // Ours to replace: nobody else could have stored a key for us that we want.
  await putTeamKeyWrap(client, scopeId, 0, prepared.wraps[0]);
  await teamKeys.storeTeamKey(selfUserId, prepared);
  await publishOwn(
    client,
    scopeId,
    selfUserId,
    await teamKeys.loadTeamKeys(scopeId, selfUserId),
  );
}

/**
 * Replace a team's key and give the new one to this account and the confirmed teammates
 * among `memberIds`. Content that was already shared stays readable for them.
 */
export async function rotateTeamKey(
  client: SupabaseClient,
  scopeId: string,
  selfUserId: string,
  memberIds: string[],
): Promise<{ keyEpoch: number; recipients: string[] }> {
  const keyEpoch = (await serverKeyEpoch(client, scopeId)) + 1;
  const keys = await teamKeys.loadTeamKeys(scopeId, selfUserId);
  // Never reuse an epoch: what is sealed under the key we have must stay readable.
  if (keyEpoch <= (keys.newestEpoch ?? 0))
    throw new TeamRpcError("team key: the server's key count is wrong", null);
  const teammates = teamKeys
    .confirmedTeammates(scopeId)
    .filter((t) => t.userId !== selfUserId && memberIds.includes(t.userId));
  const prepared = await teamKeys.prepareTeamKey(
    scopeId,
    keyEpoch,
    keys.trusted,
    [self(selfUserId), ...teammates],
  );
  const { error } = await client.rpc("replace_scope_key", {
    p_scope: scopeId,
    p_expected_epoch: keyEpoch - 1,
    p_wraps: wrapsForServer(prepared.wraps),
  });
  check("replace_scope_key", error);
  await teamKeys.storeTeamKey(selfUserId, prepared);
  await vouchFor(client, scopeId, selfUserId, teammates);
  return { keyEpoch, recipients: teammates.map((t) => t.userId) };
}

/** After a key change: vouch for the people who got the new key, and for ourselves. */
export async function vouchFor(
  client: SupabaseClient,
  scopeId: string,
  selfUserId: string,
  members: teamKeys.TeamMember[],
): Promise<void> {
  const keys = await teamKeys.loadTeamKeys(scopeId, selfUserId);
  if (keys.vouchingEpoch === null) return;
  await insertProofs(
    client,
    scopeId,
    keys.vouchingEpoch,
    "team",
    [self(selfUserId), ...members].map((member) => ({
      member,
      proof: teamKeys.proveMember(scopeId, keys, member),
    })),
  );
}

const publishedKv = (scopeId: string): string =>
  `sync.teamPublished.${scopeId}`;

/**
 * For the current key: replace the wrap that a teammate made for us by our own, so that our
 * other devices can tell that it is genuine, and vouch for our own key.
 */
async function publishOwn(
  client: SupabaseClient,
  scopeId: string,
  selfUserId: string,
  keys: teamKeys.TeamKeys,
): Promise<void> {
  const epoch = keys.vouchingEpoch;
  if (epoch === null) return;
  const me = self(selfUserId);
  const done = `${epoch} ${base64(me.publicKey)}`;
  if (getKV(publishedKv(scopeId)) === done) return;
  await putTeamKeyWrap(
    client,
    scopeId,
    epoch,
    await teamKeys.wrapCurrentTeamKeys(scopeId, keys, me),
  );
  await insertProofs(client, scopeId, epoch, "team", [
    { member: me, proof: teamKeys.proveMember(scopeId, keys, me) },
  ]);
  setKV(publishedKv(scopeId), done);
}

interface ProofRow {
  user_id: string;
  maker: string;
  public_key: string;
  proof: string;
}

/** The members of a team whose key isn't confirmed on this device. */
export function unconfirmed(
  scopeId: string,
  selfUserId: string,
  memberIds: Iterable<string>,
): string[] {
  const known = new Set(
    teamKeys.confirmedTeammates(scopeId).map((t) => t.userId),
  );
  return [...memberIds].filter((id) => id !== selfUserId && !known.has(id));
}

/**
 * Bring this device's list of confirmed teammates up to date: take over whom others with the
 * team's key vouched for and, as an admin, give the team's keys to people who answered an
 * invite. Returns this account's keys for the team.
 */
export async function updateTeammates(
  client: SupabaseClient,
  scopeId: string,
  selfUserId: string,
  memberIds: ReadonlySet<string>,
  isAdmin: boolean,
): Promise<{ keys: teamKeys.TeamKeys; joined: string[] }> {
  const keys = await teamKeys.loadTeamKeys(scopeId, selfUserId);
  const joined: string[] = [];
  if (keys.vouchingEpoch === null) return { keys, joined };
  await publishOwn(client, scopeId, selfUserId, keys);
  // Invites can be answered by someone we already know, who lost their key.
  if (
    !isAdmin &&
    keys.sealingEpoch !== null &&
    unconfirmed(scopeId, selfUserId, memberIds).length === 0
  )
    return { keys, joined };

  const { data, error } = await client
    .from("team_member_proofs")
    .select("user_id, maker, public_key, proof")
    .eq("scope_id", scopeId)
    .eq("key_epoch", keys.vouchingEpoch);
  check("team member proofs", error);
  const answers: ProofRow[] = [];
  for (const row of (data ?? []) as ProofRow[]) {
    if (row.user_id === selfUserId || !memberIds.has(row.user_id)) continue;
    if (row.maker !== "team") answers.push(row);
    else
      teamKeys.confirmVouched(
        scopeId,
        keys,
        { userId: row.user_id, publicKey: fromBase64(row.public_key) },
        fromBase64(row.proof),
      );
  }
  if (!isAdmin || keys.sealingEpoch !== keys.vouchingEpoch)
    return { keys, joined };
  for (const answer of answers)
    if (await takeIn(client, scopeId, keys, answer))
      joined.push(answer.user_id);
  return { keys, joined };
}

/** Give the team's keys to someone who answered an invite, if the answer is genuine. */
async function takeIn(
  client: SupabaseClient,
  scopeId: string,
  keys: teamKeys.TeamKeys,
  answer: ProofRow,
): Promise<boolean> {
  const epoch = keys.vouchingEpoch as number;
  const { data, error } = await client
    .from("scope_keys")
    .select("wrapped_dek")
    .eq("scope_id", scopeId)
    .eq("member_user_id", answer.maker)
    .eq("key_epoch", epoch)
    .maybeSingle();
  check("team invite", error);
  if (!data) return false;
  const member = {
    userId: answer.user_id,
    publicKey: fromBase64(answer.public_key),
  };
  const invite = teamKeys.checkInviteAnswer(
    scopeId,
    keys,
    {
      userId: answer.maker,
      wrappedDek: fromBase64(data.wrapped_dek as string),
    },
    member,
    fromBase64(answer.proof),
  );
  if (!invite) return false;
  // Made with the link's secret: that is all the invitee knows us by.
  const stored = await putTeamKeyWrap(
    client,
    scopeId,
    epoch,
    await teamKeys.wrapCurrentTeamKeys(scopeId, keys, member, invite),
  );
  teamKeys.confirmKey(scopeId, member.userId, member.publicKey);
  teamKeys.markKeyGiven(scopeId, member.userId, epoch);
  // The link is used up, and what was said about this member before no longer counts.
  const retired = await client.rpc("retire_ephemeral_invite", {
    p_scope: scopeId,
    p_eph_pub: answer.maker.slice("eph:".length),
  });
  check("team invite", retired.error);
  const cleared = await client
    .from("team_member_proofs")
    .delete()
    .eq("scope_id", scopeId)
    .eq("key_epoch", epoch)
    .eq("user_id", member.userId);
  check("team invite", cleared.error);
  await insertProofs(client, scopeId, epoch, "team", [
    { member, proof: teamKeys.proveMember(scopeId, keys, member) },
  ]);
  return stored;
}

/**
 * Keep the teams' keys in order: runs on every sync. Someone who left is forgotten, so they
 * need a new invite if they (or someone posing as them) come back.
 */
export async function reconcileTeamKeys(
  client: SupabaseClient,
  selfUserId: string,
): Promise<{ wrapped: number }> {
  const teams = db()
    .query(
      `SELECT scope_id AS scopeId, role FROM scope_members
        WHERE user_id = ? AND scope_id <> user_id`,
    )
    .all(selfUserId) as { scopeId: string; role: string }[];
  let wrapped = 0;
  for (const { scopeId, role } of teams) {
    try {
      wrapped += await reconcileTeam(
        client,
        scopeId,
        selfUserId,
        role === "admin",
      );
    } catch (e) {
      // One team's failure must not hold up the others; retried on the next sync.
      log.info(`sync: team keys of ${scopeId}: ${(e as Error).message}`);
    }
  }
  return { wrapped };
}

async function reconcileTeam(
  client: SupabaseClient,
  scopeId: string,
  selfUserId: string,
  isAdmin: boolean,
): Promise<number> {
  const members = new Set(
    (
      db()
        .query("SELECT user_id AS id FROM scope_members WHERE scope_id = ?")
        .all(scopeId) as { id: string }[]
    ).map((m) => m.id),
  );
  for (const { userId } of teamKeys.confirmedTeammates(scopeId))
    if (!members.has(userId)) teamKeys.forgetTeammate(scopeId, userId);
  const { keys, joined } = await updateTeammates(
    client,
    scopeId,
    selfUserId,
    members,
    isAdmin,
  );
  if (!isAdmin || keys.vouchingEpoch === null) return joined.length;
  if (keys.sealingEpoch !== keys.vouchingEpoch) return joined.length;
  let wrapped = joined.length;
  for (const teammate of teamKeys.confirmedTeammates(scopeId)) {
    if ((teammate.given ?? -1) >= keys.vouchingEpoch) continue;
    try {
      const wrap = await teamKeys.wrapCurrentTeamKeys(scopeId, keys, teammate);
      if (await putTeamKeyWrap(client, scopeId, keys.vouchingEpoch, wrap))
        wrapped++;
      teamKeys.markKeyGiven(scopeId, teammate.userId, keys.vouchingEpoch);
    } catch {
      // One teammate's failure must not hold up the others either.
    }
  }
  return wrapped;
}
