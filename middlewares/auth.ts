import type { Binding, ServiceAccess } from "@/modules/utils/interface";
import { createHonoRequestGuard } from "@gorth-com/principle/modules/http/request-guard";
import type { MiddlewareHandler } from "hono";

import {
  serviceAuthFailure,
  verifyServiceRequest,
} from "@/lib/auth/verification";

export function requireAuth(access: ServiceAccess): MiddlewareHandler<Binding> {
  return createHonoRequestGuard<Awaited<ReturnType<typeof verifyServiceRequest>>, Binding>({
    verify: (request) => verifyServiceRequest(request, access),
    failure: serviceAuthFailure,
    assign(event, auth) {
      event.set("app", auth.application);
      event.set("sub", auth.subject);
    },
  });
}
export function requireWriteAuth(): MiddlewareHandler<Binding> {
  return requireAuth("write");
}
