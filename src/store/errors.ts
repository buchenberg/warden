/**
 * Store error contract: load failures are typed so callers can tell "no
 * such campaign" (a normal condition — start fresh) from "the save exists
 * but cannot be read" (corruption — must abort, never overwrite).
 */

/** Thrown only when no save of any format exists for the named campaign. */
export class CampaignNotFoundError extends Error {
  constructor(public readonly campaignName: string) {
    super(`no save found for campaign '${campaignName}'`);
    this.name = "CampaignNotFoundError";
  }
}

/** The save exists but cannot be read or parsed. The file must be preserved. */
export class CampaignCorruptError extends Error {
  constructor(campaignName: string, detail: string) {
    super(`campaign save '${campaignName}' is unreadable: ${detail}`);
    this.name = "CampaignCorruptError";
  }
}

/** A save file exists but was written by an incompatible warden version. */
export class CampaignVersionError extends Error {
  constructor(campaignName: string, version: unknown) {
    super(`campaign '${campaignName}' has unsupported save version ${String(version)} (expected 1)`);
    this.name = "CampaignVersionError";
  }
}
