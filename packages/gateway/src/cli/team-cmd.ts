/**
 * `lore team` — manage shared team scopes (E-4c-4, #827): membership + per-member DEK wrapping +
 * key rotation on removal. Thin CLI over the client-injected orchestration in ../team.ts.
 */
import { resolve } from "node:path";
import {
  db,
  projectAutoShare,
  getGitRemote,
  keystore,
  ltm,
  projectId,
  projectScope,
  resolveWritableScope,
  scopeMemberRole,
  setProjectPromotionPolicy,
  setProjectScope,
  syncData,
  normalizeRemoteUrl,
} from "@loreai/core";
import { getAuthedClient, getCurrentUser } from "../supabase";
import { acquireGitHubProviderToken } from "./login";
import {
  addTeamMember,
  acceptTeamInvite,
  approveDomainJoin,
  claimOrgDomain,
  createTeam,
  createTeamInvite,
  discoverGitHubContributors,
  identityLabel,
  listDomainJoinRequests,
  listTeams,
  membersWithoutKey,
  rejectDomainJoin,
  removeTeamMember,
  replaceTeamKey,
  requestDomainJoin,
  setTeamRole,
  teamMembers,
  teamMemberProfiles,
  type TeamSummary,
} from "../team";
import {
  decidePromotionService,
  listPromotionRequestsService,
  proposePromotionService,
  setTeamReviewPolicyService,
  withdrawPromotionService,
  type PromotionRequest,
} from "../promotions";

const USAGE =
  "Usage: lore team [list | members <scope> | discover [repo...] [--invite <team>] [--role editor|viewer] | create <name> | add <scope> <userId> [role] | remove <scope> <userId> | leave <team> | set-role <scope> <userId> <role> | invite [<scope>] <invitee> [--role editor|viewer] [--email <hint>] [--offline] | accept <token> | rotate-key <team> | link <team> [--project <path>] | unlink [--project <path>] | review [--project <path>] [--team <team>] | propose <knowledge-id> | approve <request-id> [--note <text>] | reject <request-id> [--note <text>] | withdraw <request-id> | review-policy <team> <required|optional> | policy <manual|auto> [--project <path>] | domain <claim <org> <domain> [--role member] | request <org> <domain> | requests <org> | approve <request-id> | reject <request-id>>]";

function reportPromotionFailure(result: {
  code: string;
  message: string;
}): void {
  console.error(`lore team: ${result.code}: ${result.message}`);
  process.exitCode = 1;
}

async function memberLabels(
  client: Parameters<typeof teamMembers>[0],
  scopeId: string,
): Promise<Map<string, string>> {
  try {
    const profiles = await teamMemberProfiles(client, scopeId);
    return new Map(
      profiles.map(
        (profile) =>
          [profile.user_id, identityLabel(profile) ?? "Former member"] as const,
      ),
    );
  } catch {
    return new Map();
  }
}

/** A team the caller belongs to, by name or id. Reports it if there is none. */
async function findTeam(
  client: Parameters<typeof listTeams>[0],
  ref: string,
): Promise<TeamSummary | null> {
  const team = (await listTeams(client)).find(
    (item) =>
      item.scopeId === ref ||
      item.name.toLocaleLowerCase() === ref.toLocaleLowerCase(),
  );
  if (team) return team;
  console.error(`Team not found: ${ref}`);
  process.exitCode = 1;
  return null;
}

/** Who can't read what the team adds from now on, and what to do about it. */
async function reportWithoutKey(
  client: Parameters<typeof listTeams>[0],
  team: string,
  userIds: string[],
): Promise<void> {
  if (userIds.length === 0) return;
  const labels = await memberLabels(client, team);
  console.log(
    `  Without the new key: ${userIds.map((id) => labels.get(id) ?? "Former member").join(", ")}.\n` +
      "  They can't read what the team adds from now on. Once they have updated Lore, send each of\n" +
      `  them their own link: lore team invite ${team} <name>`,
  );
}

const SEND_HINT =
  "Send it by chat or another private channel. It works once. Lore doesn't email it, because the\n" +
  "sync server could then read the team's memory.";

export async function commandTeam(
  positionals: string[],
  values: Record<string, unknown>,
): Promise<void> {
  const sub = positionals[0] ?? "list";

  const client = await getAuthedClient();
  if (!client) {
    console.error("Not logged in — run `lore login` first.");
    process.exitCode = 1;
    return;
  }
  // Mutating a team's KEYS needs an unlocked identity (to mint/wrap DEKs) and sync enabled (so the
  // scope_keys writes are captured and pushed). Read-only list/members need neither — only auth.
  const MUTATING = new Set([
    "create",
    "add",
    "remove",
    "leave",
    "set-role",
    "invite",
    "accept",
    "rotate-key",
  ]);
  if (MUTATING.has(sub)) {
    if (keystore.encryptionState() !== "on") {
      console.error(
        "Team key management needs encryption unlocked — run `lore sync enable` first.",
      );
      process.exitCode = 1;
      return;
    }
    if (!syncData.isSyncEnabled()) {
      console.error("Sync is not enabled — run `lore sync enable` first.");
      process.exitCode = 1;
      return;
    }
  }

  try {
    switch (sub) {
      case "list": {
        const teams = await listTeams(client);
        if (teams.length === 0) {
          console.log(
            "No teams yet. Create one with `lore team create <name>`.",
          );
          break;
        }
        for (const t of teams)
          console.log(`${t.scopeId}  ${t.role.padEnd(6)}  ${t.name}`);
        break;
      }
      case "members": {
        const scope = positionals[1];
        if (!scope) return usage();
        const labels = await memberLabels(client, scope);
        const withoutKey = await membersWithoutKey(client, scope);
        for (const m of await teamMembers(client, scope))
          console.log(
            `${labels.get(m.userId) ?? "Former member"}  ${m.role}${
              withoutKey.includes(m.userId) ? "  (needs an invite link)" : ""
            }`,
          );
        break;
      }
      case "discover": {
        // E-5-d (#630): find which of the caller's GitHub repo contributors are already on Lore.
        // Auto-detects the git remote when no repo arguments given, passes it to the Edge Function
        // so private org repos are scanned (not just the caller's own repos first-page).
        //
        // Uses the CONTRIBUTORS endpoint (default-branch commit attribution), NOT collaborators:
        // /collaborators returns "everyone with at least triage access" — which on a private org
        // repo is effectively the org roster. /contributors returns "who actually committed" which
        // matches the admin's intent when scanning for teammates.
        const explicitRepos = positionals
          .slice(1)
          .filter((p) => !p.startsWith("--"));
        let repos: string[] | undefined;
        if (explicitRepos.length > 0) {
          repos = explicitRepos;
        } else {
          const remote = getGitRemote(process.cwd());
          if (remote) {
            const slug = githubOwnerRepo(remote);
            if (slug) repos = [slug];
          }
        }
        console.log(
          `Discovering contributors for ${repos ? repos.join(", ") : "your repos"}…`,
        );
        let providerToken: string;
        // Use the FRESH client bound to the just-refreshed session — the outer `client` from
        // getAuthedClient() may hold a token that expired during the interactive OAuth flow.
        // acquireGitHubProviderToken now caches the provider_token; a cache hit skips OAuth.
        const noBrowser = !!values["no-browser"];
        let freshClient = client;
        try {
          const acquired = await acquireGitHubProviderToken({ noBrowser });
          freshClient = acquired.client;
          providerToken = acquired.providerToken;
        } catch (e) {
          console.error(`GitHub authorization failed: ${(e as Error).message}`);
          process.exitCode = 1;
          return;
        }

        // Resolve --invite <team> ahead of the discovery call: the admin pre-checks
        // (resolveWritableScope + scopeMemberRole mirror) save us a wasted round trip when the
        // caller isn't actually allowed to invite to the named scope.
        const inviteRef = values.invite as string | undefined;
        let resolvedInvite: {
          scopeId: string;
          role: "editor" | "viewer";
        } | null = null;
        if (inviteRef !== undefined) {
          if (typeof inviteRef !== "string") {
            console.error("`--invite` requires a team name or id.");
            process.exitCode = 1;
            return;
          }
          const user = await getCurrentUser();
          if (!user) {
            console.error("Not logged in — run `lore login` first.");
            process.exitCode = 1;
            return;
          }
          let scope = resolveWritableScope(inviteRef, user.user_id);
          if (!scope) {
            const pid = projectId(process.cwd());
            const linked = pid ? projectScope(pid) : null;
            if (linked) scope = resolveWritableScope(linked, user.user_id);
          }
          if (!scope) {
            console.error(
              `\nNo team "${inviteRef}" you can invite to. Pass a team name/id you administer ` +
                "(see `lore team list`), or run this from a project linked with `lore team link`.",
            );
            process.exitCode = 1;
            return;
          }
          if (scopeMemberRole(scope.id, user.user_id) !== "admin") {
            console.error(
              `\nYou must be an admin of "${scope.name ?? scope.id}" to invite members.`,
            );
            process.exitCode = 1;
            return;
          }
          resolvedInvite = {
            scopeId: scope.id,
            role: (values.role as string) === "viewer" ? "viewer" : "editor",
          };
        }

        const discovery = await discoverGitHubContributors(
          freshClient,
          providerToken,
          repos,
          resolvedInvite ?? undefined,
        );
        if (!discovery || discovery.repos.length === 0) {
          console.log("No accessible repos with contributors found.");
          break;
        }
        let onLoreTotal = 0;
        let offLoreTotal = 0;
        for (const r of discovery.repos) {
          if (r.contributors.length === 0) continue;
          console.log(`\n${r.repo}`);
          for (const c of r.contributors) {
            if (c.onLore) onLoreTotal++;
            else offLoreTotal++;
            console.log(
              `  ${c.onLore ? "✓ on Lore  " : "· not yet  "} ${c.login}`,
            );
          }
        }

        if (discovery.invited) {
          const { role, links, overCap } = discovery.invited;
          if (links.length === 0) {
            console.log("\nNobody to invite.");
            break;
          }
          console.log(
            `\nMade ${links.length} ${role} invite(s)` +
              (overCap > 0 ? `, skipped ${overCap} (over cap)` : "") +
              ". Send each person their own:",
          );
          for (const { login, token } of links)
            console.log(`  ${login}:\n    lore team accept ${token}`);
          console.log(SEND_HINT);
          break;
        }

        console.log(
          `\n${onLoreTotal} contributor${onLoreTotal === 1 ? "" : "s"} already on Lore, ` +
            `${offLoreTotal} not yet. Invite them with \`lore team discover --invite <team>\` ` +
            "or `lore team invite <invitee>` from a project linked to a team.",
        );
        break;
      }
      case "create": {
        const name = positionals.slice(1).join(" ").trim();
        if (!name) return usage();
        const scopeId = await createTeam(client, name);
        console.log(`Created team "${name}" (${scopeId}).`);
        break;
      }
      case "add": {
        const [, scope, userId, role = "editor"] = positionals;
        if (!scope || !userId) return usage();
        if (role !== "admin" && role !== "editor" && role !== "viewer")
          return usage();
        const { wrapped } = await addTeamMember(client, scope, userId, role);
        console.log(
          wrapped
            ? `Added ${userId} and shared the team key.`
            : `Added ${userId}. They can read the team's memory once they open an invite link:\n` +
                `  lore team invite ${scope} <name>`,
        );
        break;
      }
      case "remove": {
        const [, scope, userId] = positionals;
        if (!scope || !userId) return usage();
        const labels = await memberLabels(client, scope);
        const { newEpoch, rewrapped, skipped, unlinkedProjects } =
          await removeTeamMember(client, scope, userId);
        console.log(
          `Removed ${labels.get(userId) ?? userId} and rotated the team key to epoch ${newEpoch} (${rewrapped} member(s) re-wrapped).`,
        );
        await reportWithoutKey(client, scope, skipped);
        if (unlinkedProjects > 0)
          console.log(`  Unlinked ${unlinkedProjects} local project(s).`);
        break;
      }
      case "leave": {
        const teamRef = positionals[1];
        if (!teamRef) return usage();
        const user = await getCurrentUser();
        if (!user) {
          console.error("Not logged in — run `lore login` first.");
          process.exitCode = 1;
          return;
        }
        const team = await findTeam(client, teamRef);
        if (!team) return;
        const labels = await memberLabels(client, team.scopeId);
        const { newEpoch, rewrapped, skipped, unlinkedProjects } =
          await removeTeamMember(client, team.scopeId, user.user_id);
        console.log(
          `Left team "${team.name}" and rotated the team key to epoch ${newEpoch} (${rewrapped} member(s) re-wrapped).`,
        );
        if (skipped.length > 0)
          console.log(
            `  Warning: ${skipped.length} member(s) can't read what is added from now on, until another admin sends them an invite link: ${skipped.map((id) => labels.get(id) ?? "Former member").join(", ")}`,
          );
        if (unlinkedProjects > 0)
          console.log(`  Unlinked ${unlinkedProjects} local project(s).`);
        break;
      }
      case "set-role": {
        const [, scope, userId, role] = positionals;
        if (!scope || !userId || !role) return usage();
        if (role !== "admin" && role !== "editor" && role !== "viewer")
          return usage();
        const labels = await memberLabels(client, scope);
        const target = (await teamMembers(client, scope)).find(
          (member) => member.userId === userId,
        );
        if (!target) {
          console.error(`Team member not found: ${userId}`);
          process.exitCode = 1;
          return;
        }
        if (
          target.role !== "admin" &&
          target.role !== "editor" &&
          target.role !== "viewer"
        ) {
          throw new Error("Unexpected team-member role from server.");
        }
        await setTeamRole(client, scope, userId, role, target.role);
        console.log(`Set ${labels.get(userId) ?? userId} to ${role}.`);
        break;
      }
      case "invite": {
        if (!positionals[1]) return usage();
        const role = (values.role as string) ?? "editor";
        if (role !== "editor" && role !== "viewer") return usage();
        const user = await getCurrentUser();
        if (!user) {
          console.error("Not logged in — run `lore login` first.");
          process.exitCode = 1;
          return;
        }
        const p1 = positionals[1];
        const p2 = positionals[2];
        // Resolve scope: positional[1] wins if it's a UUID OR a writable team name (existing
        // behavior). If positional[2] is also present, treat positional[1] strictly as scope and
        // positional[2] as the invitee hint (the unambiguous two-positional form). Otherwise, when
        // positional[1] doesn't resolve as a scope AND the cwd (or --project path) is linked to a
        // team, use the linked team with positional[1] recorded as the invitee hint — the intuitive
        // case of `lore team invite <someone>` from a linked cwd.
        let scopeRef: string | null;
        let inviteeHint: string | undefined;
        if (p2) {
          scopeRef = p1;
          inviteeHint = p2;
        } else {
          const direct = resolveWritableScope(p1, user.user_id);
          if (direct) {
            scopeRef = p1;
          } else {
            const projectPath = resolve(
              (values.project as string) ?? process.cwd(),
            );
            const pid = projectId(projectPath);
            const linked = pid ? projectScope(pid) : null;
            const linkedScope = linked
              ? resolveWritableScope(linked, user.user_id)
              : null;
            if (linkedScope) {
              scopeRef = linked;
              inviteeHint = p1;
            } else {
              scopeRef = null;
            }
          }
        }
        if (!scopeRef) {
          console.error(
            `\nNo team to invite to. Either:\n` +
              `  - link this project first: lore team link <team>  (then lore team invite <invitee>)\n` +
              `  - or pass the team explicitly: lore team invite <team> [<invitee>]\n` +
              `See lore team list for teams you admin.`,
          );
          process.exitCode = 1;
          return;
        }
        const scope = resolveWritableScope(scopeRef, user.user_id);
        if (!scope) {
          console.error(
            `\nNo team "${scopeRef}" you can write to. See \`lore team list\`.`,
          );
          process.exitCode = 1;
          return;
        }
        // Only admins may mint invites (server enforces this too). Pre-check the local mirror so an
        // editor gets ONE clear message instead of an opaque RPC rejection.
        if (scopeMemberRole(scope.id, user.user_id) !== "admin") {
          console.error(
            `\nYou must be an admin of "${scope.name ?? scope.id}" to invite members.`,
          );
          process.exitCode = 1;
          return;
        }
        const email = values.email as string | undefined;
        // --email takes precedence as the hint label; otherwise the invitee positional hint.
        const hint = email ?? inviteeHint;
        const offline = values.offline === true;
        const { token, replacedKey } = await createTeamInvite(
          client,
          scope.id,
          role,
          hint,
          { offline },
        );
        console.log(
          `Invite created (${role}${hint ? `, for ${hint}` : ""}${offline ? ", offline" : ""}). It expires in 14 days.\n` +
            `The invitee runs:\n\n  lore team accept ${token}\n\n${SEND_HINT}\n` +
            (offline
              ? "Until it is used, this token alone can decrypt the team's memory. Treat it like a password."
              : "They get the team's memory once your Lore, or another admin's, has synced after that."),
        );
        if (replacedKey) {
          console.log(
            "\nThe team's key was from an older version of Lore and has been replaced.",
          );
          await reportWithoutKey(
            client,
            scope.id,
            await membersWithoutKey(client, scope.id),
          );
        }
        break;
      }
      case "accept": {
        const token = positionals[1];
        if (!token) return usage();
        const { scopeId, role, keys } = await acceptTeamInvite(client, token);
        const next = {
          ready: "You can read the team's memory now.",
          waiting:
            "You can read the team's memory once an admin's Lore has synced, usually within minutes.",
          none:
            "This link was made by an older version of Lore, so it can't give you the team's memory.\n" +
            "Ask the admin to update Lore and send you a new one.",
        }[keys];
        console.log(`Joined team scope ${scopeId} as ${role}.\n${next}`);
        break;
      }
      case "rotate-key": {
        const teamRef = positionals[1];
        if (!teamRef) return usage();
        const team = await findTeam(client, teamRef);
        if (!team) return;
        const { keyEpoch, recipients, withoutKey } = await replaceTeamKey(
          client,
          team.scopeId,
        );
        console.log(
          `Replaced the key of "${team.name}" (epoch ${keyEpoch}, shared with ${recipients.length} teammate(s)).\n` +
            "  Invite links that were not used yet no longer work.",
        );
        await reportWithoutKey(client, team.scopeId, withoutKey);
        break;
      }
      case "link": {
        // Bind THIS project (cwd or --project) to a team scope: the promotion TARGET. Local only —
        // content is not shared until it is promoted+approved (F3-2/F3-3). Resolves the team from
        // the pulled registry mirror (F1), requiring the caller to be a write member.
        const teamRef = positionals[1];
        if (!teamRef) return usage();
        const projectPath = resolve(
          (values.project as string) ?? process.cwd(),
        );
        const pid = projectId(projectPath);
        if (!pid) {
          console.error(
            `No lore project for ${projectPath} yet — use lore here first, or pass --project <path>.`,
          );
          process.exitCode = 1;
          return;
        }
        const user = await getCurrentUser();
        if (!user) {
          console.error("Not logged in — run `lore login` first.");
          process.exitCode = 1;
          return;
        }
        const scope = resolveWritableScope(teamRef, user.user_id);
        if (!scope) {
          console.error(
            `No team "${teamRef}" you can write to in the local registry. Run \`lore sync now\` to refresh, then \`lore team list\`.`,
          );
          process.exitCode = 1;
          return;
        }
        setProjectScope(pid, scope.id);
        const autoShare = projectAutoShare(pid);
        console.log(
          `Linked this project to team "${scope.name ?? scope.id}" (${scope.id}).`,
        );
        console.log(
          autoShare
            ? "Auto-share is per project. Pending entries here are proposed automatically; the team's review policy controls approval."
            : "Policy: MANUAL SHARE — pending team entries are not proposed automatically (`lore team propose <logical-id>`).",
        );
        break;
      }
      case "unlink": {
        const projectPath = resolve(
          (values.project as string) ?? process.cwd(),
        );
        const pid = projectId(projectPath);
        if (!pid) {
          console.error(`No lore project for ${projectPath}.`);
          process.exitCode = 1;
          return;
        }
        setProjectScope(pid, null);
        console.log("Unlinked — this project's knowledge stays personal.");
        break;
      }
      case "review": {
        // List server-backed promotion requests for the linked team(s).
        let proj: string | undefined;
        if (values.project) {
          const rp = resolve(values.project as string);
          proj = projectId(rp);
          if (!proj) {
            console.error(`No lore project for ${rp}.`);
            process.exitCode = 1;
            return;
          }
        }
        const projectTeam = proj ? projectScope(proj) : null;
        if (proj && !projectTeam) {
          console.error("This project is not linked to a team.");
          process.exitCode = 1;
          return;
        }
        let team: Awaited<ReturnType<typeof listTeams>>[number] | null = null;
        if (values.team) {
          const ref = values.team as string;
          team =
            (await listTeams(client)).find(
              (item) =>
                item.scopeId === ref ||
                item.name.toLocaleLowerCase() === ref.toLocaleLowerCase(),
            ) ?? null;
          if (!team) {
            console.error(`No team "${ref}" found in the local registry.`);
            process.exitCode = 1;
            return;
          }
        }
        if (team && projectTeam && team.scopeId !== projectTeam) {
          console.error("--team does not match the project's linked team.");
          process.exitCode = 1;
          return;
        }
        const scopes = projectTeam
          ? [projectTeam]
          : team
            ? [team.scopeId]
            : (await listTeams(client)).map((item) => item.scopeId);
        const requests: PromotionRequest[] = [];
        for (const scope of scopes) {
          const result = await listPromotionRequestsService(scope);
          if (!result.ok) {
            reportPromotionFailure(result);
            return;
          }
          if (result.value.remote !== "ok") {
            console.error(
              `Promotion service is ${result.value.remote}; run \`lore sync now\` and try again.`,
            );
            process.exitCode = 1;
            return;
          }
          requests.push(...result.value.requests);
        }
        if (requests.length === 0) {
          console.log("Nothing pending team review.");
          break;
        }
        for (const request of requests) {
          const teamName = request.team.name ?? request.team.id;
          console.log(
            `${request.id}  ${request.logical_id}  ${teamName}  [${request.category}]  ${request.title ?? "(sealed)"}  by ${request.proposer.label ?? "Former member"}`,
          );
        }
        console.log(
          "\nApprove or reject with `lore team approve <request-id>` / `lore team reject <request-id>`.",
        );
        break;
      }
      case "propose": {
        const logicalId = positionals[1];
        if (!logicalId) return usage();
        const candidate = ltm.teamPromotionCandidate(logicalId);
        if (!candidate) {
          console.error(`No current knowledge entry "${logicalId}".`);
          process.exitCode = 1;
          return;
        }
        const result = await proposePromotionService(
          logicalId,
          candidate.versionId,
        );
        if (!result.ok) {
          reportPromotionFailure(result);
          return;
        }
        console.log(
          `Proposed ${result.value.request.logical_id} version ${result.value.request.entry_version} for team review (${result.value.request.id}).`,
        );
        break;
      }
      case "approve": {
        const id = positionals[1];
        if (!id) return usage();
        const result = await decidePromotionService(
          id,
          "approve",
          values.note as string | undefined,
        );
        if (!result.ok) {
          reportPromotionFailure(result);
          return;
        }
        console.log(`Approved promotion request ${id}.`);
        break;
      }
      case "reject": {
        const id = positionals[1];
        if (!id) return usage();
        const result = await decidePromotionService(
          id,
          "reject",
          values.note as string | undefined,
        );
        if (!result.ok) {
          reportPromotionFailure(result);
          return;
        }
        console.log(`Rejected promotion request ${id}.`);
        break;
      }
      case "withdraw": {
        const id = positionals[1];
        if (!id) return usage();
        const result = await withdrawPromotionService(id);
        if (!result.ok) {
          reportPromotionFailure(result);
          return;
        }
        console.log(`Withdrew promotion request ${id}.`);
        break;
      }
      case "review-policy": {
        const teamRef = positionals[1];
        const required = positionals[2];
        if (!teamRef || (required !== "required" && required !== "optional"))
          return usage();
        const team = (await listTeams(client)).find(
          (item) =>
            item.scopeId === teamRef ||
            item.name.toLocaleLowerCase() === teamRef.toLocaleLowerCase(),
        );
        if (!team) {
          console.error(`No team "${teamRef}" found in the local registry.`);
          process.exitCode = 1;
          return;
        }
        const mirrored = db()
          .query("SELECT promotion_policy FROM scopes WHERE id = ?")
          .get(team.scopeId) as
          | { promotion_policy?: string | null }
          | undefined;
        if (
          mirrored?.promotion_policy !== "manual" &&
          mirrored?.promotion_policy !== "auto"
        ) {
          console.error(
            "No mirrored team review policy; run `lore sync now` and try again.",
          );
          process.exitCode = 1;
          return;
        }
        const policy = required === "required" ? "manual" : "auto";
        const result = await setTeamReviewPolicyService(
          team.scopeId,
          policy,
          mirrored.promotion_policy,
        );
        if (!result.ok) {
          reportPromotionFailure(result);
          return;
        }
        console.log(
          `Set team review policy to ${result.value.policy === "manual" ? "required" : "optional"} for ${team.name}.`,
        );
        break;
      }
      case "policy": {
        const policy = positionals[1];
        if (policy !== "manual" && policy !== "auto") return usage();
        const projectPath = resolve(
          (values.project as string) ?? process.cwd(),
        );
        const pid = projectId(projectPath);
        if (!pid) {
          console.error(`No lore project for ${projectPath}.`);
          process.exitCode = 1;
          return;
        }
        setProjectPromotionPolicy(pid, policy);
        console.log(
          `Set this project's auto-share override to ${policy}. Auto-share is per project; the team's review policy controls approval. ${policy === "auto" ? "Pending team entries here will be proposed automatically." : "Team entries here will not be proposed automatically."}`,
        );
        break;
      }
      case "domain": {
        // Org-level domain auto-join (E-5-b). No DEK/encryption — pure org membership.
        const verb = positionals[1];
        switch (verb) {
          case "claim": {
            const org = positionals[2];
            const domain = positionals[3];
            if (!org || !domain) return usage();
            const joinRole = (values.role as string) ?? "member";
            if (
              joinRole !== "manager" &&
              joinRole !== "billing" &&
              joinRole !== "member"
            )
              return usage();
            await claimOrgDomain(client, org, domain, joinRole);
            console.log(
              `Claimed ${domain} for org ${org}. Members with a verified @${domain} email can now request to join (role: ${joinRole}).`,
            );
            break;
          }
          case "request": {
            const org = positionals[2];
            const domain = positionals[3];
            if (!org || !domain) return usage();
            const id = await requestDomainJoin(client, org, domain);
            console.log(
              `Join request submitted (${id}). An org admin must approve it.`,
            );
            break;
          }
          case "requests": {
            const org = positionals[2];
            if (!org) return usage();
            const reqs = await listDomainJoinRequests(client, org);
            if (reqs.length === 0) {
              console.log("No pending join requests.");
              break;
            }
            for (const r of reqs)
              console.log(
                `${r.id}  ${r.label ?? "Unknown requester"}  @${r.domain}`,
              );
            break;
          }
          case "approve": {
            const id = positionals[2];
            if (!id) return usage();
            await approveDomainJoin(client, id);
            console.log(`Approved join request ${id}.`);
            break;
          }
          case "reject": {
            const id = positionals[2];
            if (!id) return usage();
            await rejectDomainJoin(client, id);
            console.log(`Rejected join request ${id}.`);
            break;
          }
          default:
            return usage();
        }
        break;
      }
      default:
        return usage();
    }
  } catch (e) {
    console.error(`lore team: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

function usage(): void {
  console.error(USAGE);
  process.exitCode = 1;
}

/**
 * Normalize a remote URL to a GitHub `owner/repo` slug, or null when the
 * remote is not a GitHub URL (e.g. self-hosted GitLab). Accepts git@, https://,
 * or `github.com/owner/name` forms, stripping `.git` suffix and path.
 */
function githubOwnerRepo(remote: string): string | null {
  const normalized = normalizeRemoteUrl(remote);
  // Match github.com/owner/repo. `normalizeRemoteUrl` lowercases the host but
  // preserves the path's case; GitHub itself is case-insensitive on the host
  // (but the path must match exactly), so we anchor the host case-insensitively
  // and pass the path through verbatim. Skip non-GitHub remotes (e.g. self-
  // hosted GitLab) — we can't query them via the GitHub API.
  const match = normalized.match(/^github\.com\/([^/]+)\/([^/]+)$/i);
  if (!match) return null;
  return `${match[1]}/${match[2]}`;
}
