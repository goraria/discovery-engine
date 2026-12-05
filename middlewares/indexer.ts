import type { Binding, Event } from "@/modules/utils/interface";
import type { MiddlewareHandler } from "hono";
import { serviceAuthFailure, serviceTokenConfiguration } from "@/lib/auth/verification";
import { verifyServiceMachineGrant } from "@/modules/structure/platform-machine-verification";

export function requireIndexer(): MiddlewareHandler<Binding> {
  return async (context: Event, next) => {
    try {
      const grant = await verifyServiceMachineGrant(
        context.req.raw,
        await serviceTokenConfiguration(),
        { suffix: "discovery:write" },
      );
      context.set("app", grant.application!);
      context.set("sub", grant.clientId);
    } catch (error) {
      return serviceAuthFailure(error, context.req.raw);
    }
    return await next();
  };
}
