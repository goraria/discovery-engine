import type { Application } from "@/utils/constant";

export interface Session {
  app: Application;
  sub: string;
}
