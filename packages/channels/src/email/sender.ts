import type { EmailFrom } from "@repo/persistence/db/validators/channels/email";

/**
 * Fixed local part every org sends from on a shared sandbox root (e.g.
 * `sandbox@relayit.fyi`). We verify the root domain, not per-org addresses, so
 * the local part is a platform constant rather than a stored column.
 */
export const SANDBOX_FROM_LOCAL_PART = "sandbox";

export type ResolvedEmailSender =
  | { readonly customDomainId: string; readonly kind: "custom" }
  | { readonly kind: "sandbox"; readonly sandboxDomainId: string };

const FROM_ANGLE_ADDR = /^(.*?)\s*<([^<>]+)>\s*$/;
const FROM_QUOTED_NAME = /^"(.*)"$/;

// The `email` format the api validated against before it moved to Effect (Elysia's, from
// ajv-formats). Kept as it was, so no address a customer sends changes between accepted and
// refused.
const EMAIL_FORMAT =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

export const isEmailAddress = (value: string) => EMAIL_FORMAT.test(value);

export function parseEmailFrom(value: string): EmailFrom {
  const trimmed = value.trim();
  const angled = trimmed.match(FROM_ANGLE_ADDR);
  if (angled?.[2]) {
    const rawName = angled[1]?.trim() ?? "";
    const name = rawName.replace(FROM_QUOTED_NAME, "$1").trim();
    const address = angled[2].trim().toLowerCase();
    return {
      ...(name.length > 0 ? { name } : {}),
      address,
      normalized: trimmed,
    };
  }

  const address = trimmed.toLowerCase();
  return { address, normalized: address };
}

export function tryParseEmailFrom(value: string): EmailFrom | undefined {
  const parsed = parseEmailFrom(value);
  if (!isEmailAddress(parsed.address)) {
    return;
  }
  return parsed;
}
