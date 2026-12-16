import { handleApiRequest } from "../../src/lib/server";
import type { PagesEventContext } from "../../src/lib/wall";

export const onRequest = async (context: PagesEventContext): Promise<Response> => {
  return handleApiRequest(context.request, context.env, (p) => context.waitUntil(p));
};
