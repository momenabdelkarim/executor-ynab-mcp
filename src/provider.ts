/**
 * The YNAB account: a personal access token, sent only as a Bearer header and only to
 * api.ynab.com. Executor stores the token; this app's code only ever sees an opaque handle that the
 * outbound proxy swaps for the real token on requests to that host.
 */
import { bearer, decodeJson, defineProvider, object, ProviderError, secrets, string } from "apps";
import { LIMITS } from "./config.ts";

export const ynab = defineProvider({
  name: "YNAB",
  hosts: [LIMITS.apiHost],
  auth: {
    token: secrets({
      label: "Personal access token",
      guide: `
        1. Open [YNAB Developer Settings](https://app.ynab.com/settings/developer).
        2. Under **Personal Access Tokens**, choose **New Token**, enter your YNAB password, and copy the token. YNAB shows it only once.
        3. Paste it below. It gives full read and write access to every plan in your YNAB account, so do not share it.

        YNAB allows 200 requests per hour per token.
      `,
      fields: object({
        token: string({ description: "The personal access token from YNAB's Developer Settings." }),
      }),
      request: ({ token }) => [bearer(token)],
    }),
  },
  health: async ({ account, fetch, signal }) => {
    const response = await fetch(`${LIMITS.apiBase}/user`, {
      method: "GET",
      headers: { ...account.headers(), accept: "application/json" },
      redirect: "manual",
      signal,
    });
    if (response.status === 401) throw new ProviderError({ reason: "unauthorized", status: 401 });
    if (response.status === 403) throw new ProviderError({ reason: "rejected", status: 403 });
    if (response.status === 429) throw new ProviderError({ reason: "rate_limited", status: 429 });
    if (!response.ok) throw new ProviderError({ reason: "unavailable", status: response.status });
    const body = await decodeJson(response, object({ data: object({ user: object({ id: string() }) }) }));
    const id = body.data.user.id;
    return { accountInfo: { externalId: id, displayName: `YNAB user ${id.slice(0, 8)}` } };
  },
});
