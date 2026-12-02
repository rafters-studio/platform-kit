import { API_KEY_TABLE_NAME, apiKey, defaultKeyHasher } from "@better-auth/api-key";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import * as z from "zod";

/** What an app password may do: connect to a mailbox over IMAP. Every user key carries it by default. */
export const IMAP_PERMISSION = { imap: ["connect"] };

/**
 * What an app password may do: send mail over SMTP. The server grants it, beside or instead of
 * IMAP_PERMISSION, by passing `permissions` to the api-key plugin's `createApiKey`.
 */
export const SMTP_PERMISSION = { smtp: ["send"] };

const email = z.string().trim().toLowerCase().pipe(z.email());

/** The api-key plugin, narrowed to the endpoints this package calls with a context. */
export type ApiKeys = BetterAuthPlugin & {
  endpoints: {
    createApiKey(input: never): Promise<Record<string, unknown>>;
    verifyApiKey(input: never): Promise<unknown>;
  };
};

/** The api-key configuration that organization credentials use. */
export const ORGANIZATION_CONFIG_ID = "organization";

/**
 * The brand's one api-key plugin, with two configurations. The default one is app passwords: a user
 * key, named, hashed at rest, carrying the IMAP permission, and never a session. Mail clients log in
 * once per fetch, so no rate limit applies. The `organization` one is organization credentials (see
 * organizationCredentials): keys owned by an organization, which authenticate no user.
 */
export function apiKeys(): ApiKeys {
  return apiKey([
    {
      configId: "default",
      enableSessionForAPIKeys: false,
      requireName: true,
      permissions: { defaultPermissions: IMAP_PERMISSION },
      rateLimit: { enabled: false },
    },
    {
      configId: ORGANIZATION_CONFIG_ID,
      references: "organization",
      enableSessionForAPIKeys: false,
      requireName: true,
      rateLimit: { enabled: false },
    },
  ]);
}

/** The columns of an api-key row that decide whether a key may log in. */
interface KeyRow {
  referenceId: string;
  configId?: string | null;
  enabled?: boolean | null;
  expiresAt?: Date | string | null;
}

/** A key that belongs to the user, is of the default configuration, and is neither disabled nor expired. */
function belongsTo(row: KeyRow | null, userId: string | undefined): boolean {
  if (!row || row.referenceId !== userId) return false;
  if (row.configId && row.configId !== "default") return false;
  if (row.enabled === false) return false;
  return !row.expiresAt || new Date(row.expiresAt).getTime() > Date.now();
}

/** A store failed while a key that had passed the owner check was being used. */
class AppPasswordStoreError extends Error {
  override name = "AppPasswordStoreError";
}

/**
 * The login check, `auth.api.verifyAppPassword`, reachable only from the server (the mail service),
 * never over HTTP. It finds the user by email and the key by its hash, and runs the api-key plugin's
 * verification, which records the key's use, only when the key is the user's own, so a refused attempt
 * writes nothing. It requires no particular permission: it returns `{ user, key: { id, permissions } }`
 * and the caller decides what each protocol needs. Every refusal is one code, INVALID_APP_PASSWORD; a
 * store failure throws. Like every direct auth.api call under a dynamic base URL, the caller passes
 * `headers` carrying the brand's host.
 */
export function appPasswords(keys: ApiKeys): BetterAuthPlugin {
  return {
    id: "app-password-imap",
    endpoints: {
      verifyAppPassword: createAuthEndpoint(
        "/app-password/verify",
        {
          method: "POST",
          body: z.object({ email, password: z.string().min(1) }),
          metadata: { SERVER_ONLY: true },
        },
        async (ctx) => {
          const refuse = () =>
            APIError.from("UNAUTHORIZED", {
              code: "INVALID_APP_PASSWORD",
              message: "Invalid app password",
            });
          const hashed = await defaultKeyHasher(ctx.body.password);
          const lookup = () =>
            ctx.context.adapter.findOne<KeyRow>({
              model: API_KEY_TABLE_NAME,
              where: [{ field: "key", value: hashed }],
            });
          // Both reads happen whatever the email is, so an unknown email and a wrong password cost the same.
          const found = await ctx.context.internalAdapter.findUserByEmail(ctx.body.email);
          if (!belongsTo(await lookup(), found?.user.id) || !found) throw refuse();
          // Called with a context, the endpoint returns its JSON body, though better-auth types it as a Response.
          const verified = (await keys.endpoints.verifyApiKey({
            body: { configId: "default", key: ctx.body.password },
            context: ctx.context,
          } as never)) as unknown as {
            valid: boolean;
            key: { id: string; permissions: Record<string, string[]> | null } | null;
          };
          if (!verified.valid || !verified.key) {
            // The key passed the owner check, so a refusal here is either a key that changed since or a
            // store that failed while recording use. The plugin reports both as invalid; read again to tell.
            if (belongsTo(await lookup(), found.user.id)) {
              throw new AppPasswordStoreError(
                "The api-key store failed while recording an app password's use",
              );
            }
            throw refuse();
          }
          return ctx.json({
            user: found.user,
            key: { id: verified.key.id, permissions: verified.key.permissions },
          });
        },
      ),
    },
  };
}
