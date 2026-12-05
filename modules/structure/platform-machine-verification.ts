import { HTTPError } from "nitro/h3";
import { resourceJwtOptions } from "@gorth-com/structure/modules/auth/server/resource-jwt";
import {
  readBearerResourceRequest,
  verifyBearerResourceRequest,
} from "@gorth-com/structure/modules/auth/server/resource-server";
import { getPlatformClient } from "@/lib/auth/platform-application";

export async function verifyServiceMachineGrant(
  request: Request,
  config: { jwksUrl: string; issuer: string; audience: string },
  scopes: readonly string[] | { suffix: string },
  errors: { browser?: string; grant?: string } = {},
) {
  if (
    ["cookie", "origin", "sec-fetch-site"].some((header) =>
      request.headers.has(header),
    )
  ) {
    throw new HTTPError({ status: 403, message: errors.browser });
  }

  const claims = await verifyBearerResourceRequest(
    readBearerResourceRequest(request),
    {
      jwksUrl: config.jwksUrl,
      verifyOptions: resourceJwtOptions(config.issuer, config.audience, {
        requiredClaims: ["iss", "aud", "sub", "azp", "iat", "exp"],
        maxTokenAge: 600,
      }),
      ...("suffix" in scopes
        ? {}
        : {
            requiredScopes: [...scopes],
            isScopeSatisfied: (_required, granted) =>
              scopes.some((scope) => granted.has(scope)),
          }),
    },
  );
  const clientId = claims.azp;
  if (
    typeof clientId !== "string" ||
    !clientId ||
    claims.sub !== clientId ||
    claims.sid !== undefined ||
    typeof claims.iat !== "number" ||
    typeof claims.exp !== "number" ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > 600 ||
    (claims.status !== undefined && claims.status !== "active")
  ) {
    throw new HTTPError({ status: 403, message: errors.grant });
  }

  const granted = new Set(
    typeof claims.scope === "string" ? claims.scope.split(" ") : [],
  );
  const suffix = "suffix" in scopes ? `:${scopes.suffix}` : "";
  const matching = "suffix" in scopes
    ? [...granted].filter((scope) =>
        scope.endsWith(suffix) &&
        /^[a-z][a-z0-9-]{0,63}$/.test(scope.slice(0, -suffix.length)),
      )
    : scopes.filter((scope) => granted.has(scope));
  const [scope] = matching;
  if (matching.length !== 1 || !scope) {
    throw new HTTPError({ status: 403, message: errors.grant });
  }

  const client = await getPlatformClient(clientId);
  // Machine-only integrations can hold scopes for more than one application.
  const application = suffix
    ? scope.slice(0, -suffix.length)
    : client?.application ?? null;
  if (
    !client?.machineEnabled ||
    (suffix && client.application !== null && client.application !== application)
  ) {
    throw new HTTPError({ status: 403, message: errors.grant });
  }
  return { claims, clientId, scope, application };
}
