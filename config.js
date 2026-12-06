/* Achieved — reminder server settings (public values only).
 * pushServer: URL of the Cloudflare Worker in worker/ (empty = reminders unavailable).
 * vapidPublicKey: the server's public push key. The private key is never in this repo.
 */
window.ACHIEVED_CONFIG = {
  pushServer: 'https://achieved-push.achieved-push.workers.dev',
  vapidPublicKey: 'BJu4CHfweWRX2SGNBE9HYjCaKP6REia-2uju0rkZLARjFilg5vA8zozxnl5H6VsVkiMCj1VdTWmDbJyQmn2MB7I',
};
