const EVERY_MINUTE_JOBS = [
  "/api/cron/process-webhooks",
  "/api/cron/reconcile-pending",
];

const EVERY_FIVE_MINUTES_JOBS = [
  "/api/cron/draw-pending",
  "/api/cron/process-notifications",
  "/api/cron/process-applications",
];

async function invokeJob(baseUrl, path, secret) {
  const response = await fetch(new URL(path, baseUrl), {
    headers: {
      Authorization: `Bearer ${secret}`,
      "User-Agent": "noseknows-cloudflare-cron/1.0",
    },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`${path} returned ${response.status}: ${body.slice(0, 500)}`);
  }
}

async function runScheduledJobs(event, env) {
  if (!env.CRON_SECRET) throw new Error("CRON_SECRET is not configured");
  const minute = Math.floor(event.scheduledTime / 60_000);
  const jobs = minute % 5 === 0
    ? [...EVERY_MINUTE_JOBS, ...EVERY_FIVE_MINUTES_JOBS]
    : EVERY_MINUTE_JOBS;
  const results = await Promise.allSettled(
    jobs.map((path) => invokeJob(env.APP_BASE_URL, path, env.CRON_SECRET)),
  );
  const failures = results.flatMap((result, index) =>
    result.status === "rejected"
      ? [`${jobs[index]}: ${String(result.reason)}`]
      : [],
  );
  if (failures.length > 0) throw new Error(failures.join("\n"));
}

export default {
  scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduledJobs(event, env));
  },
};
