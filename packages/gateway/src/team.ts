/**
 * `lore team` orchestration (E-4c-4, #827) — the live caller for group DEK wrapping (E-4c-2) and
 * key rotation (E-4c-3), layered over the team lifecycle RPCs (E-4c-1). Every function takes an
 * injected authed `SupabaseClient` so it is testable against a real Postgres (pg-harness), exactly
 * like the sync engine's pushOnce/pullOnce.
 *
 * These manage a TEAM scope's KEY material (membership + per-member DEK wraps + rotation). Encrypting
 * CONTENT under a team scope is a later story; here the scope id is the team's `scopes.id`, and all
 * keystore calls key on it.
 */
import {
  FunctionsHttpError,
  FunctionsRelayError,
  type SupabaseClient,
} from "@supabase/supabase-js";
import {
  crypto,
  currentTenantId,
  db,
  keystore,
  setProjectScope,
  syncData,
  teamKeys,
} from "@loreai/core";
import { getCurrentUser } from "./supabase";
import { publishIdentityPub, pullOnce, refreshRegistryMirror } from "./sync";
import {
  createTeamKey,
  insertInviteWrap,
  insertProofs,
  putTeamKeyWrap,
  rotateTeamKey,
  serverKeyEpoch,
  TeamRpcError,
  unconfirmed,
  updateTeammates,
  vouchFor,
  wrapsForServer,
} from "./team-keys";

export interface TeamSummary {
  scopeId: string;
  name: string;
  role: string;
}
export interface MemberSummary {
  userId: string;
  role: string;
}
export interface TeamMemberProfile {
  user_id: string;
  display_name: string | null;
  github_login: string | null;
  email: string | null;
}

export { TeamRpcError } from "./team-keys";

/** A repo's contributor roster with a Lore-membership flag per contributor (E-5-d, #630). */
export interface DiscoveredContributor {
  login: string;
  githubId: number;
  onLore: boolean;
}
export interface DiscoveredRepo {
  repo: string; // "owner/name"
  contributors: DiscoveredContributor[];
}

/**
 * E-5-d (#630, Slice 1): discover which of the caller's GitHub repo contributors already have a Lore
 * account, so the caller can invite the rest to a team they admin. Server-side-verified via the
 * `github-discover` Edge Function using the caller's OWN `provider_token` (a fresh one from GitHub
 * OAuth) — the client never asserts membership. Returns null when there is no `read:org`/repo
 * grant (e.g. an email-only login).
 *
 * `repos` is an optional explicit list ("owner/name" or a GitHub URL); when omitted the Edge Function
 * scans the caller's own repos (first page). Membership is disclosed only for contributors of repos
 * the caller can actually read on GitHub, and only as an `onLore` boolean (never a Lore user id).
 *
 * Contributors, NOT collaborators: GitHub's `/repos/{owner}/{name}/collaborators` returns
 * "everyone with at least triage" — which for a private org repo is effectively the entire org roster
 * (everyone typically gets triage via org rules). `/contributors` returns the commit-attribution
 * roster instead, which is what admins actually want when scanning "who worked here".
 *
 * Optional `invite` also makes one invite link per distinct contributor (or only for `inviteLogins`),
 * for the admin to send. The Edge Function could make and email them, but a link holds a secret that
 * the server must not see (createTeamInvite).
 */
export async function discoverGitHubContributors(
  client: SupabaseClient,
  providerToken: string | null | undefined,
  repos?: string[],
  invite?: { scopeId: string; role: "editor" | "viewer" },
  inviteLogins?: string[],
): Promise<{ repos: DiscoveredRepo[]; invited?: DiscoverInviteReport } | null> {
  if (!providerToken) return null; // no read:org/repo grant (older session / non-github login)
  const body: Record<string, unknown> = {
    provider_token: providerToken,
    repos,
  };
  const { data, error } = await client.functions.invoke("github-discover", {
    body,
  });
  if (error) throw await enrichFunctionsError("github-discover", error);
  const payload = data as {
    repos?: Array<{
      repo: string;
      contributors: Array<{
        login: string;
        github_id: number;
        on_lore: boolean;
      }>;
    }>;
  };
  const discoveredRepos = (payload.repos ?? []).map((r) => ({
    repo: r.repo,
    contributors: r.contributors.map((c) => ({
      login: c.login,
      githubId: c.github_id,
      onLore: c.on_lore,
    })),
  }));
  return {
    repos: discoveredRepos,
    invited: invite
      ? await inviteContributors(client, discoveredRepos, invite, inviteLogins)
      : undefined,
  };
}

export interface DiscoverInviteReport {
  scopeId: string;
  role: "editor" | "viewer";
  links: { login: string; token: string }[];
  /** People past the limit for one go. */
  overCap: number;
}

const MAX_INVITES = 200;

async function inviteContributors(
  client: SupabaseClient,
  repos: DiscoveredRepo[],
  { scopeId, role }: { scopeId: string; role: "editor" | "viewer" },
  logins?: string[],
): Promise<DiscoverInviteReport> {
  const selected = logins && new Set(logins.map((l) => l.toLowerCase()));
  const people = distinctContributors(repos).filter(
    ({ login }) => !selected || selected.has(login.toLowerCase()),
  );
  const links: DiscoverInviteReport["links"] = [];
  for (const { login } of people.slice(0, MAX_INVITES)) {
    const { token } = await createTeamInvite(client, scopeId, role, login);
    links.push({ login, token });
  }
  return {
    scopeId,
    role,
    links,
    overCap: Math.max(0, people.length - MAX_INVITES),
  };
}

/**
 * The DISTINCT contributors across all discovered repos, deduped by GitHub login (a person on
 * several repos should get one invite, not one per repo). Sorted for stable output. Used by
 * `lore team discover --invite` to mint one invite per person (E-5-d-2).
 */
export function distinctContributors(
  repos: DiscoveredRepo[],
): DiscoveredContributor[] {
  const byLogin = new Map<string, DiscoveredContributor>();
  for (const r of repos)
    for (const c of r.contributors)
      if (!byLogin.has(c.login)) byLogin.set(c.login, c);
  return Array.from(byLogin.values()).sort((a, b) =>
    a.login.localeCompare(b.login),
  );
}

async function selfUserId(): Promise<string> {
  const u = await getCurrentUser();
  if (!u) throw new Error("not logged in — run `lore login` first");
  return u.user_id;
}

/**
 * Members, other than us, whose key this device can't vouch for: they need an invite link before
 * they get the team's next key. Empty if this device has no confirmed key itself.
 */
export async function membersWithoutKey(
  client: SupabaseClient,
  scopeId: string,
): Promise<string[]> {
  if (keystore.encryptionState() !== "on") return [];
  const self = await selfUserId();
  const { vouchingEpoch } = await teamKeys.loadTeamKeys(scopeId, self);
  if (vouchingEpoch === null) return [];
  const members = await teamMembers(client, scopeId);
  return unconfirmed(
    scopeId,
    self,
    members.map((m) => m.userId),
  );
}

/** Take in everyone who can be confirmed right now. Do this before a key is replaced. */
async function refreshTeammates(
  client: SupabaseClient,
  scopeId: string,
  self: string,
): Promise<MemberSummary[]> {
  const members = await teamMembers(client, scopeId);
  await updateTeammates(
    client,
    scopeId,
    self,
    new Set(members.map((m) => m.userId)),
    members.some((m) => m.userId === self && m.role === "admin"),
  );
  return members;
}

/** Replace a team's key. Only confirmed teammates get the new one. */
export async function replaceTeamKey(
  client: SupabaseClient,
  scopeId: string,
): Promise<{ keyEpoch: number; recipients: string[]; withoutKey: string[] }> {
  const self = await selfUserId();
  const memberIds = (await refreshTeammates(client, scopeId, self)).map(
    (m) => m.userId,
  );
  const result = await rotateTeamKey(client, scopeId, self, memberIds);
  return { ...result, withoutKey: unconfirmed(scopeId, self, memberIds) };
}

/** Members of a team (visible to any member via RLS). */
export async function teamMembers(
  client: SupabaseClient,
  scopeId: string,
): Promise<MemberSummary[]> {
  const { data, error } = await client
    .from("scope_members")
    .select("user_id, role")
    .eq("scope_id", scopeId);
  if (error) throw new Error(`team members: ${error.message}`);
  return (data ?? []).map((r) => ({
    userId: r.user_id as string,
    role: r.role as string,
  }));
}

/** Read profile labels for current members through the scope-authorized RPC. */
export async function teamMemberProfiles(
  client: SupabaseClient,
  scopeId: string,
): Promise<TeamMemberProfile[]> {
  const { data, error } = await client.rpc("team_member_profiles", {
    p_scope: scopeId,
  });
  if (error) throw new Error(`team member profiles: ${error.message}`);
  return (data ?? []) as TeamMemberProfile[];
}

export function identityLabel(
  profile: Pick<TeamMemberProfile, "display_name" | "github_login" | "email">,
): string | null {
  return (
    profile.display_name ??
    (profile.github_login ? `@${profile.github_login}` : null) ??
    profile.email ??
    null
  );
}

/** The teams (shared scopes) the current user belongs to. */
export async function listTeams(
  client: SupabaseClient,
): Promise<TeamSummary[]> {
  const self = await selfUserId();
  const { data, error } = await client
    .from("scope_members")
    .select("scope_id, role, scopes(name, kind)")
    .eq("user_id", self);
  if (error) throw new Error(`team list: ${error.message}`);
  // PostgREST embeds a to-one relationship but supabase-js types it as an array — normalize.
  const scopeOf = (r: { scopes: unknown }) =>
    (Array.isArray(r.scopes) ? r.scopes[0] : r.scopes) as
      | { name: string; kind: string }
      | undefined;
  return (data ?? [])
    .filter((r) => scopeOf(r)?.kind === "team")
    .map((r) => ({
      scopeId: r.scope_id as string,
      name: scopeOf(r)?.name ?? "",
      role: r.role as string,
    }));
}

/**
 * Create a team scope and its first key, wrapped to the creator (admin + first member).
 * Returns the id.
 */
export async function createTeam(
  client: SupabaseClient,
  name: string,
): Promise<string> {
  const { data, error } = await client.rpc("create_team", { p_name: name });
  if (error)
    throw new TeamRpcError(`create_team: ${error.message}`, error.code);
  const scopeId = data as string;
  await createTeamKey(client, scopeId, await selfUserId());
  return scopeId;
}

/**
 * Add a member by account id. The server says which account that is, so they get the team's keys
 * only once they opened an invite link, unless this device already knows their key.
 */
export async function addTeamMember(
  client: SupabaseClient,
  scopeId: string,
  userId: string,
  role: "admin" | "editor" | "viewer" = "editor",
): Promise<{ wrapped: boolean }> {
  const { error } = await client.rpc("add_scope_member", {
    p_scope: scopeId,
    p_user: userId,
    p_role: role,
  });
  if (error)
    throw new TeamRpcError(`add_scope_member: ${error.message}`, error.code);
  const self = await selfUserId();
  await refreshTeammates(client, scopeId, self);
  const teammate = teamKeys
    .confirmedTeammates(scopeId)
    .find((t) => t.userId === userId);
  const keys = await teamKeys.loadTeamKeys(scopeId, self);
  if (
    !teammate ||
    keys.vouchingEpoch === null ||
    keys.vouchingEpoch !== keys.sealingEpoch
  )
    return { wrapped: false };
  await putTeamKeyWrap(
    client,
    scopeId,
    keys.vouchingEpoch,
    await teamKeys.wrapCurrentTeamKeys(scopeId, keys, teammate),
  );
  teamKeys.markKeyGiven(scopeId, userId, keys.vouchingEpoch);
  return { wrapped: true };
}

/** Change a member's role (admin/editor/viewer). Last-admin demotion is blocked server-side. */
export async function setTeamRole(
  client: SupabaseClient,
  scopeId: string,
  userId: string,
  role: "admin" | "editor" | "viewer",
  expectedRole: "admin" | "editor" | "viewer",
): Promise<void> {
  const { error } = await client.rpc("set_scope_role", {
    p_scope: scopeId,
    p_user: userId,
    p_role: role,
    p_expected_role: expectedRole,
  });
  if (error)
    throw new TeamRpcError(`set_scope_role: ${error.message}`, error.code);
}

/**
 * Atomically remove a member, advance the scope epoch, and insert wraps for remaining members.
 * The new DEK stays in memory until the server commits; a failed call leaves local key state
 * untouched, while a post-commit crash recovers through the normal pulled scope_keys path.
 *
 * Only confirmed teammates get the new key. The others (`skipped`) can't read what is added
 * from then on until they open an invite link.
 */
export async function removeTeamMember(
  client: SupabaseClient,
  scopeId: string,
  userId: string,
  expectedRole?: "admin" | "editor" | "viewer",
): Promise<{
  newEpoch: number;
  rewrapped: number;
  skipped: string[];
  unlinkedProjects: number;
}> {
  const self = await selfUserId();
  const leaving = userId === self;
  for (let attempt = 0; attempt < 2; attempt++) {
    const expectedEpoch = await serverKeyEpoch(client, scopeId);

    const members = await refreshTeammates(client, scopeId, self);
    const actor = members.find((member) => member.userId === self);
    if (!actor || actor.role !== "admin") {
      throw new TeamRpcError(
        "only a scope admin may remove team members",
        "42501",
      );
    }
    const target = members.find((member) => member.userId === userId);
    if (!target) {
      throw new TeamRpcError("team member not found", "P0002");
    }
    if (expectedRole && target.role !== expectedRole) {
      throw new TeamRpcError(
        "team member role changed; reload the team",
        "P0001",
      );
    }
    const targetRole = expectedRole ?? target.role;
    const remaining = members.filter((member) => member.userId !== userId);
    const confirmed = teamKeys.confirmedTeammates(scopeId);
    const recipients: teamKeys.TeamMember[] = [];
    const skipped: string[] = [];
    for (const member of remaining) {
      const recipient =
        member.userId === self
          ? {
              userId: self,
              publicKey: keystore.getAccountIdentity().publicKey,
            }
          : confirmed.find((t) => t.userId === member.userId);
      if (recipient) recipients.push(recipient);
      else skipped.push(member.userId);
    }
    if (
      leaving &&
      !recipients.some((r) =>
        remaining.some((m) => m.userId === r.userId && m.role === "admin"),
      )
    )
      throw new Error(
        "another admin has to open an invite link before you leave, or nobody could give out the team's new key",
      );

    const keys = await teamKeys.loadTeamKeys(scopeId, self);
    const prepared = await teamKeys.prepareTeamKey(
      scopeId,
      expectedEpoch + 1,
      keys.trusted,
      recipients,
    );
    // The server wants a wrap for everyone who published a key.
    const wraps = wrapsForServer([
      ...prepared.wraps,
      ...skipped.map((id) => ({
        userId: id,
        wrappedDek: teamKeys.NO_KEY_YET,
      })),
    ]);
    const { data, error } = await client.rpc("remove_scope_member_rotating", {
      p_scope: scopeId,
      p_user: userId,
      p_expected_epoch: expectedEpoch,
      p_expected_role: targetRole,
      p_wraps: wraps,
    });
    if (error?.code === "40001") {
      if (attempt === 0) continue;
      throw new TeamRpcError(
        "remove_scope_member_rotating: team key changed concurrently; retry",
        "40001",
      );
    }
    if (error)
      throw new TeamRpcError(
        `remove_scope_member_rotating: ${error.message}`,
        error.code ?? null,
      );

    const newEpoch = Number(data);
    if (newEpoch !== expectedEpoch + 1)
      throw new Error("remove_scope_member_rotating: invalid new epoch");

    let unlinkedProjects = 0;
    if (leaving) {
      // The others are still known to each other from the key before.
      const projects = db()
        .query("SELECT id FROM projects WHERE tenant_id = ? AND scope_id = ?")
        .all(currentTenantId(), scopeId) as { id: string }[];
      for (const project of projects) {
        setProjectScope(project.id, null);
        syncData.reseedProjectContent(project.id);
      }
      unlinkedProjects = projects.length;
    } else {
      await teamKeys.storeTeamKey(self, prepared);
      teamKeys.forgetTeammate(scopeId, userId);
      await vouchFor(
        client,
        scopeId,
        self,
        recipients.filter((r) => r.userId !== self),
      );
    }
    return {
      newEpoch,
      rewrapped: recipients.length,
      skipped,
      unlinkedProjects,
    };
  }
  throw new TeamRpcError(
    "remove_scope_member_rotating: team key changed concurrently; retry",
    "40001",
  );
}

/**
 * Mint an invite token for a scope (E-5-c). Admin-only + role ≤ editor is enforced server-side
 * (create_scope_invite). `hint` is a free-text label for the admin's own reference; it is NOT
 * resolved/verified.
 *
 * The token is `<capability>.<base64url(secret)>`. The capability lets whoever holds it JOIN, which
 * grants FETCH only (RLS is_member). The secret never reaches the server, and proves both sides' keys
 * to each other (core crypto/team-keys.ts): the invitee gets the team's keys the next time an admin's
 * device syncs. So never send a token through the server, for example in an email it sends.
 *
 * OFFLINE (`opts.offline`, E-5-c-2): the admin-never-returns escape hatch. The team's keys are wrapped
 * to the token right away, so the invitee needs no admin's device. Cost: until the invitee accepts and
 * retires it, the token alone decrypts the team's data — hence opt-in, and a private channel.
 *
 * A key from before invites worked this way may be known to the server and can't prove anything, so it
 * is replaced first (`replacedKey`).
 */
export async function createTeamInvite(
  client: SupabaseClient,
  scopeId: string,
  role: "editor" | "viewer" = "editor",
  hint?: string,
  opts?: { offline?: boolean },
): Promise<{ token: string; replacedKey: boolean }> {
  const self = await selfUserId();
  let keys = await teamKeys.loadTeamKeys(scopeId, self);
  if (keys.sealingEpoch === null)
    throw new Error(
      "this device doesn't have the team's current key. Ask another admin for an invite link, or " +
        "replace the key with `lore team rotate-key`",
    );
  const replacedKey = keys.vouchingEpoch !== keys.sealingEpoch;
  if (replacedKey) {
    await replaceTeamKey(client, scopeId);
    keys = await teamKeys.loadTeamKeys(scopeId, self);
  }
  const { invite, wrap } = await teamKeys.makeInvite(scopeId, keys, {
    offline: opts?.offline === true,
  });
  const { data, error } = await client.rpc("create_scope_invite", {
    p_scope: scopeId,
    p_role: role,
    p_hint: hint ?? null,
    // Tells the invitee which kind it is.
    p_eph_pub: opts?.offline ? wrap.userId.slice("eph:".length) : null,
  });
  if (error)
    throw new TeamRpcError(`create_scope_invite: ${error.message}`, error.code);
  // Only AFTER the invite exists: an RPC failure must not leave an orphaned eph row behind.
  await insertInviteWrap(client, scopeId, keys.vouchingEpoch as number, wrap);
  // base64url (no padding) so the secret survives as a single token segment.
  const secret = Buffer.from(invite.secretKey).toString("base64url");
  return { token: `${data as string}.${secret}`, replacedKey };
}

/**
 * Redeem an invite token (E-5-c): self-add to the scope and pull, so the joined team shows in
 * `lore team list`. An existing member uses it the same way, to get the keys of a team from before
 * keys had to be confirmed.
 *
 * `keys` says how the team's keys come: they are here ("ready"), or they come once an admin's device
 * has synced and checked the proof made with the token's secret ("waiting"). A token without a secret
 * comes from an older Lore or from the server, and can't prove anything ("none").
 */
export async function acceptTeamInvite(
  client: SupabaseClient,
  token: string,
): Promise<{
  scopeId: string;
  role: string;
  keys: "ready" | "waiting" | "none";
}> {
  const [capability, secret] = token.split(".");
  const { data, error } = await client.rpc("accept_scope_invite", {
    p_token: capability,
  });
  if (error)
    throw new TeamRpcError(`accept_scope_invite: ${error.message}`, error.code);
  // The RPC returns a single-row set: [{ out_scope_id, out_role, out_eph_pub }] (OUT columns are
  // prefixed to avoid a name collision with the table columns inside the function body).
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.out_scope_id) throw new Error("accept_scope_invite: empty result");
  const scopeId = row.out_scope_id as string;
  const role = row.out_role as string;
  const offline = Boolean(row.out_eph_pub);

  // Older versions look up our key here. Then pull, so the team is visible locally.
  await publishIdentityPub(client);
  await pullOnce(client);
  await refreshRegistryMirror(client);

  const self = await selfUserId();
  const have = await teamKeys.loadTeamKeys(scopeId, self);
  if (have.sealingEpoch !== null && have.sealingEpoch === have.vouchingEpoch)
    return { scopeId, role, keys: "ready" };
  if (!secret) return { scopeId, role, keys: "none" };

  const secretKey = new Uint8Array(Buffer.from(secret, "base64url"));
  const inviteId = teamKeys.inviteMemberId({
    secretKey,
    publicKey: crypto.identityPublicKey(secretKey),
  });
  const { data: stored, error: storedError } = await client
    .from("scope_keys")
    .select("wrapped_dek, key_epoch")
    .eq("scope_id", scopeId)
    .eq("member_user_id", inviteId)
    .maybeSingle();
  if (storedError) throw new Error(`invite: ${storedError.message}`);
  if (!stored)
    throw new Error(
      "this invite's key was not found. Ask the admin for a new invite link",
    );
  const keyEpoch = Number(stored.key_epoch);

  if (offline) {
    await teamKeys.keepInviteKeys(
      scopeId,
      self,
      secretKey,
      new Uint8Array(Buffer.from(stored.wrapped_dek as string, "base64")),
      keyEpoch,
    );
    await refreshTeammates(client, scopeId, self); // publishes our own proof
    // Retire the wrap so the token secret can never unwrap it again.
    const { error: retErr } = await client.rpc("retire_ephemeral_invite", {
      p_scope: scopeId,
      p_eph_pub: inviteId.slice("eph:".length),
    });
    if (retErr) throw new Error(`retire_ephemeral_invite: ${retErr.message}`);
    return { scopeId, role, keys: "ready" };
  }

  // Whatever the server has for us at this epoch doesn't open, and would be in the way.
  await putTeamKeyWrap(client, scopeId, keyEpoch, {
    userId: self,
    wrappedDek: teamKeys.NO_KEY_YET,
  });
  const proof = teamKeys.answerInvite(scopeId, self, secretKey, keyEpoch);
  await insertProofs(client, scopeId, keyEpoch, inviteId, [
    {
      member: {
        userId: self,
        publicKey: keystore.getAccountIdentity().publicKey,
      },
      proof,
    },
  ]);
  return { scopeId, role, keys: "waiting" };
}

// --- Domain auto-join (E-5-b, Model B) ------------------------------------------------------------
// Org-level membership only (never a team scope / DEK) — thin wrappers over the SECURITY DEFINER RPCs
// in migration 0045. Verification (verified-email @domain, freemail blocklist, admin gate) is entirely
// server-side; the client never asserts eligibility.

export interface DomainJoinRequest {
  id: string;
  domain: string;
  userId: string;
  label: string | null;
  status: string;
  requestedAt: string;
}

/** Claim an auto-join domain for an org (admin/manager; must own a verified email @domain). */
export async function claimOrgDomain(
  client: SupabaseClient,
  orgId: string,
  domain: string,
  joinRole: "manager" | "billing" | "member" = "member",
): Promise<void> {
  const { error } = await client.rpc("claim_org_domain", {
    p_org: orgId,
    p_domain: domain,
    p_join_role: joinRole,
  });
  if (error)
    throw new TeamRpcError(`claim_org_domain: ${error.message}`, error.code);
}

/** Request to join an org whose claimed domain matches the caller's verified email. Returns the
 * request id (admins approve it via approveDomainJoin). */
export async function requestDomainJoin(
  client: SupabaseClient,
  orgId: string,
  domain: string,
): Promise<string> {
  const { data, error } = await client.rpc("request_domain_join", {
    p_org: orgId,
    p_domain: domain,
  });
  if (error)
    throw new TeamRpcError(`request_domain_join: ${error.message}`, error.code);
  return data as string;
}

/** List pending domain-join requests for an org (admin/manager; RLS scopes to the caller's orgs). */
export async function listDomainJoinRequests(
  client: SupabaseClient,
  orgId: string,
): Promise<DomainJoinRequest[]> {
  const { data: profileData, error: profileError } = await client.rpc(
    "domain_join_request_profiles",
    { p_org: orgId },
  );
  if (profileError)
    throw new TeamRpcError(
      `domain_join_request_profiles: ${profileError.message}`,
      profileError.code,
    );
  const profiles = new Map(
    (
      (profileData ?? []) as Array<
        Pick<TeamMemberProfile, "display_name" | "github_login" | "email"> & {
          request_id: string;
        }
      >
    ).map((profile) => [profile.request_id, profile]),
  );
  const { data, error } = await client
    .from("domain_join_requests")
    .select("id, domain, user_id, status, requested_at")
    .eq("org_id", orgId)
    .eq("status", "pending")
    .order("requested_at", { ascending: true });
  if (error)
    throw new TeamRpcError(
      `domain_join_requests: ${error.message}`,
      error.code,
    );
  return (data ?? []).map((r) => ({
    id: r.id as string,
    domain: r.domain as string,
    userId: r.user_id as string,
    label: identityLabel(
      profiles.get(r.id as string) ?? {
        display_name: null,
        github_login: null,
        email: null,
      },
    ),
    status: r.status as string,
    requestedAt: r.requested_at as string,
  }));
}

/** Approve a pending join request (admin/manager). Additive — never downgrades an existing role. */
export async function approveDomainJoin(
  client: SupabaseClient,
  requestId: string,
): Promise<void> {
  const { error } = await client.rpc("approve_domain_join", {
    p_request_id: requestId,
  });
  if (error)
    throw new TeamRpcError(`approve_domain_join: ${error.message}`, error.code);
}

/** Reject a pending join request (admin/manager). */
export async function rejectDomainJoin(
  client: SupabaseClient,
  requestId: string,
): Promise<void> {
  const { error } = await client.rpc("reject_domain_join", {
    p_request_id: requestId,
  });
  if (error)
    throw new TeamRpcError(`reject_domain_join: ${error.message}`, error.code);
}

/**
 * Enrich a Supabase Edge Function error with the response body, so the CLI
 * user sees the real error text (e.g. "invalid token", "lookup failed") instead
 * of the generic "Edge Function returned a non-2xx status code".
 *
 * FunctionsHttpError.context is the Response object — read its body.
 * FunctionsRelayError.context is also a Response (the relay error response).
 * FunctionsFetchError.context is the original Fetch error.
 */
async function enrichFunctionsError(
  name: string,
  error: unknown,
): Promise<Error> {
  if (error instanceof FunctionsHttpError) {
    const resp = error.context as Response;
    try {
      let body: string | null = null;
      if (resp?.body) {
        // Clone in case the response was already consumed by the SDK.
        body = await resp
          .clone()
          .text()
          .catch(() => null);
      }
      if (body) return new Error(`${name}: ${body}`);
      return new Error(
        `${name}: HTTP ${resp?.status ?? "unknown"}: ${error.message}`,
      );
    } catch {
      return new Error(`${name}: HTTP ${resp?.status}: ${error.message}`);
    }
  }
  if (error instanceof FunctionsRelayError) {
    return new Error(`${name}: relay error — ${error.message}`);
  }
  return new Error(
    `${name}: ${error instanceof Error ? error.message : String(error)}`,
  );
}
