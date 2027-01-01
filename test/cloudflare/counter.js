// Stands in for Cloudflare's request counters. It never forgets.
import { WorkerEntrypoint } from "cloudflare:workers";

const upTo = (most, counts = new Map()) =>
  class extends WorkerEntrypoint {
    limit({ key }) {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return { success: count <= most };
    }
  };
export const Few = upTo(10);
export const Many = upTo(10_000);
export default {};
