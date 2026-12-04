import { createServerFn } from "@tanstack/react-start";
import { requireUser } from "@/lib/auth-middleware";
import { fetchShareToken } from "@/lib/xecutr.server";

/**
 * The guest scope's token, for the admin page — and for nobody else.
 *
 * It is a server function on purpose: the value is read by the gateway from its
 * own environment and travels to the signed-in admin's browser only when they ask
 * for it. It is never in the app's bundle, a project file or the repository, so
 * a page that is served to someone else cannot leak it.
 */
export const revealShareToken = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    if (context.user.role !== "admin") {
      throw Object.assign(new Error("Admins only"), { status: 403 });
    }
    return fetchShareToken();
  });
