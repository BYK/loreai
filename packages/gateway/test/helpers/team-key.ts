import { keystore, teamKeys } from "@loreai/core";

/** Give this device a team key it made itself, as creating the team would. */
export async function holdTeamKey(
  scopeId: string,
  userId: string,
  keyEpoch = 0,
): Promise<void> {
  const earlier = (await teamKeys.loadTeamKeys(scopeId, userId)).trusted;
  await teamKeys.storeTeamKey(
    userId,
    await teamKeys.prepareTeamKey(scopeId, keyEpoch, earlier, [
      { userId, publicKey: keystore.getAccountIdentity().publicKey },
    ]),
  );
}
