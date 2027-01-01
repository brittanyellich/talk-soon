// Stands in for what Cloudflare gives the site besides its databases: request
// counters, which never forget here, and a way to send email.
import { WorkerEntrypoint } from "cloudflare:workers";

const upTo = (most, counts = new Map()) =>
  class extends WorkerEntrypoint {
    limit({ key }) {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return { success: count <= most };
    }
  };
export const Ten = upTo(10);
export const Thirty = upTo(30);
export const Sixty = upTo(60);
export const Many = upTo(10_000);
export class Email extends WorkerEntrypoint {
  async send({ to, from, subject, text }) {
    await fetch("https://mail.example.com/", { method: "POST", body: JSON.stringify({ to, from, subject, text }) });
    return { messageId: "made-up" };
  }
}
export default {};
